import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import { AppError } from './errors.js';
import { decodePhoto } from './photos.js';
import type { RoundService, RoundStatus } from './rounds.js';
import type { User } from './users.js';
import type { ReferenceItem } from '../sap/types.js';

export type ActionType = 'count' | 'recount' | 'correction';
export type Comparison = 'higher' | 'lower' | 'match';

/** Item as the counter sees it BEFORE saving: no SAP quantity (spec §7.2). */
export interface BlindItem {
  warehouse: string;
  itemCode: string;
  itemName: string;
  barcodes: string[];
  counted: boolean;
  recountRequested: boolean;
  /** 17.12 (Moti, item 2): the manager's note on the open recount request - what to look for. */
  recountNote?: string;
  /** Serial-managed (warehouse 3): counted one serial at a time, 1 unit each. */
  serialManaged: boolean;
  /** Set when the item was found by typing/scanning one of its serials. */
  matchedSerial?: string;
  /** Whether that serial was already counted in this round. */
  serialCounted?: boolean;
  /** Search hits on this item's serials (manufacturer serial shown), with whether each unit was already found. */
  serials?: { serial: string; found: boolean }[];
  /** Serial-managed items: how many units (serials) were already found in this round. Never the SAP total. */
  serialsFound?: number;
}

export interface CountResult {
  actionId: string;
  type: ActionType;
  warehouse: string;
  itemCode: string;
  itemName: string;
  qty: number;
  /** null for a counter: counting is blind (Izik 18.12, item 11). Managers still get it. */
  sapQty: number | null;
  totalCounted: number;
  totalRecounted: number;
  comparedQty: number;
  /** null for a counter, like sapQty */
  comparison: Comparison | null;
  createdAt: string;
  duplicate: boolean;
  serial: string | null;
}

const MAX_QTY = 1_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Ctx {
  roundId: number;
  status: RoundStatus;
  warehouse: string;
  zoneId: number | null;
  role: 'manager' | 'counter';
  userId: number;
}

export class CountingService {
  constructor(
    private db: Db,
    private rounds: RoundService,
    private referenceSource?: (code: string) => Promise<ReferenceItem | null>,
  ) {}

  /**
   * READ-ONLY: describes something the counter found that is not in the counted company, from the
   * reference company (TEST). Never creates anything in SAP. A failing lookup just returns nothing.
   */
  async referenceLookup(user: User, roundId: number, code: string, warehouse?: string) {
    this.context(user, roundId, warehouse); // same access as counting
    const c = code.trim();
    if (!this.referenceSource || c.length < 2 || c.length > 64) return { item: null, available: !!this.referenceSource };
    try {
      return { item: await this.referenceSource(c), available: true };
    } catch (e) {
      console.warn('[sap] reference lookup failed:', e instanceof Error ? e.message : e);
      return { item: null, available: false };
    }
  }

  /**
   * A counter's free-text note next to an item (e.g. "carton damaged"). It never changes a quantity and is not sent
   * to SAP; managers see it in review and in the reports. Idempotent by id (a retry after a network error).
   */
  addNote(user: User, roundId: number, input: { id: string; warehouse?: string; itemCode: string; text: string }): ItemNote {
    if (!UUID.test(input.id)) throw new AppError('VALIDATION', 'מזהה הערה לא תקין');
    const text = input.text.trim();
    if (!text) throw new AppError('VALIDATION', 'ההערה ריקה');
    if (text.length > 300) throw new AppError('VALIDATION', 'הערה עד 300 תווים');
    const existing = this.db.prepare('SELECT user_id, round_id FROM item_notes WHERE id=?').get(input.id) as
      | { user_id: number; round_id: number }
      | undefined;
    if (existing) {
      if (existing.user_id !== user.id || existing.round_id !== roundId) throw new AppError('CONFLICT', 'מזהה הערה כבר בשימוש');
      return this.notes(user, roundId, input.itemCode, input.warehouse).find((n) => n.id === input.id)!;
    }
    const ctx = this.context(user, roundId, input.warehouse);
    if (ctx.status !== 'open') throw new AppError('ROUND_NOT_ACTIVE', 'אפשר לכתוב הערה רק בסבב פתוח');
    const item = this.db
      .prepare('SELECT 1 FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?')
      .get(roundId, ctx.warehouse, input.itemCode);
    if (!item) throw new AppError('NOT_FOUND', 'הפריט לא קיים במחסן הזה. פריט שלא במחסן מדווחים כפריט חריג.');
    this.db
      .prepare('INSERT INTO item_notes (id, round_id, warehouse, item_code, user_id, text) VALUES (?,?,?,?,?,?)')
      .run(input.id, roundId, ctx.warehouse, input.itemCode, user.id, text);
    audit(this.db, user.id, 'item.note', 'item', `${ctx.warehouse}/${input.itemCode}`, { roundId, noteId: input.id });
    return this.notes(user, roundId, input.itemCode, input.warehouse).find((n) => n.id === input.id)!;
  }

  /** Notes on one item. A counter sees only his own (review 19.12: another counter's note can carry a quantity). */
  notes(user: User, roundId: number, itemCode: string, warehouse?: string): ItemNote[] {
    const ctx = this.context(user, roundId, warehouse);
    const own = user.role === 'counter';
    return this.db
      .prepare(
        `SELECT n.id, n.text, n.created_at AS createdAt, u.display_name AS userName
         FROM item_notes n JOIN users u ON u.id=n.user_id
         WHERE n.round_id=? AND n.warehouse=? AND n.item_code=? ${own ? 'AND n.user_id=?' : ''} ORDER BY n.created_at`,
      )
      .all(...[roundId, ctx.warehouse, itemCode, ...(own ? [user.id] : [])]) as ItemNote[];
  }

  /** Resolves where this user counts. Counters must be assigned; managers may count any round warehouse. */
  context(user: User, roundId: number, warehouse?: string): Ctx {
    const round = this.rounds.get(roundId);
    if (user.role === 'counter') {
      const a = this.rounds.assignmentFor(user.id);
      if (!a || a.roundId !== roundId) throw new AppError('FORBIDDEN', 'לא שובצת לסבב הזה. פנה למנהל הספירה.');
      if (warehouse && warehouse !== a.warehouse) throw new AppError('FORBIDDEN', 'שובצת למחסן אחר');
      return { roundId, status: round.status, warehouse: a.warehouse, zoneId: a.zoneId, role: 'counter', userId: user.id };
    }
    const wh = warehouse ?? round.warehouses[0]!;
    if (!round.warehouses.includes(wh)) throw new AppError('VALIDATION', 'המחסן לא שייך לסבב');
    const a = this.rounds.assignmentFor(user.id);
    const zoneId = a && a.roundId === roundId && a.warehouse === wh ? a.zoneId : null;
    return { roundId, status: round.status, warehouse: wh, zoneId, role: user.role, userId: user.id };
  }

  /** Exact match by barcode or item code (scanner path). */
  lookup(ctx: Ctx, code: string): BlindItem | null {
    const c = code.trim();
    if (!c) return null;
    // A serial identifies exactly one unit, so it wins over an item code with the same text.
    const bySerial = this.findSerial(ctx, c);
    if (bySerial) {
      const item = this.db
        .prepare('SELECT * FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?')
        .get(ctx.roundId, ctx.warehouse, bySerial.item_code) as SnapRow | undefined;
      if (item) return this.blind(ctx, item, bySerial);
    }
    const row = this.db
      .prepare(
        `SELECT s.* FROM snapshot_items s
         WHERE s.round_id=? AND s.warehouse=? AND (
           s.item_code = ? COLLATE NOCASE OR
           s.item_code IN (SELECT item_code FROM barcodes WHERE round_id=? AND barcode=?))
         LIMIT 1`,
      )
      .get(ctx.roundId, ctx.warehouse, c, ctx.roundId, c) as SnapRow | undefined;
    return row ? this.blind(ctx, row) : null;
  }

  /**
   * Free-text search by code or description. Empty query = the main list:
   * only items with positive SAP stock (spec §6), uncounted first.
   */
  search(ctx: Ctx, query: string, limit = 40): BlindItem[] {
    const q = query.trim();
    let rows: SnapRow[];
    if (!q && ctx.role === 'counter' && ctx.status === 'review') {
      // 17.12 (Moti, item 2): in review a counter's list is only the recounts he may do - his own, unassigned ones,
      // and ones whose assignee was disabled. Items with stock but no request are not his job any more.
      rows = this.db
        .prepare(
          `SELECT s.* FROM snapshot_items s
           JOIN recount_requests r ON r.round_id=s.round_id AND r.warehouse=s.warehouse AND r.item_code=s.item_code
                                  AND r.status='open'
           LEFT JOIN users au ON au.id=r.assigned_to
           WHERE s.round_id=? AND s.warehouse=? AND (r.assigned_to IS NULL OR r.assigned_to=? OR au.active=0)
           GROUP BY s.warehouse, s.item_code
           ORDER BY EXISTS (SELECT 1 FROM count_actions c WHERE c.round_id=s.round_id AND c.warehouse=s.warehouse
                              AND c.item_code=s.item_code AND c.status='saved' AND c.type='recount'),
                    s.item_name
           LIMIT ?`,
        )
        .all(ctx.roundId, ctx.warehouse, ctx.userId, limit) as SnapRow[];
    } else if (!q) {
      rows = this.db
        .prepare(
          `SELECT s.* FROM snapshot_items s
           WHERE s.round_id=? AND s.warehouse=? AND s.sap_qty > 0
           ORDER BY EXISTS (SELECT 1 FROM count_actions c WHERE c.round_id=s.round_id AND c.warehouse=s.warehouse
                              AND c.item_code=s.item_code AND c.status='saved'),
                    s.item_name
           LIMIT ?`,
        )
        .all(ctx.roundId, ctx.warehouse, limit) as SnapRow[];
    } else {
      const esc = (t: string) => t.replace(/[%_\\]/g, (m) => '\\' + m);
      // Every word must appear (in any order) in the code, the description or a barcode (Moti 07/12).
      const tokens = q.split(/\s+/).filter(Boolean);
      const tokenSql = tokens
        .map(
          () => `(s.item_code LIKE ? ESCAPE '\\' OR s.item_name LIKE ? ESCAPE '\\' OR s.barcodes LIKE ? ESCAPE '\\'
                  OR EXISTS (SELECT 1 FROM snapshot_serials x WHERE x.round_id=s.round_id AND x.warehouse=s.warehouse
                             AND x.item_code=s.item_code AND (x.serial LIKE ? ESCAPE '\\' OR x.mnf_serial LIKE ? ESCAPE '\\')))`,
        )
        .join(' AND ');
      const tokenArgs = tokens.flatMap((t) => {
        const like = `%${esc(t)}%`;
        return [like, like, like, like, like];
      });
      rows = this.db
        .prepare(
          `SELECT s.* FROM snapshot_items s
           WHERE s.round_id=? AND s.warehouse=? AND ${tokenSql}
           ORDER BY CASE WHEN s.item_code = ? COLLATE NOCASE THEN 0 WHEN s.item_code LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END,
                    s.item_name
           LIMIT ?`,
        )
        .all(ctx.roundId, ctx.warehouse, ...tokenArgs, q, `${esc(q)}%`, limit) as SnapRow[];
      // Typed a full serial: that unit's item goes first, marked with the serial.
      const exact = this.findSerial(ctx, q);
      if (exact) {
        const item = this.db
          .prepare('SELECT * FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?')
          .get(ctx.roundId, ctx.warehouse, exact.item_code) as SnapRow | undefined;
        if (item) {
          return [
            this.blind(ctx, item, exact, tokens),
            ...rows.filter((r) => r.item_code !== item.item_code).map((r) => this.blind(ctx, r, undefined, tokens)),
          ];
        }
      }
      return rows.map((r) => this.blind(ctx, r, undefined, tokens));
    }
    return rows.map((r) => this.blind(ctx, r));
  }

  /** The item's serials that contain any searched word, exact match first; capped so the list stays short. */
  private matchingSerials(ctx: Ctx, itemCode: string, tokens: string[], exact?: SerialRow, max = 5) {
    const esc = (t: string) => t.replace(/[%_\\]/g, (m) => '\\' + m);
    const cond = tokens.map(() => "(serial LIKE ? ESCAPE '\\' OR mnf_serial LIKE ? ESCAPE '\\')").join(' OR ');
    const args = tokens.flatMap((t) => [`%${esc(t)}%`, `%${esc(t)}%`]);
    const rows = this.db
      .prepare(
        `SELECT * FROM snapshot_serials WHERE round_id=? AND warehouse=? AND item_code=? AND (${cond})
         ORDER BY CASE WHEN serial=? THEN 0 ELSE 1 END, COALESCE(mnf_serial, serial) LIMIT ?`,
      )
      .all(ctx.roundId, ctx.warehouse, itemCode, ...args, exact?.serial ?? null, max) as SerialRow[];
    return rows.map((x) => ({
      serial: x.mnf_serial || x.serial,
      found: this.serialCounted(ctx.roundId, ctx.warehouse, itemCode, x.serial),
    }));
  }

  /** Exact (case-insensitive) match on the serial number or the manufacturer serial. */
  private findSerial(ctx: Ctx, text: string, itemCode?: string) {
    const t = text.trim();
    if (!t) return undefined;
    return this.db
      .prepare(
        `SELECT * FROM snapshot_serials
         WHERE round_id=? AND warehouse=? AND (? IS NULL OR item_code=?)
           AND (serial = ? COLLATE NOCASE OR mnf_serial = ? COLLATE NOCASE)
         ORDER BY CASE WHEN mnf_serial = ? COLLATE NOCASE THEN 0 ELSE 1 END
         LIMIT 1`,
      )
      .get(ctx.roundId, ctx.warehouse, itemCode ?? null, itemCode ?? null, t, t, t) as SerialRow | undefined;
  }

  private isSerialManaged(roundId: number, warehouse: string, itemCode: string) {
    return !!this.db
      .prepare('SELECT 1 FROM snapshot_serials WHERE round_id=? AND warehouse=? AND item_code=? LIMIT 1')
      .get(roundId, warehouse, itemCode);
  }

  /** A serial is counted once per round, and (separately) once more in a recount. */
  private serialCounted(roundId: number, warehouse: string, itemCode: string, serial: string, type: 'count' | 'recount' = 'count') {
    return !!this.db
      .prepare(
        "SELECT 1 FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND serial=? AND type=? AND status='saved' LIMIT 1",
      )
      .get(roundId, warehouse, itemCode, serial, type);
  }

  private blind(ctx: Ctx, r: SnapRow, matched?: SerialRow, tokens?: string[]): BlindItem {
    const counted = !!this.db
      .prepare(
        "SELECT 1 FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved' AND type IN ('count','correction') LIMIT 1",
      )
      .get(ctx.roundId, r.warehouse, r.item_code);
    const serialManaged = this.isSerialManaged(ctx.roundId, r.warehouse, r.item_code);
    // A counter gets a serial back only when he typed or scanned it in full (review 19.12: a partial search listed
    // SAP's serials, i.e. what is supposed to be on the shelf). Managers keep the partial search.
    const serials = !serialManaged || !tokens?.length
      ? []
      : ctx.role === 'counter'
        ? matched
          ? [{ serial: matched.mnf_serial || matched.serial, found: this.serialCounted(ctx.roundId, r.warehouse, r.item_code, matched.serial) }]
          : []
        : this.matchingSerials(ctx, r.item_code, tokens, matched);
    return {
      warehouse: r.warehouse,
      itemCode: r.item_code,
      itemName: r.item_name,
      barcodes: r.barcodes ? r.barcodes.split(' ') : [],
      counted,
      ...(() => {
        const rr = this.openRecount(ctx.roundId, r.warehouse, r.item_code);
        return { recountRequested: !!rr, ...(rr?.note ? { recountNote: rr.note } : {}) };
      })(),
      serialManaged,
      ...(serialManaged
        ? {
            serialsFound: (
              this.db
                .prepare(
                  "SELECT COUNT(DISTINCT serial) n FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND serial IS NOT NULL AND type='count' AND status='saved'",
                )
                .get(ctx.roundId, r.warehouse, r.item_code) as { n: number }
            ).n,
          }
        : {}),
      ...(serials.length ? { serials } : {}),
      ...(matched
        ? {
            matchedSerial: matched.mnf_serial || matched.serial,
            serialCounted: this.serialCounted(ctx.roundId, r.warehouse, r.item_code, matched.serial),
          }
        : {}),
    };
  }

  private openRecount(roundId: number, warehouse: string, itemCode: string) {
    return this.db
      .prepare(
        "SELECT id, assigned_to, note FROM recount_requests WHERE round_id=? AND warehouse=? AND item_code=? AND status='open' ORDER BY id DESC LIMIT 1",
      )
      .get(roundId, warehouse, itemCode) as { id: number; assigned_to: number | null; note: string | null } | undefined;
  }

  /**
   * Records one count action. Idempotent on `id` (generated on the device),
   * so double taps and network retries never create duplicates (spec §8.2).
   */
  record(
    user: User,
    roundId: number,
    input: { id: string; warehouse?: string; itemCode: string; qty: number; correction?: boolean; note?: string; serial?: string },
  ): CountResult {
    if (!UUID.test(input.id)) throw new AppError('VALIDATION', 'מזהה פעולה לא תקין');

    const existing = this.db.prepare('SELECT * FROM count_actions WHERE id=?').get(input.id) as ActionRow | undefined;
    if (existing) {
      if (existing.user_id !== user.id || existing.round_id !== roundId) {
        throw new AppError('CONFLICT', 'מזהה פעולה כבר בשימוש');
      }
      return this.result(existing, true, user);
    }

    const ctx = this.context(user, roundId, input.warehouse);
    const item = this.db
      .prepare('SELECT * FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?')
      .get(roundId, ctx.warehouse, input.itemCode) as SnapRow | undefined;
    if (!item) throw new AppError('NOT_FOUND', 'הפריט לא קיים ב-SAP במחסן הזה. אפשר לדווח עליו כפריט חריג.');

    const qty = Number(input.qty);
    if (!Number.isInteger(qty)) throw new AppError('VALIDATION', 'הכמות חייבת להיות מספר שלם (יחידות בודדות)');
    let type: ActionType;
    if (input.correction) {
      if (qty === 0 || Math.abs(qty) > MAX_QTY) throw new AppError('VALIDATION', 'תיקון חייב להיות כמות שונה מאפס');
      if (!input.note?.trim()) throw new AppError('VALIDATION', 'בתיקון חובה לכתוב סיבה');
      if (this.isSerialManaged(roundId, ctx.warehouse, input.itemCode)) {
        throw new AppError('VALIDATION', 'בפריט עם מס"ד לא עושים תיקון כמות: מבטלים את הספירה של היחידה הלא נכונה');
      }
      if (this.totals(roundId, ctx.warehouse, input.itemCode).counted + qty < 0) {
        throw new AppError('VALIDATION', 'התיקון יוצר כמות שלילית. אפשר להוריד רק ממה שכבר נספר.');
      }
      // review 19.12: a counter's correction may only take back what he counted himself, not another counter's units
      if (user.role === 'counter' && this.ownCounted(roundId, ctx.warehouse, input.itemCode, user.id) + qty < 0) {
        throw new AppError('VALIDATION', 'אפשר לתקן רק את מה שספרת בעצמך. ספירה של סופר אחר מתקן רק מנהל.');
      }
      type = 'correction';
    } else {
      if (qty < 0 || qty > MAX_QTY) throw new AppError('VALIDATION', `הכמות חייבת להיות בין 0 ל-${MAX_QTY.toLocaleString()}`);
      type = 'count';
    }

    // A recount exists only in review (review 19.12: a request left open after review->open turned normal counts
    // of other zones into recounts).
    const recount = ctx.status === 'review' ? this.openRecount(roundId, ctx.warehouse, input.itemCode) : undefined;
    if (recount && type === 'count') {
      const assignee = recount.assigned_to
        ? (this.db.prepare('SELECT active FROM users WHERE id=?').get(recount.assigned_to) as { active: number } | undefined)
        : undefined;
      if (recount.assigned_to && assignee?.active && recount.assigned_to !== user.id && user.role !== 'manager') {
        throw new AppError('FORBIDDEN', 'הספירה החוזרת לפריט הזה שויכה לסופר אחר');
      }
      type = 'recount';
    }

    // Serial-managed items: every count is one specific unit (Moti 07/12).
    let serial: string | null = null;
    const serialManaged = this.isSerialManaged(roundId, ctx.warehouse, input.itemCode);
    if (input.serial?.trim()) {
      if (!serialManaged) throw new AppError('VALIDATION', 'לפריט הזה אין מספרים סידוריים ב-SAP');
      if (type === 'correction') throw new AppError('VALIDATION', 'בתיקון לא מציינים מס"ד');
      const found = this.findSerial(ctx, input.serial, input.itemCode);
      if (!found) {
        throw new AppError('NOT_FOUND', `המס"ד ${input.serial.trim()} לא קיים ב-SAP לפריט הזה. אפשר לדווח עליו כפריט חריג.`);
      }
      if (qty !== 1) throw new AppError('VALIDATION', 'כל מס"ד הוא יחידה אחת');
      if (this.serialCounted(roundId, ctx.warehouse, input.itemCode, found.serial, type === 'recount' ? 'recount' : 'count')) {
        throw new AppError('CONFLICT', `המס"ד ${found.mnf_serial || found.serial} כבר נספר בסבב הזה`);
      }
      serial = found.serial;
    } else if (serialManaged && type !== 'correction') {
      throw new AppError('VALIDATION', 'פריט עם מספרים סידוריים: יש להקליד או לסרוק את המס"ד של כל יחידה');
    }

    if (ctx.status === 'paused') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב מושהה כרגע. המתינו להודעת המנהל.');
    if (ctx.status === 'closed') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב סגור');
    if (ctx.status === 'review' && type !== 'recount') {
      throw new AppError('ROUND_NOT_ACTIVE', 'הסבב בבקרה. אפשר לספור רק פריטים שסומנו לספירה חוזרת.');
    }

    this.db
      .prepare(
        `INSERT INTO count_actions (id, round_id, warehouse, item_code, zone_id, user_id, qty, type, note, serial)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(input.id, roundId, ctx.warehouse, input.itemCode, ctx.zoneId, user.id, qty, type, input.note?.trim() || null, serial);
    this.clearApproval(user, roundId, ctx.warehouse, input.itemCode, 'count');
    // Counting again after "finished" means the counter is back at work.
    this.db.prepare('UPDATE assignments SET finished_at=NULL WHERE round_id=? AND user_id=? AND finished_at IS NOT NULL').run(roundId, user.id);
    const row = this.db.prepare('SELECT * FROM count_actions WHERE id=?').get(input.id) as ActionRow;
    return this.result(row, false, user);
  }

  private totals(roundId: number, warehouse: string, itemCode: string, userId?: number) {
    return this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN type IN ('count','correction') THEN qty END),0) AS counted,
                COALESCE(SUM(CASE WHEN type='recount' THEN qty END),0) AS recounted
         FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved'
           ${userId === undefined ? '' : 'AND user_id=?'}`,
      )
      .get(...[roundId, warehouse, itemCode, ...(userId === undefined ? [] : [userId])]) as { counted: number; recounted: number };
  }

  private ownCounted(roundId: number, warehouse: string, itemCode: string, userId: number) {
    return this.totals(roundId, warehouse, itemCode, userId).counted;
  }

  private result(a: ActionRow, duplicate: boolean, user: User): CountResult {
    // Blind count (Izik 18.12, item 11): a counter never sees the SAP quantity or the difference, also not
    // after saving - otherwise a count can be "corrected" until it matches SAP. Managers review, so they see it.
    const reveal = user.role === 'manager';
    const item = this.db
      .prepare('SELECT * FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?')
      .get(a.round_id, a.warehouse, a.item_code) as SnapRow;
    // A counter sees only his own units (review 19.12: the item total showed the other counters' work, and in a
    // recount it showed the first count, so the recount was not independent).
    const t = reveal
      ? this.totals(a.round_id, a.warehouse, a.item_code)
      : this.totals(a.round_id, a.warehouse, a.item_code, a.user_id);
    const compared = a.type === 'recount' ? t.recounted : t.counted;
    return {
      actionId: a.id,
      type: a.type,
      warehouse: a.warehouse,
      itemCode: a.item_code,
      itemName: item.item_name,
      qty: a.qty,
      sapQty: reveal ? item.sap_qty : null,
      totalCounted: t.counted,
      totalRecounted: t.recounted,
      comparedQty: compared,
      comparison: reveal ? compare(compared, item.sap_qty) : null,
      createdAt: a.created_at,
      duplicate,
      serial: a.serial ? this.displaySerial(a.round_id, a.warehouse, a.item_code, a.serial) : null,
    };
  }

  private displaySerial(roundId: number, warehouse: string, itemCode: string, serial: string) {
    const r = this.db
      .prepare('SELECT mnf_serial FROM snapshot_serials WHERE round_id=? AND warehouse=? AND item_code=? AND serial=?')
      .get(roundId, warehouse, itemCode, serial) as { mnf_serial: string | null } | undefined;
    return r?.mnf_serial || serial;
  }

  /** The counter's own recent actions (spec scenario D: survives logout). */
  myActions(user: User, roundId: number, limit = 100) {
    return this.db
      .prepare(
        `SELECT c.id, c.warehouse, c.item_code AS itemCode, s.item_name AS itemName, c.qty, c.type, c.status,
                COALESCE((SELECT NULLIF(x.mnf_serial,'') FROM snapshot_serials x WHERE x.round_id=c.round_id AND x.warehouse=c.warehouse
                          AND x.item_code=c.item_code AND x.serial=c.serial), c.serial) AS serial,
                c.note, c.cancel_reason AS cancelReason, c.created_at AS createdAt
         FROM count_actions c JOIN snapshot_items s
           ON s.round_id=c.round_id AND s.warehouse=c.warehouse AND s.item_code=c.item_code
         WHERE c.round_id=? AND c.user_id=? ORDER BY c.created_at DESC LIMIT ?`,
      )
      .all(roundId, user.id, limit);
  }

  myStats(user: User, roundId: number) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS actions, COUNT(DISTINCT warehouse || '|' || item_code) AS items,
                COALESCE(SUM(CASE WHEN type<>'correction' THEN qty END),0) AS units
         FROM count_actions WHERE round_id=? AND user_id=? AND status='saved'`,
      )
      .get(roundId, user.id) as { actions: number; items: number; units: number };
  }

  /** Cancels by status change: history is never deleted (spec §8.2). */
  cancel(user: User, actionId: string, reason: string) {
    const a = this.db.prepare('SELECT * FROM count_actions WHERE id=?').get(actionId) as ActionRow | undefined;
    if (!a) throw new AppError('NOT_FOUND', 'הפעולה לא נמצאה');
    if (user.role !== 'manager' && a.user_id !== user.id) throw new AppError('FORBIDDEN', 'אפשר לבטל רק פעולות שלך');
    if (a.status === 'cancelled') throw new AppError('CONFLICT', 'הפעולה כבר בוטלה');
    const round = this.rounds.get(a.round_id);
    // a counter may fix his own recount mistake in review (review 19.12); everything else needs an open round or a manager
    // ...but only while the recount is still open: once a manager decided on it, the decision stands (review 19.12:
    // the cancel deleted the approval and the first count went to SAP).
    const ownRecountInReview =
      round.status === 'review' && a.type === 'recount' && !!this.openRecount(a.round_id, a.warehouse, a.item_code);
    if (round.status === 'closed' || (round.status !== 'open' && user.role !== 'manager' && !ownRecountInReview)) {
      throw new AppError('ROUND_NOT_ACTIVE', 'אי אפשר לבטל פעולות בסבב במצב הנוכחי');
    }
    if (!reason.trim()) throw new AppError('VALIDATION', 'חובה לכתוב סיבת ביטול');
    if (a.type !== 'recount') {
      const t = this.totals(a.round_id, a.warehouse, a.item_code);
      if (t.counted - a.qty < 0) {
        throw new AppError('VALIDATION', 'הביטול יוצר כמות שלילית. יש לבטל קודם את התיקון שהוריד מהכמות.');
      }
    }
    // A manager who cancels someone else's count explains why (red team 19.12: shrinkage hidden by a silent cancel).
    if (user.role === 'manager' && a.user_id !== user.id && reason.trim().length < 5) {
      throw new AppError('VALIDATION', 'ביטול ספירה של סופר אחר דורש הסבר של 5 תווים לפחות');
    }
    this.db
      .prepare(
        "UPDATE count_actions SET status='cancelled', cancel_reason=?, cancelled_by=?, cancelled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
      )
      .run(reason.trim(), user.id, actionId);
    this.clearApproval(user, a.round_id, a.warehouse, a.item_code, 'cancel');
    audit(this.db, user.id, 'count.cancel', 'count_action', actionId, { reason, qty: a.qty, item: a.item_code });
    return { ok: true };
  }

  /**
   * A manager's approval was a decision on the counts as they were. When the counts change (new count, recount or a
   * cancel), the approval no longer stands and the item goes back to review (review 19.12: an approved 0 survived the
   * cancel of the only count and reached SAP).
   */
  private clearApproval(user: User, roundId: number, warehouse: string, itemCode: string, why: 'count' | 'cancel') {
    const info = this.db.prepare('DELETE FROM approvals WHERE round_id=? AND warehouse=? AND item_code=?').run(roundId, warehouse, itemCode);
    if (info.changes) audit(this.db, user.id, 'item.approval_cleared', 'item', `${warehouse}/${itemCode}`, { roundId, why });
  }

  /** Item found physically but missing in SAP (spec §9). Idempotent on id. */
  reportException(
    user: User,
    roundId: number,
    input: {
      id: string;
      warehouse?: string;
      code?: string;
      barcode?: string;
      description: string;
      qty: number;
      notes?: string;
      photo?: string;
      serial?: string;
      refSource?: string;
      refItemCode?: string;
    },
  ) {
    if (!UUID.test(input.id)) throw new AppError('VALIDATION', 'מזהה פעולה לא תקין');
    const existing = this.db.prepare('SELECT id, user_id FROM exception_items WHERE id=?').get(input.id) as
      | { id: string; user_id: number }
      | undefined;
    if (existing) {
      if (existing.user_id !== user.id) throw new AppError('CONFLICT', 'מזהה פעולה כבר בשימוש');
      return { id: existing.id, duplicate: true };
    }
    const ctx = this.context(user, roundId, input.warehouse);
    if (ctx.status !== 'open') throw new AppError('ROUND_NOT_ACTIVE', 'אפשר לדווח פריט חריג רק בסבב פתוח');
    if (!input.description?.trim()) throw new AppError('VALIDATION', 'חובה לתאר את הפריט');
    const qty = Number(input.qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QTY) throw new AppError('VALIDATION', 'כמות לא תקינה');
    const serial = input.serial?.trim() || null;
    if (serial) {
      if (qty !== 1) throw new AppError('VALIDATION', 'פריט עם מס״ד נספר כיחידה אחת');
      const dup = this.db
        .prepare('SELECT 1 FROM exception_items WHERE round_id=? AND serial=? COLLATE NOCASE AND cancelled_at IS NULL')
        .get(roundId, serial);
      if (dup) throw new AppError('CONFLICT', `המס״ד ${serial} כבר דווח כפריט חריג בסבב הזה`);
      // A serial that SAP knows in any warehouse of the round is counted on its item, never as an exception
      // (review 19.12; a second review found the same unit counted in warehouse 3 and reported in 01).
      const known = this.db
        .prepare(
          `SELECT warehouse, item_code FROM snapshot_serials WHERE round_id=?
             AND (serial = ? COLLATE NOCASE OR mnf_serial = ? COLLATE NOCASE) LIMIT 1`,
        )
        .get(roundId, serial, serial) as { warehouse: string; item_code: string } | undefined;
      if (known) {
        throw new AppError(
          'CONFLICT',
          `המס״ד ${serial} קיים ב-SAP בפריט ${known.item_code} (מחסן ${known.warehouse}). יש לספור אותו בפריט, לא כפריט חריג.`,
        );
      }
    }
    const code = input.code?.trim();
    if (code) {
      const inSnap = this.db
        .prepare('SELECT 1 FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=? COLLATE NOCASE')
        .get(roundId, ctx.warehouse, code);
      // Shay 31.12: a label whose serial SAP does not know, on an item SAP does know, had no way in: counting refused the
      // serial and this check refused the exception. With an unknown serial on a serial-managed item it is an exception.
      const unknownSerial = !!serial && this.isSerialManaged(roundId, ctx.warehouse, code);
      if (inSnap && !unknownSerial) throw new AppError('CONFLICT', `הפריט ${code} קיים ב-SAP במחסן הזה. יש לספור אותו בפריט, לא כפריט חריג.`);
    }
    // Validate the photo before writing anything, so a bad image never leaves a half-saved item.
    const photo = input.photo ? decodePhoto(input.photo) : null;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO exception_items (id, round_id, warehouse, zone_id, user_id, code, barcode, description, qty, notes,
                                        serial, ref_source, ref_item_code)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.id,
          roundId,
          ctx.warehouse,
          ctx.zoneId,
          user.id,
          input.code?.trim() || null,
          input.barcode?.trim() || null,
          input.description.trim(),
          qty,
          input.notes?.trim() || null,
          serial,
          input.refSource?.trim() || null,
          input.refItemCode?.trim() || null,
        );
      if (photo) {
        this.db
          .prepare('INSERT INTO exception_photos (exception_id, mime, size, data) VALUES (?,?,?,?)')
          .run(input.id, photo.mime, photo.data.length, photo.data);
      }
    })();
    return { id: input.id, duplicate: false, hasPhoto: !!photo };
  }
}

export function compare(counted: number, sap: number): Comparison {
  return counted > sap ? 'higher' : counted < sap ? 'lower' : 'match';
}

interface SnapRow {
  round_id: number;
  warehouse: string;
  item_code: string;
  item_name: string;
  barcodes: string;
  sap_qty: number;
}

interface ActionRow {
  id: string;
  round_id: number;
  warehouse: string;
  item_code: string;
  zone_id: number | null;
  user_id: number;
  qty: number;
  type: ActionType;
  status: 'saved' | 'cancelled';
  note: string | null;
  created_at: string;
  serial: string | null;
}

export interface ItemNote {
  id: string;
  text: string;
  createdAt: string;
  userName: string;
}

interface SerialRow {
  round_id: number;
  warehouse: string;
  item_code: string;
  serial: string;
  mnf_serial: string | null;
}
