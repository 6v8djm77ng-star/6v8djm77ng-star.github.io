import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import { AppError } from './errors.js';
import type { LabelPrinter, LabelPrinterChoice } from '../labels/printer.js';
import type { User } from './users.js';

/** T/M/B followed by digits: the lab's own numbering, the only thing its label engine prints. */
const SN = /^[TMB]\d{1,9}$/;
const DEDUPE_MS = 15000;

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

  async print(actor: User, rawSn: string, printerKey?: string) {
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
    const key = printerKey ?? (this.defaultKey || undefined);
    const r = await this.printer.print(sn, key);
    audit(this.db, actor.id, r.ok ? 'label.print' : 'label.print_failed', 'serial', sn, { ...r, printer: key ?? 'lab' });
    if (!r.ok) {
      this.recent.delete(sn);
      const code = r.reason === 'not_found' ? 'NOT_FOUND' : r.reason === 'rate_limited' ? 'RATE_LIMITED' : r.reason === 'bad_printer' ? 'VALIDATION' : 'SAP_ERROR';
      throw new AppError(code, r.message);
    }
    const label = key ? ((await this.printers().catch(() => [])).find((p) => p.key === key)?.label ?? key) : 'מעבדה';
    return { printed: r.printed, printer: label };
  }
}
