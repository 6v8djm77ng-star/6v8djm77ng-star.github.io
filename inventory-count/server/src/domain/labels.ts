import type { Db } from '../db/database.js';
import { randomUUID } from 'node:crypto';
import { audit } from '../db/database.js';
import { AppError } from './errors.js';
import type { LabelPrinter, LabelPrinterChoice } from '../labels/printer.js';
import type { User } from './users.js';

/** T/M/B followed by digits: the lab's own numbering, the only thing its label engine prints. */
const SN = /^[TMB]\d{1,9}$/;
const DEDUPE_MS = 15000;
const JOB_TTL_MS = 10 * 60 * 1000;
/**
 * 22.12 red team: a counter can not flood the warehouse printer (managers are not limited).
 * 23.12 (Shay): 20 stopped real work (relabelling old units); 200 in 10 minutes is a label every 3 s, above any real pace.
 */
export const COUNTER_PRINT_LIMIT = 200;
const COUNTER_WINDOW_MS = 10 * 60 * 1000;

export class LabelService {
  private recent = new Map<string, number>();
  constructor(
    private db: Db,
    private printer?: LabelPrinter,
    /** The printer every tap goes to (LABEL_DEFAULT_PRINTER). Empty = the engine's own default (the lab). */
    private defaultKey?: string,
  ) {}

  get enabled() {
    return !!this.printer;
  }

  static printable(sn: string | null | undefined) {
    return !!sn && SN.test(sn.trim().toUpperCase());
  }

  private printerCache: { at: number; list: LabelPrinterChoice[] } | null = null;

  /** The printers the lab engine allows (cached for a minute). */
  async printers(): Promise<LabelPrinterChoice[]> {
    if (!this.printer) return [];
    if (this.printerCache && Date.now() - this.printerCache.at < 60000) return this.printerCache.list;
    const list = await this.printer.printers();
    this.printerCache = { at: Date.now(), list };
    return list;
  }

  /**
   * Checks that can answer at once (configured, T/M/B, double tap, explicit printer on the list).
   * Returns the normalised serial and the printer key the engine gets.
   */
  private async admit(rawSn: string, printerKey?: string) {
    if (!this.printer) throw new AppError('FORBIDDEN', 'הדפסת מדבקות לא מוגדרת במערכת הזו');
    const sn = rawSn.trim().toUpperCase();
    if (!SN.test(sn)) throw new AppError('VALIDATION', 'אפשר להדפיס מדבקה רק למספר T / M / B');
    const now = Date.now();
    const last = this.recent.get(sn);
    if (last && now - last < DEDUPE_MS) throw new AppError('RATE_LIMITED', 'המדבקה כבר נשלחה להדפסה. אם לא יצאה, נסו שוב בעוד כמה שניות.');
    this.recent.set(sn, now);
    for (const [k, t] of this.recent) if (now - t > DEDUPE_MS) this.recent.delete(k);
    if (printerKey !== undefined && !(await this.printers()).some((p) => p.key === printerKey)) {
      this.recent.delete(sn);
      throw new AppError('VALIDATION', 'המדפסת שנבחרה לא ברשימה. רעננו את הדף ונסו שוב.');
    }
    // No choice on the screen: the configured default. The engine itself rejects a key it does not know (bad_printer).
    return { sn, key: printerKey ?? (this.defaultKey || undefined) };
  }

  /** The engine call. The engine answers only when the printer is done (often 20-30 s), so callers should not hold a phone on it. */
  private async send(actor: User, sn: string, key: string | undefined) {
    const r = await this.printer!.print(sn, key);
    audit(this.db, actor.id, r.ok ? 'label.print' : 'label.print_failed', 'serial', sn, { ...r, printer: key ?? 'lab' });
    if (!r.ok) {
      this.recent.delete(sn);
      const code = r.reason === 'not_found' ? 'NOT_FOUND' : r.reason === 'rate_limited' ? 'RATE_LIMITED' : r.reason === 'bad_printer' ? 'VALIDATION' : 'SAP_ERROR';
      throw new AppError(code, r.message);
    }
    const label = key ? ((await this.printers().catch(() => [])).find((p) => p.key === key)?.label ?? key) : 'מעבדה';
    return { printed: r.printed, printer: label };
  }

  /** Waits for the printer (kept for old screens and tests). */
  async print(actor: User, rawSn: string, printerKey?: string) {
    const { sn, key } = await this.admit(rawSn, printerKey);
    return this.send(actor, sn, key);
  }

  // 18.12 (izik): the phone got 502 from the proxy on prints that took 19-27 s (they did print). Now the server answers at once
  // and the screen asks every second or two. Jobs live in memory for 10 minutes; a restart forgets them (the screen then says so).
  private jobs = new Map<string, { userId: number; sn: string; at: number; state: 'pending' | 'done' | 'failed'; printed?: boolean; printer?: string; message?: string }>();

  private counterPrints = new Map<number, number[]>();

  /** Throws when the counter already printed COUNTER_PRINT_LIMIT labels in the last 10 minutes; else counts this one. */
  private takeCounterQuota(userId: number) {
    const now = Date.now();
    const recent = (this.counterPrints.get(userId) ?? []).filter((t) => now - t < COUNTER_WINDOW_MS);
    if (recent.length >= COUNTER_PRINT_LIMIT) {
      this.counterPrints.set(userId, recent);
      throw new AppError('RATE_LIMITED', `הודפסו ${COUNTER_PRINT_LIMIT} מדבקות ב-10 הדקות האחרונות. אם צריך עוד, פנו למנהל.`);
    }
    recent.push(now);
    this.counterPrints.set(userId, recent);
  }

  async start(actor: User, rawSn: string, printerKey?: string, opts: { counterQuota?: boolean } = {}) {
    const { sn, key } = await this.admit(rawSn, printerKey);
    if (opts.counterQuota) {
      try {
        this.takeCounterQuota(actor.id);
      } catch (e) {
        this.recent.delete(sn);
        throw e;
      }
    }
    const id = randomUUID();
    const now = Date.now();
    for (const [k, j] of this.jobs) if (now - j.at > JOB_TTL_MS) this.jobs.delete(k);
    const job: { userId: number; sn: string; at: number; state: 'pending' | 'done' | 'failed'; printed?: boolean; printer?: string; message?: string } = { userId: actor.id, sn, at: now, state: 'pending' };
    this.jobs.set(id, job);
    this.send(actor, sn, key).then(
      (r) => Object.assign(job, { state: 'done', printed: r.printed, printer: r.printer }),
      (e: unknown) => Object.assign(job, { state: 'failed', message: e instanceof AppError ? e.message : 'ההדפסה נכשלה.' }),
    );
    return { jobId: id, serial: sn };
  }

  job(actor: User, id: string) {
    const j = this.jobs.get(id);
    if (!j || j.userId !== actor.id) throw new AppError('NOT_FOUND', 'מצב ההדפסה לא ידוע (השרת הופעל מחדש). בדקו במדפסת לפני שמדפיסים שוב.');
    return { serial: j.sn, state: j.state, printed: j.printed, printer: j.printer, message: j.message };
  }
}
