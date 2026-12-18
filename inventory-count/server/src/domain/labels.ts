import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import { AppError } from './errors.js';
import type { LabelPrinter } from '../labels/printer.js';
import type { User } from './users.js';

/** T/M/B followed by digits: the lab's own numbering, the only thing its label engine prints. */
const SN = /^[TMB]\d{1,9}$/;
const DEDUPE_MS = 15000;

export class LabelService {
  private recent = new Map<string, number>();
  constructor(
    private db: Db,
    private printer?: LabelPrinter,
  ) {}

  get enabled() {
    return !!this.printer;
  }

  static printable(sn: string | null | undefined) {
    return !!sn && SN.test(sn.trim().toUpperCase());
  }

  async print(actor: User, rawSn: string) {
    if (!this.printer) throw new AppError('FORBIDDEN', 'הדפסת מדבקות לא מוגדרת במערכת הזו');
    const sn = rawSn.trim().toUpperCase();
    if (!SN.test(sn)) throw new AppError('VALIDATION', 'אפשר להדפיס מדבקה רק למספר T / M / B');
    const now = Date.now();
    const last = this.recent.get(sn);
    if (last && now - last < DEDUPE_MS) throw new AppError('RATE_LIMITED', 'המדבקה כבר נשלחה להדפסה. אם לא יצאה, נסו שוב בעוד כמה שניות.');
    this.recent.set(sn, now);
    for (const [k, t] of this.recent) if (now - t > DEDUPE_MS) this.recent.delete(k);

    const r = await this.printer.print(sn);
    audit(this.db, actor.id, r.ok ? 'label.print' : 'label.print_failed', 'serial', sn, r);
    if (!r.ok) {
      this.recent.delete(sn);
      const code = r.reason === 'not_found' ? 'NOT_FOUND' : r.reason === 'rate_limited' ? 'RATE_LIMITED' : 'SAP_ERROR';
      throw new AppError(code, r.message);
    }
    return { printed: r.printed };
  }
}
