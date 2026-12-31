import type { Notifier } from '../notify/mailer.js';
import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import type { SapGateway } from '../sap/types.js';
import { AppError } from './errors.js';
import { explainSendFailure } from './send-error.js';
import type { User } from './users.js';

export type RoundStatus = 'open' | 'paused' | 'review' | 'closed';

export interface Round {
  id: number;
  name: string;
  status: RoundStatus;
  warehouses: string[];
  snapshotAt: string;
  snapshotTransNum: number;
  createdAt: string;
  createdBy: string;
  closedAt: string | null;
  sapDocEntry: number | null;
  sapDocNum: number | null;
  sapSentAt: string | null;
  sapSentBy: string | null;
  sapPostingNum: number | null;
  sapPostedAt: string | null;
  sapPostedBy: string | null;
  /** Lines left out of the posting (serial/batch items with a variance): to be posted by hand in SAP. */
  sapManualLines: ManualLine[];
  /** Counted items that moved in SAP after the snapshot: kept out of the automatic update, handled by hand (Izik 19.12). */
  sapMovedLines: MovedLine[];
  /** A send to SAP whose outcome is unknown (the answer was lost). Cleared once SAP was checked. */
  sapSendAttemptedAt: string | null;
  /** Part of a consolidation (several rounds -> one SAP counting document). Sent only through it. */
  consolidationId: number | null;
  /** an approver allowed the send to SAP (Izik 31.12); gone when the round is reopened, consolidated or released */
  sapApprovedAt: string | null;
  sapApprovedBy: string | null;
  /** Who counts in this round: everyone assigned to it, and anyone who saved a count in it (Izik 27.12). */
  counters: string[];
}

export interface MovedLine {
  itemCode: string;
  warehouse: string;
  itemName: string;
  countedQty: number;
  sapQty: number;
  /** 'send' = moved before the counting document was created; 'post' = moved between the document and the posting */
  stage: 'send' | 'post';
}

export interface ManualLine {
  itemCode: string;
  warehouse: string;
  countedQty: number;
  inWhsQty: number;
  variance: number;
  /** 'serial' (default, older rows) = serial/batch item with a variance; 'mismatch' = SAP's in-warehouse qty in the
   * counting document differs from the frozen snapshot the count was approved against */
  reason?: 'serial' | 'mismatch' | 'noprice';
  /** the frozen snapshot qty, for 'mismatch' */
  snapshotQty?: number;
}

export interface Zone {
  id: number;
  warehouse: string;
  name: string;
}

export interface Assignment {
  userId: number;
  displayName: string;
  zoneId: number;
  zoneName: string;
  warehouse: string;
  finishedAt: string | null;
  /** Who else counts on this user's device (free text, written by a manager). */
  helpers: string | null;
}

const TRANSITIONS: Record<RoundStatus, RoundStatus[]> = {
  open: ['paused', 'review'],
  paused: ['open'],
  review: ['open', 'closed'],
  closed: ['review'],
};

interface RoundRow {
  id: number;
  name: string;
  status: RoundStatus;
  snapshot_at: string;
  snapshot_trans_num: number;
  created_at: string;
  created_by_name: string;
  closed_at: string | null;
  sap_doc_entry: number | null;
  sap_doc_num: number | null;
  sap_sent_at: string | null;
  sap_sent_by_name: string | null;
  sap_posting_num: number | null;
  sap_posted_at: string | null;
  sap_posted_by_name: string | null;
  sap_manual_lines: string | null;
  sap_moved_lines: string | null;
  sap_send_attempted_at: string | null;
  consolidation_id: number | null;
  sap_approved_at: string | null;
  sap_approved_by_name: string | null;
}

const ROUND_SELECT = `SELECT r.*, u.display_name AS created_by_name, us.display_name AS sap_sent_by_name,
         up.display_name AS sap_posted_by_name, ua.display_name AS sap_approved_by_name,
         (SELECT cr.consolidation_id FROM consolidation_rounds cr WHERE cr.round_id=r.id) AS consolidation_id
       FROM rounds r JOIN users u ON u.id=r.created_by
       LEFT JOIN users us ON us.id=r.sap_sent_by LEFT JOIN users up ON up.id=r.sap_posted_by
       LEFT JOIN users ua ON ua.id=r.sap_approved_by`;

const BUSY_MSG = 'פעולה אחרת על הסבב הזה עדיין בביצוע (למשל שליחה ל-SAP). נסו שוב בעוד רגע.';

const NEW_ITEMS_EVERY_MS = 30_000;
const NEW_ITEMS_WAIT_MS = 8_000;

export class RoundService {
  /** Rounds with a slow action in progress (close, SAP send/post, status change). One Node process per instance. */
  private busy = new Set<number>();

  constructor(
    private db: Db,
    private sap: SapGateway,
    private allowedWarehouses: { code: string; name: string }[],
    private opts: { allowPosting?: boolean; notifier?: Notifier; approvalRequired?: boolean } = {},
  ) {}

  /**
   * Runs fn while no other slow action runs on the same round. A double click, or two managers at once, get a clear
   * refusal instead of a second SAP document (review 19.12: two clicks created two documents).
   */
  private async exclusive<T>(roundId: number, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(roundId)) throw new AppError('CONFLICT', BUSY_MSG);
    this.busy.add(roundId);
    try {
      return await fn();
    } finally {
      this.busy.delete(roundId);
    }
  }

  isBusy(roundId: number) {
    return this.busy.has(roundId);
  }

  /**
   * Runs fn while none of these rounds has another slow action running, and keeps them locked meanwhile. Used by the
   * consolidated send, so a round can never be sent on its own and inside a consolidation at the same time.
   */
  async lockRounds<T>(roundIds: number[], fn: () => Promise<T>): Promise<T> {
    if (roundIds.some((id) => this.busy.has(id))) throw new AppError('CONFLICT', BUSY_MSG);
    roundIds.forEach((id) => this.busy.add(id));
    try {
      return await fn();
    } finally {
      roundIds.forEach((id) => this.busy.delete(id));
    }
  }

  get approvalRequired() {
    return !!this.opts.approvalRequired;
  }

  get postingEnabled() {
    return !!this.opts.allowPosting;
  }

  warehouses() {
    return this.allowedWarehouses;
  }

  list(): Round[] {
    const rows = this.db
      .prepare(
        `${ROUND_SELECT}
         ORDER BY CASE r.status WHEN 'closed' THEN 1 ELSE 0 END, r.id DESC`,
      )
      .all() as RoundRow[];
    return rows.map((r) => this.toRound(r));
  }

  get(id: number): Round {
    const r = this.db
      .prepare(`${ROUND_SELECT} WHERE r.id=?`)
      .get(id) as RoundRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'סבב הספירה לא נמצא');
    return this.toRound(r);
  }

  private toRound(r: RoundRow): Round {
    const warehouses = (
      this.db.prepare('SELECT warehouse FROM round_warehouses WHERE round_id=? ORDER BY warehouse').all(r.id) as {
        warehouse: string;
      }[]
    ).map((w) => w.warehouse);
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      warehouses,
      snapshotAt: r.snapshot_at,
      snapshotTransNum: r.snapshot_trans_num,
      createdAt: r.created_at,
      createdBy: r.created_by_name,
      closedAt: r.closed_at,
      sapDocEntry: r.sap_doc_entry,
      sapDocNum: r.sap_doc_num,
      sapSentAt: r.sap_sent_at,
      sapSentBy: r.sap_sent_by_name,
      sapPostingNum: r.sap_posting_num,
      sapPostedAt: r.sap_posted_at,
      sapPostedBy: r.sap_posted_by_name,
      sapManualLines: r.sap_manual_lines ? (JSON.parse(r.sap_manual_lines) as ManualLine[]) : [],
      sapMovedLines: r.sap_moved_lines ? (JSON.parse(r.sap_moved_lines) as MovedLine[]) : [],
      sapSendAttemptedAt: r.sap_send_attempted_at,
      consolidationId: r.consolidation_id,
      sapApprovedAt: r.sap_approved_at,
      sapApprovedBy: r.sap_approved_by_name,
      counters: (
        this.db
          .prepare(
            `SELECT u.display_name n, (SELECT helpers FROM assignments a WHERE a.round_id=? AND a.user_id=u.id) h
             FROM users u WHERE u.id IN (
               SELECT user_id FROM assignments WHERE round_id=?
               UNION SELECT user_id FROM count_actions WHERE round_id=? AND status='saved')
             ORDER BY u.display_name`,
          )
          .all(r.id, r.id, r.id) as { n: string; h: string | null }[]
      ).map((x) => (x.h ? `${x.n} (+ ${x.h})` : x.n)),
    };
  }

  async create(actor: User, input: { name: string; warehouses: string[]; zones: { warehouse: string; name: string }[] }) {
    const name = input.name.trim();
    if (!name) throw new AppError('VALIDATION', 'חסר שם לסבב');
    const allowed = new Set(this.allowedWarehouses.map((w) => w.code));
    const warehouses = [...new Set(input.warehouses)];
    if (warehouses.length === 0 || warehouses.some((w) => !allowed.has(w))) {
      throw new AppError('VALIDATION', 'יש לבחור מחסן מתוך המחסנים המוגדרים');
    }
    // Izik 27.12: several rounds may run in the same warehouse (Maly's "temporary counts"). SAP allows an item in only
    // one open counting document per warehouse, so such rounds are sent together, as one consolidated document.

    let snapshot;
    try {
      snapshot = await this.sap.loadSnapshot(warehouses);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'לא הצלחנו לקרוא את המלאי מ-SAP. הסבב לא נפתח.', String(e));
    }
    if (snapshot.rows.length === 0) throw new AppError('SAP_ERROR', 'SAP החזיר רשימת פריטים ריקה למחסנים שנבחרו');

    const snapshotAt = new Date().toISOString();
    const roundId = this.db.transaction(() => {
      const info = this.db
        .prepare('INSERT INTO rounds (name, status, snapshot_trans_num, snapshot_at, created_by) VALUES (?,?,?,?,?)')
        .run(name, 'open', snapshot.lastTransNum, snapshotAt, actor.id);
      const id = Number(info.lastInsertRowid);
      const insW = this.db.prepare('INSERT INTO round_warehouses (round_id, warehouse) VALUES (?,?)');
      warehouses.forEach((w) => insW.run(id, w));
      const insS = this.db.prepare(
        'INSERT OR REPLACE INTO snapshot_items (round_id, warehouse, item_code, item_name, barcodes, sap_qty) VALUES (?,?,?,?,?,?)',
      );
      const insB = this.db.prepare('INSERT OR IGNORE INTO barcodes (round_id, barcode, item_code) VALUES (?,?,?)');
      const insSer = this.db.prepare(
        'INSERT OR IGNORE INTO snapshot_serials (round_id, warehouse, item_code, serial, mnf_serial) VALUES (?,?,?,?,?)',
      );
      for (const r of snapshot.rows) {
        insS.run(id, r.warehouse, r.itemCode, r.itemName, r.barcodes.join(' '), r.onHand);
        r.barcodes.forEach((b) => insB.run(id, b, r.itemCode));
        r.serials?.forEach((x) => insSer.run(id, r.warehouse, r.itemCode, x.serial, x.mnfSerial ?? null));
      }
      const insZ = this.db.prepare('INSERT OR IGNORE INTO zones (round_id, warehouse, name) VALUES (?,?,?)');
      for (const z of input.zones) {
        if (!warehouses.includes(z.warehouse) || !z.name.trim()) continue;
        insZ.run(id, z.warehouse, z.name.trim());
      }
      audit(this.db, actor.id, 'round.create', 'round', id, {
        warehouses,
        items: snapshot.rows.length,
        transNum: snapshot.lastTransNum,
      });
      return id;
    })();
    return this.get(roundId);
  }

  private newItemsAt = new Map<number, number>();
  private newItemsRun = new Map<number, Promise<number>>();

  /**
   * Yinon 28.12: the round's item list is frozen when it opens, so an item opened in SAP later could not be counted.
   * Called when a search finds nothing: reads SAP again (READ-ONLY) and adds only what the round does not have yet.
   * Existing items keep their snapshot quantity. Runs at most once in NEW_ITEMS_EVERY_MS per round; a search never
   * waits more than NEW_ITEMS_WAIT_MS and never fails because of it. Returns the number of items/barcodes added.
   */
  async addNewItems(roundId: number, now = Date.now()): Promise<number> {
    if (this.get(roundId).status !== 'open') return 0;
    let run = this.newItemsRun.get(roundId);
    if (!run) {
      if (now - (this.newItemsAt.get(roundId) ?? 0) < NEW_ITEMS_EVERY_MS) return 0;
      this.newItemsAt.set(roundId, now);
      run = this.readNewItems(roundId)
        .catch((e) => {
          console.warn('[sap] new items not read:', e instanceof Error ? e.message : e);
          return 0;
        })
        .finally(() => this.newItemsRun.delete(roundId));
      this.newItemsRun.set(roundId, run);
    }
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<number>((r) => (timer = setTimeout(() => r(0), NEW_ITEMS_WAIT_MS)));
    return Promise.race([run, limit]).finally(() => clearTimeout(timer));
  }

  private async readNewItems(roundId: number) {
    const snapshot = await this.sap.loadSnapshot(this.get(roundId).warehouses);
    return this.db.transaction(() => {
      // the round may have been closed or deleted while SAP was read
      const r = this.db.prepare('SELECT status FROM rounds WHERE id=?').get(roundId) as { status: string } | undefined;
      if (r?.status !== 'open') return 0;
      const insS = this.db.prepare(
        'INSERT OR IGNORE INTO snapshot_items (round_id, warehouse, item_code, item_name, barcodes, sap_qty) VALUES (?,?,?,?,?,?)',
      );
      const insB = this.db.prepare('INSERT OR IGNORE INTO barcodes (round_id, barcode, item_code) VALUES (?,?,?)');
      const insSer = this.db.prepare(
        'INSERT OR IGNORE INTO snapshot_serials (round_id, warehouse, item_code, serial, mnf_serial) VALUES (?,?,?,?,?)',
      );
      const added: string[] = [];
      let barcodes = 0;
      for (const x of snapshot.rows) {
        const isNew = insS.run(roundId, x.warehouse, x.itemCode, x.itemName, x.barcodes.join(' '), x.onHand).changes > 0;
        for (const b of x.barcodes) barcodes += insB.run(roundId, b, x.itemCode).changes;
        if (!isNew) continue;
        added.push(`${x.warehouse}/${x.itemCode}`);
        x.serials?.forEach((n) => insSer.run(roundId, x.warehouse, x.itemCode, n.serial, n.mnfSerial ?? null));
      }
      if (added.length || barcodes) {
        audit(this.db, null, 'round.new_items', 'round', roundId, { count: added.length, items: added.slice(0, 50), barcodes });
      }
      return added.length + barcodes;
    })();
  }

  /**
   * Izik 27.12: deletes a round from the app, with everything counted in it. Never one that went to SAP (or whose
   * send is unclear) or that belongs to a consolidation. SAP is not touched. The audit log keeps a record.
   */
  remove(actor: User, roundId: number, confirmText: string) {
    const round = this.get(roundId);
    if (confirmText.trim() !== round.name.trim()) {
      throw new AppError('VALIDATION', 'לאישור המחיקה יש להקליד את שם הסבב בדיוק כפי שהוא מופיע');
    }
    if (this.busy.has(roundId)) throw new AppError('CONFLICT', BUSY_MSG);
    if (round.sapSentAt) throw new AppError('CONFLICT', `הסבב נשלח ל-SAP (מסמך ספירה ${round.sapDocNum}) ולא ניתן למחוק אותו`);
    if (round.sapSendAttemptedAt) {
      throw new AppError('CONFLICT', 'שליחה של הסבב ל-SAP לא הסתיימה בבירור. יש לבדוק ב-SAP לפני מחיקה (פתיחה מחדש של הסבב בודקת זאת).');
    }
    if (round.consolidationId) {
      throw new AppError('CONFLICT', `הסבב שייך לריכוז ספירות #${round.consolidationId}. יש לבטל קודם את הריכוז.`);
    }
    const counts = this.db
      .prepare("SELECT COUNT(*) n FROM count_actions WHERE round_id=? AND status='saved'")
      .get(roundId) as { n: number };
    this.db.transaction(() => {
      const again = this.db.prepare('SELECT sap_sent_at, sap_send_attempted_at FROM rounds WHERE id=?').get(roundId) as
        | { sap_sent_at: string | null; sap_send_attempted_at: string | null }
        | undefined;
      if (!again || again.sap_sent_at || again.sap_send_attempted_at) throw new AppError('CONFLICT', 'מצב הסבב השתנה בינתיים. רעננו את המסך.');
      if (this.db.prepare('SELECT 1 FROM consolidation_rounds WHERE round_id=?').get(roundId)) {
        throw new AppError('CONFLICT', 'הסבב צורף בינתיים לריכוז ספירות');
      }
      this.db.prepare('DELETE FROM exception_photos WHERE exception_id IN (SELECT id FROM exception_items WHERE round_id=?)').run(roundId);
      for (const t of [
        'item_notes',
        'approvals',
        'recount_requests',
        'exception_items',
        'count_actions',
        'assignments',
        'snapshot_serials',
        'barcodes',
        'snapshot_items',
        'zones',
        'round_warehouses',
      ]) {
        this.db.prepare(`DELETE FROM ${t} WHERE round_id=?`).run(roundId);
      }
      this.db.prepare('DELETE FROM rounds WHERE id=?').run(roundId);
    })();
    audit(this.db, actor.id, 'round.deleted', 'round', roundId, {
      name: round.name,
      status: round.status,
      warehouses: round.warehouses,
      savedCounts: counts.n,
    });
    return { deleted: true };
  }

  zones(roundId: number): Zone[] {
    return this.db
      .prepare('SELECT id, warehouse, name FROM zones WHERE round_id=? ORDER BY warehouse, name')
      .all(roundId) as Zone[];
  }

  addZone(actor: User, roundId: number, warehouse: string, name: string) {
    const round = this.get(roundId);
    if (round.status === 'closed') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב סגור');
    if (!round.warehouses.includes(warehouse)) throw new AppError('VALIDATION', 'המחסן לא שייך לסבב');
    if (!name.trim()) throw new AppError('VALIDATION', 'חסר שם לאזור');
    try {
      const info = this.db
        .prepare('INSERT INTO zones (round_id, warehouse, name) VALUES (?,?,?)')
        .run(roundId, warehouse, name.trim());
      audit(this.db, actor.id, 'zone.create', 'round', roundId, { warehouse, name });
      return { id: Number(info.lastInsertRowid), warehouse, name: name.trim() };
    } catch {
      throw new AppError('CONFLICT', 'כבר קיים אזור בשם הזה במחסן');
    }
  }

  assignments(roundId: number): Assignment[] {
    return this.db
      .prepare(
        `SELECT a.user_id AS userId, u.display_name AS displayName, z.id AS zoneId, z.name AS zoneName, z.warehouse,
                a.finished_at AS finishedAt, a.helpers
         FROM assignments a JOIN users u ON u.id=a.user_id JOIN zones z ON z.id=a.zone_id
         WHERE a.round_id=? ORDER BY u.display_name`,
      )
      .all(roundId) as Assignment[];
  }

  assign(actor: User, roundId: number, userId: number, zoneId: number | null) {
    const round = this.get(roundId);
    if (round.status === 'closed') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב סגור');
    const user = this.db.prepare('SELECT active FROM users WHERE id=?').get(userId) as { active: number } | undefined;
    if (!user?.active) throw new AppError('VALIDATION', 'המשתמש לא קיים או לא פעיל');
    if (zoneId === null) {
      this.db.prepare('DELETE FROM assignments WHERE round_id=? AND user_id=?').run(roundId, userId);
    } else {
      const zone = this.db.prepare('SELECT id FROM zones WHERE id=? AND round_id=?').get(zoneId, roundId);
      if (!zone) throw new AppError('VALIDATION', 'האזור לא שייך לסבב');
      this.db
        .prepare(
          `INSERT INTO assignments (round_id, user_id, zone_id) VALUES (?,?,?)
           ON CONFLICT(round_id, user_id) DO UPDATE SET zone_id=excluded.zone_id`,
        )
        .run(roundId, userId, zoneId);
    }
    audit(this.db, actor.id, 'round.assign', 'round', roundId, { userId, zoneId });
    return this.assignments(roundId);
  }

  /** Who else counts on this assigned user's device (Izik 27.12). Free text; empty clears it. Changes no count. */
  setHelpers(actor: User, roundId: number, userId: number, helpers: string) {
    const round = this.get(roundId);
    if (round.status === 'closed') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב סגור');
    const text = helpers.trim().replace(/\s+/g, ' ') || null;
    const info = this.db.prepare('UPDATE assignments SET helpers=? WHERE round_id=? AND user_id=?').run(text, roundId, userId);
    if (!info.changes) throw new AppError('VALIDATION', 'המשתמש לא משובץ לסבב הזה');
    audit(this.db, actor.id, 'round.helpers', 'round', roundId, { userId, helpers: text });
    return this.assignments(roundId);
  }

  /** Counter's "finished counting" (true) or "continue counting" (false). Changes no count. */
  setFinished(user: User, roundId: number, finished: boolean) {
    const round = this.get(roundId);
    if (round.status === 'closed') throw new AppError('ROUND_NOT_ACTIVE', 'הסבב סגור');
    const info = this.db
      .prepare(
        `UPDATE assignments SET finished_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END
         WHERE round_id=? AND user_id=?`,
      )
      .run(finished ? 1 : 0, roundId, user.id);
    if (info.changes === 0) throw new AppError('VALIDATION', 'אין לך שיוך לסבב הזה');
    audit(this.db, user.id, finished ? 'counter.finished' : 'counter.resumed', 'round', roundId);
    return this.assignmentFor(user.id) ?? null;
  }

  /** A recount sends the counter(s) of that warehouse back to work. */
  reopenCounters(roundId: number, warehouse: string, userId?: number | null) {
    this.db
      .prepare(
        `UPDATE assignments SET finished_at=NULL
         WHERE round_id=? AND (user_id=? OR (? IS NULL AND zone_id IN (SELECT id FROM zones WHERE round_id=? AND warehouse=?)))`,
      )
      .run(roundId, userId ?? null, userId ?? null, roundId, warehouse);
  }

  /** The active round + zone a counter works in. */
  /**
   * 22.12 red team: a counter prints a label only for a unit of his own round and warehouse, as SAP had it when the
   * round opened (internal serial or the T/M/B label number). Stops printing labels of units in other warehouses.
   */
  serialInAssignment(userId: number, sn: string) {
    const a = this.assignmentFor(userId);
    if (!a) return false;
    return !!this.db
      .prepare(
        `SELECT 1 FROM snapshot_serials WHERE round_id=? AND warehouse=?
           AND (serial=? COLLATE NOCASE OR mnf_serial=? COLLATE NOCASE) LIMIT 1`,
      )
      .get(a.roundId, a.warehouse, sn.trim(), sn.trim());
  }

  assignmentFor(userId: number) {
    return this.db
      .prepare(
        `SELECT r.id AS roundId, r.name AS roundName, r.status, z.id AS zoneId, z.name AS zoneName, z.warehouse,
                a.finished_at AS finishedAt, a.helpers
         FROM assignments a JOIN rounds r ON r.id=a.round_id JOIN zones z ON z.id=a.zone_id
         WHERE a.user_id=? AND r.status <> 'closed' ORDER BY r.id DESC LIMIT 1`,
      )
      .get(userId) as
      | {
          roundId: number;
          roundName: string;
          status: RoundStatus;
          zoneId: number;
          zoneName: string;
          warehouse: string;
          finishedAt: string | null;
        }
      | undefined;
  }

  async freezeCheck(roundId: number) {
    const round = this.get(roundId);
    let movements;
    try {
      movements = await this.sap.getMovementsSince(round.warehouses, round.snapshotTransNum);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'בדיקת ההקפאה מול SAP נכשלה', String(e));
    }
    const nameOf = this.db.prepare(
      'SELECT item_name FROM snapshot_items WHERE round_id=? AND item_code=? LIMIT 1',
    );
    return {
      checkedAt: new Date().toISOString(),
      clean: movements.length === 0,
      movements: movements.map((m) => ({
        ...m,
        itemName: (nameOf.get(roundId, m.itemCode) as { item_name: string } | undefined)?.item_name ?? '',
      })),
    };
  }

  /** Status change from the screens. Closing goes only through close(), which runs all the checks (review 19.12). */
  async setStatus(actor: User, roundId: number, next: RoundStatus, opts: { acknowledgeMovements?: boolean; note?: string } = {}) {
    if (next === 'closed') throw new AppError('VALIDATION', 'סגירת סבב נעשית רק דרך מסך הסגירה, שבודק את כל התנאים');
    return this.exclusive(roundId, () => this.applyStatus(actor, roundId, next, opts));
  }

  private async applyStatus(
    actor: User,
    roundId: number,
    next: RoundStatus,
    opts: { acknowledgeMovements?: boolean; note?: string } = {},
    beforeUpdate?: () => void,
  ) {
    const round = this.get(roundId);
    if (!TRANSITIONS[round.status].includes(next)) {
      throw new AppError('VALIDATION', `אי אפשר לעבור מסטטוס "${STATUS_HE[round.status]}" ל"${STATUS_HE[next]}"`);
    }
    if (round.status === 'closed' && round.sapSentAt) {
      throw new AppError('CONFLICT', 'הסבב כבר נשלח ל-SAP ולא ניתן לפתוח אותו מחדש');
    }
    if (round.consolidationId) {
      throw new AppError('CONFLICT', `הסבב שייך לריכוז ספירות #${round.consolidationId}. כדי לפתוח אותו מחדש יש לבטל קודם את הריכוז.`);
    }
    if (round.status === 'closed' && round.sapSendAttemptedAt) {
      // second review 19.12: a send whose answer was lost may have created a document. Ask SAP before reopening.
      const doc = await this.adoptSentDocument(actor, round);
      if (doc) throw new AppError('CONFLICT', `נמצא ב-SAP מסמך ספירה ${doc.docNum} של הסבב הזה. הסבב לא ייפתח מחדש.`);
    }
    let freeze: Awaited<ReturnType<RoundService['freezeCheck']>> | undefined;
    if (next === 'closed') {
      freeze = await this.freezeCheck(roundId);
      if (!freeze.clean && !opts.acknowledgeMovements) {
        throw new AppError(
          'FREEZE_VIOLATION',
          `נמצאו ${freeze.movements.length} תנועות מלאי ב-SAP מאז פתיחת הסבב. יש לבדוק אותן לפני הסגירה.`,
          freeze,
        );
      }
    }
    this.db.transaction(() => {
      // re-checked with no await in between: nothing may have slipped in while SAP was being asked
      beforeUpdate?.();
      const info = this.db
        .prepare(
          `UPDATE rounds SET status=?, sap_approved_at=NULL, sap_approved_by=NULL,
             closed_at = CASE WHEN ?='closed' THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END,
             closed_by = CASE WHEN ?='closed' THEN ? ELSE NULL END
           WHERE id=? AND status=? AND sap_sent_at IS NULL`,
        )
        .run(next, next, next, actor.id, roundId, round.status);
      if (info.changes !== 1) throw new AppError('CONFLICT', 'מצב הסבב השתנה בינתיים. רעננו את המסך ונסו שוב.');
      if (round.status === 'review' && next === 'open') {
        // second review 19.12: an open recount request left behind made normal counts of other zones into recounts
        this.db
          .prepare("UPDATE recount_requests SET status='done' WHERE round_id=? AND status='open'")
          .run(roundId);
      }
    })();
    audit(this.db, actor.id, 'round.status', 'round', roundId, {
      from: round.status,
      to: next,
      note: opts.note,
      movementsAcknowledged: freeze && !freeze.clean ? freeze.movements.length : undefined,
    });
    return this.get(roundId);
  }

  /**
   * Lines for the SAP Inventory Counting document (Izik 17/12): only items that were counted or approved.
   * Items nobody counted are not sent at all, so their stock in SAP is never touched (no zeroing).
   */
  sapLines(roundId: number) {
    return this.db
      .prepare(
        `SELECT s.warehouse, s.item_code AS itemCode, s.item_name AS itemName, s.sap_qty AS sapQty,
                COALESCE(a.approved_qty, c.counted) AS countedQty
         FROM snapshot_items s
         LEFT JOIN (SELECT warehouse, item_code, SUM(qty) AS counted
                    FROM count_actions WHERE round_id=? AND status='saved' AND type IN ('count','correction')
                    GROUP BY warehouse, item_code) c
           ON c.warehouse=s.warehouse AND c.item_code=s.item_code
         LEFT JOIN approvals a ON a.round_id=s.round_id AND a.warehouse=s.warehouse AND a.item_code=s.item_code
         WHERE s.round_id=? AND (a.approved_qty IS NOT NULL OR c.counted IS NOT NULL)
         ORDER BY s.warehouse, s.item_code`,
      )
      .all(roundId, roundId) as { warehouse: string; itemCode: string; itemName: string; sapQty: number; countedQty: number }[];
  }

  /**
   * Serials found for one item in this round (count or recount), limited to units SAP holds in this warehouse
   * (snapshot). A serial typed as an exception item (not in SAP) is not here: it is added by hand in SAP.
   */
  countedSerials(roundId: number, warehouse: string, itemCode: string) {
    return this.db
      .prepare(
        `SELECT DISTINCT a.serial, s.mnf_serial AS mnfSerial
         FROM count_actions a
         JOIN snapshot_serials s ON s.round_id=a.round_id AND s.warehouse=a.warehouse AND s.item_code=a.item_code AND s.serial=a.serial
         WHERE a.round_id=? AND a.warehouse=? AND a.item_code=? AND a.serial IS NOT NULL AND a.status='saved'
           AND a.type IN ('count','recount')
         ORDER BY a.serial`,
      )
      .all(roundId, warehouse, itemCode) as { serial: string; mnfSerial: string | null }[];
  }

  /** Items with stock that nobody counted. Informational only: they stay as they are in SAP. */
  private uncountedWithStock(roundId: number) {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) n FROM snapshot_items s
           WHERE s.round_id=? AND s.sap_qty > 0
             AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.round_id=s.round_id AND a.warehouse=s.warehouse AND a.item_code=s.item_code)
             AND NOT EXISTS (SELECT 1 FROM count_actions c WHERE c.round_id=s.round_id AND c.warehouse=s.warehouse
                             AND c.item_code=s.item_code AND c.status='saved' AND c.type IN ('count','correction'))`,
        )
        .get(roundId) as { n: number }
    ).n;
  }

  sendPreview(roundId: number) {
    const lines = this.sapLines(roundId);
    return {
      lines: lines.length,
      uncountedWithStock: this.uncountedWithStock(roundId),
      negative: lines.filter((l) => l.countedQty < 0).length,
      diffs: lines.filter((l) => l.countedQty !== l.sapQty).length,
    };
  }

  /**
   * Everything that must be true before closing the round. Read-only: changes nothing.
   * blockers = must be handled first; warnings = shown, need the user's explicit confirmation.
   */
  async closeCheck(roundId: number) {
    const round = this.get(roundId);
    const preview = this.sendPreview(roundId);
    const openRecounts = (
      this.db
        .prepare("SELECT COUNT(*) n FROM recount_requests WHERE round_id=? AND status='open'")
        .get(roundId) as { n: number }
    ).n;
    const unapprovedDiffs = (
      this.db
        .prepare(
          `SELECT COUNT(*) n FROM snapshot_items s
           JOIN (SELECT warehouse, item_code, SUM(qty) q FROM count_actions
                 WHERE round_id=? AND status='saved' AND type IN ('count','correction') GROUP BY warehouse, item_code) c
             ON c.warehouse=s.warehouse AND c.item_code=s.item_code
           WHERE s.round_id=? AND c.q <> s.sap_qty
             AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.round_id=s.round_id AND a.warehouse=s.warehouse AND a.item_code=s.item_code)`,
        )
        .get(roundId, roundId) as { n: number }
    ).n;
    const freeze = await this.freezeCheck(roundId);
    const blockers = this.closeBlockers(roundId);
    return {
      ok: blockers.length === 0,
      blockers,
      freeze,
      lines: preview.lines,
      diffs: preview.diffs,
      uncountedWithStock: preview.uncountedWithStock,
      unapprovedDiffs,
      openRecounts,
    };
  }

  /** What blocks closing, from the local DB only (no await): run again right before the status changes. */
  private closeBlockers(roundId: number) {
    const round = this.get(roundId);
    const preview = this.sendPreview(roundId);
    const n = (q: string) => (this.db.prepare(q).get(roundId, roundId) as { n: number }).n;
    const openRecounts = (
      this.db.prepare("SELECT COUNT(*) n FROM recount_requests WHERE round_id=? AND status='open'").get(roundId) as { n: number }
    ).n;
    // A recount that nobody approved: its result would be ignored and the first count sent (review 19.12).
    const recountNoApproval = n(
      `SELECT COUNT(DISTINCT c.warehouse || '|' || c.item_code) n FROM count_actions c
       WHERE c.round_id=? AND c.type='recount' AND c.status='saved'
         AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.round_id=? AND a.warehouse=c.warehouse AND a.item_code=c.item_code)`,
    );
    const blockers: { code: string; message: string }[] = [];
    if (round.status !== 'review') blockers.push({ code: 'STATUS', message: 'אפשר לסגור רק סבב שנמצא בבקרה' });
    if (openRecounts > 0) blockers.push({ code: 'OPEN_RECOUNTS', message: `${openRecounts} ספירות חוזרות עדיין פתוחות. יש לאשר להן כמות קודם.` });
    if (recountNoApproval > 0) {
      blockers.push({ code: 'RECOUNT_UNAPPROVED', message: `${recountNoApproval} פריטים נספרו בספירה חוזרת ואין להם כמות מאושרת. יש לאשר כמות.` });
    }
    if (preview.negative > 0) blockers.push({ code: 'NEGATIVE', message: `${preview.negative} פריטים עם כמות שלילית. יש לאשר להם כמות קודם.` });
    if (preview.lines === 0) blockers.push({ code: 'EMPTY', message: 'אין פריטים שנספרו' });
    return blockers;
  }

  /**
   * Closes the round for review by Moti and Maly. Sends nothing to SAP.
   * If anything is not clean, nothing is closed.
   */
  async close(actor: User, roundId: number, opts: { acknowledgeMovements?: boolean; note?: string; confirmed?: boolean }) {
    if (!opts.confirmed) throw new AppError('VALIDATION', 'יש לאשר במפורש את סגירת הסבב');
    return this.exclusive(roundId, async () => {
      const check = await this.closeCheck(roundId);
      if (!check.ok) throw new AppError('CONFLICT', check.blockers.map((b) => b.message).join(' '), check);
      if (!check.freeze.clean && (!opts.acknowledgeMovements || !opts.note?.trim())) {
        throw new AppError(
          'FREEZE_VIOLATION',
          `נמצאו ${check.freeze.movements.length} תנועות מלאי ב-SAP מאז פתיחת הסבב. יש לבדוק אותן ולאשר עם הסבר.`,
          check.freeze,
        );
      }
      // A recount or count may have arrived while SAP was being checked: the blockers are checked once more, atomically.
      const round = await this.applyStatus(actor, roundId, 'closed', opts, () => {
        const b = this.closeBlockers(roundId);
        if (b.length) throw new AppError('CONFLICT', b.map((x) => x.message).join(' '), { blockers: b });
      });
      // Tell the authorised SAP user. Fire and forget: a mail problem never blocks or undoes the close.
      void this.opts.notifier
        ?.roundClosed({
          roundId,
          roundName: round.name,
          warehouses: round.warehouses,
          closedBy: actor.displayName || actor.username,
          closedAt: new Date(),
          countedLines: check.lines,
          diffs: check.diffs,
          uncountedWithStock: check.uncountedWithStock,
          movements: check.freeze.movements.length,
          note: opts.note?.trim() || undefined,
        })
        .catch(() => {});
      return { round };
    });
  }

  private assertPoster(actor: User) {
    if (!actor.canPostSap) throw new AppError('FORBIDDEN', 'רק משתמש שהוגדר בשרת כמורשה SAP יכול להעביר ספירות ל-SAP');
  }

  /** Items of the round that have stock movements in SAP after the snapshot (read-only SAP query). */
  private async movedKeys(round: Round) {
    let moved;
    try {
      moved = await this.sap.getMovedItemsSince(round.warehouses, round.snapshotTransNum);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'בדיקת תנועות המלאי ב-SAP נכשלה. לא נשלח דבר.', String(e));
    }
    return new Set(moved.map((m) => `${m.warehouse}|${m.itemCode}`));
  }

  /**
   * Step 1 (authorised user only): creates the Inventory Counting document in SAP. It stays open, like a draft:
   * it does not change stock. Only counted/approved items are sent.
   * Izik 19.12: an item that moved in SAP after the snapshot (sale, receipt, transfer) is NOT sent - its count no
   * longer describes SAP's stock. It is listed for Maly to handle by hand.
   */
  /**
   * READ-ONLY on SAP: is there already a counting document of this round (one whose answer was lost)? If so it is
   * recorded on the round as sent, exactly as if the answer had arrived. Only asked once a send was attempted.
   */
  private async adoptSentDocument(actor: User, round: Round) {
    if (!round.sapSendAttemptedAt) return null;
    let doc;
    try {
      doc = await this.sap.findCountingByReference(sapReference(round.id), round.createdAt.slice(0, 10));
    } catch (e) {
      throw new AppError('SAP_ERROR', 'לא ניתן לבדוק ב-SAP אם מסמך הספירה של הסבב כבר נוצר. לא נשלח דבר.', String(e));
    }
    if (!doc || this.wasReleased(sapReference(round.id), doc.docEntry)) {
      this.db.prepare('UPDATE rounds SET sap_send_attempted_at=NULL WHERE id=?').run(round.id);
      return null;
    }
    this.db
      .prepare(
        `UPDATE rounds SET sap_doc_entry=?, sap_doc_num=?, sap_sent_by=?, sap_send_attempted_at=NULL,
           sap_sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND sap_sent_at IS NULL`,
      )
      .run(doc.docEntry, doc.docNum, actor.id, round.id);
    audit(this.db, actor.id, 'round.sap_sent_adopted', 'round', round.id, doc);
    return { docEntry: doc.docEntry, docNum: doc.docNum };
  }

  /** Was this document closed in SAP and given up earlier? Then it is not the answer of a new send. */
  wasReleased(reference: string, docEntry: number) {
    return !!this.db.prepare('SELECT 1 FROM sap_released_documents WHERE reference=? AND doc_entry=?').get(reference, docEntry);
  }

  /** READ-ONLY on SAP: only a counting document that is closed there, with no posting made from it, can be given up. */
  async assertDocumentGivenUp(docEntry: number, docNum: number | null) {
    let state;
    let posting;
    try {
      state = await this.sap.getCountingState(docEntry);
      posting = await this.sap.findPostingForCounting(docEntry);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'לא ניתן לבדוק את מסמך הספירה ב-SAP. לא השתנה דבר.', String(e));
    }
    if (posting) throw new AppError('CONFLICT', `ממסמך ספירה ${docNum} כבר נעשה עדכון מלאי ב-SAP (מסמך ${posting.docNum}). אי אפשר לשחרר אותו.`);
    if (!state) throw new AppError('CONFLICT', `מסמך ספירה ${docNum} לא נמצא ב-SAP. לא השתנה דבר.`);
    if (state.open) throw new AppError('CONFLICT', `מסמך ספירה ${docNum} עדיין פתוח ב-SAP. יש לסגור אותו קודם ב-SAP, ואז לנסות שוב.`);
  }

  /** Call inside a transaction. The rounds become closed rounds that were never sent; their counts are untouched. */
  forgetDocument(actor: User, reference: string, docEntry: number, docNum: number | null, roundIds: number[]) {
    this.db
      .prepare('INSERT OR IGNORE INTO sap_released_documents (reference, doc_entry, doc_num, released_by) VALUES (?,?,?,?)')
      .run(reference, docEntry, docNum, actor.id);
    const clear = this.db.prepare(
      `UPDATE rounds SET sap_doc_entry=NULL, sap_doc_num=NULL, sap_sent_at=NULL, sap_sent_by=NULL, sap_moved_lines=NULL, sap_manual_lines=NULL,
         sap_approved_at=NULL, sap_approved_by=NULL
       WHERE id=? AND sap_doc_entry=? AND sap_posted_at IS NULL`,
    );
    for (const id of roundIds) {
      if (clear.run(id, docEntry).changes !== 1) throw new AppError('CONFLICT', 'מצב הסבב השתנה בינתיים. רעננו את המסך ונסו שוב.');
    }
  }

  /** Maly 30.12: a round sent too early. Its document was closed by hand in SAP; writes nothing to SAP. */
  async releaseFromSap(actor: User, roundId: number) {
    return this.lockRounds([roundId], async () => {
      const r = this.get(roundId);
      if (r.consolidationId) throw new AppError('CONFLICT', 'הסבב נשלח ל-SAP כחלק מריכוז. השחרור נעשה ממסך הריכוז.');
      if (!r.sapSentAt || !r.sapDocEntry) throw new AppError('CONFLICT', 'הסבב לא נשלח ל-SAP');
      const { sapDocEntry: entry, sapDocNum: num } = r;
      await this.assertDocumentGivenUp(entry, num);
      this.db.transaction(() => this.forgetDocument(actor, sapReference(roundId), entry, num, [roundId]))();
      audit(this.db, actor.id, 'round.sap_released', 'round', roundId, { docEntry: entry, docNum: num });
      return { released: true };
    });
  }

  /** READ-ONLY on SAP: a posting already made from this round's counting document (answer lost) is recorded. */
  private async adoptPosting(actor: User, round: Round) {
    if (!round.sapDocEntry) return null;
    let p;
    try {
      p = await this.sap.findPostingForCounting(round.sapDocEntry);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'לא ניתן לבדוק ב-SAP אם המלאי כבר עודכן ממסמך הספירה. לא עודכן דבר.', String(e));
    }
    if (!p) return null;
    this.db
      .prepare(
        `UPDATE rounds SET sap_posting_entry=?, sap_posting_num=?, sap_posted_by=?,
           sap_posted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND sap_posted_at IS NULL`,
      )
      .run(p.docEntry, p.docNum, actor.id, round.id);
    audit(this.db, actor.id, 'round.sap_posted_adopted', 'round', round.id, p);
    return p;
  }

  /**
   * 19.12: SAP's Service Layer refuses a posting based on a counting document for items with a manual UoM group
   * (1470000825), so Maly posts in SAP itself (Inventory Posting, copy from the counting document). This READ-ONLY
   * check finds that posting in SAP and records it on the round.
   */
  async checkSapPosting(actor: User, roundId: number) {
    this.assertPoster(actor);
    return this.exclusive(roundId, async () => {
      const round = this.get(roundId);
      if (!round.sapDocEntry) throw new AppError('VALIDATION', 'הסבב עדיין לא הועבר ל-SAP');
      if (round.sapPostedAt) return { posted: true, docNum: round.sapPostingNum };
      const p = await this.adoptPosting(actor, round);
      return p ? { posted: true, docNum: p.docNum } : { posted: false, docNum: null };
    });
  }

  /** Throws unless an approver allowed this send (Izik 31.12: counts reached SAP before he had checked them). */
  assertSendApproved(approvedAt: string | null) {
    if (this.approvalRequired && !approvedAt) {
      throw new AppError('CONFLICT', 'ההעברה ל-SAP עוד לא אושרה. הכפתור ייפתח אחרי שמנהל מאשר השידור יאשר במסך הזה. לא נשלח דבר.');
    }
  }

  assertApprover(actor: User) {
    if (!actor.canApproveSap) throw new AppError('FORBIDDEN', 'רק מי שהוגדר בשרת כמאשר שידור יכול לאשר העברה ל-SAP');
  }

  /** Approver only: allows the poster to send this round, or takes the permission back. Writes nothing to SAP. */
  async approveSend(actor: User, roundId: number, approved: boolean) {
    this.assertApprover(actor);
    return this.exclusive(roundId, async () => {
      const r = this.get(roundId);
      if (r.sapSentAt) throw new AppError('CONFLICT', `הסבב כבר הועבר ל-SAP (מסמך ספירה ${r.sapDocNum})`);
      if (r.consolidationId) throw new AppError('CONFLICT', `הסבב שייך לריכוז ספירות #${r.consolidationId}. האישור ניתן במסך הריכוז.`);
      const lines = this.sapLines(roundId);
      if (approved) {
        if (r.status !== 'closed') throw new AppError('VALIDATION', 'אפשר לאשר העברה ל-SAP רק לסבב סגור');
        if (lines.length === 0) throw new AppError('VALIDATION', 'אין פריטים לשליחה');
        if (lines.some((l) => l.countedQty < 0)) throw new AppError('VALIDATION', 'יש פריטים עם כמות שלילית. יש לתקן אותם לפני האישור.');
      }
      this.db
        .prepare(
          `UPDATE rounds SET sap_approved_at=CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END, sap_approved_by=CASE WHEN ? THEN ? END
           WHERE id=?`,
        )
        .run(approved ? 1 : 0, approved ? 1 : 0, actor.id, roundId);
      audit(this.db, actor.id, approved ? 'round.sap_approved' : 'round.sap_approval_removed', 'round', roundId, { lines: lines.length });
      return { round: this.get(roundId) };
    });
  }

  async sendToSap(actor: User, roundId: number) {
    this.assertPoster(actor);
    return this.exclusive(roundId, async () => {
      const round = this.get(roundId);
      if (round.status !== 'closed') throw new AppError('VALIDATION', 'אפשר להעביר ל-SAP רק סבב סגור');
      if (round.sapSentAt) throw new AppError('CONFLICT', `הסבב כבר הועבר ל-SAP (מסמך ספירה ${round.sapDocNum})`);
      if (round.consolidationId) {
        throw new AppError('CONFLICT', `הסבב שייך לריכוז ספירות #${round.consolidationId}. השליחה ל-SAP נעשית ממסך הריכוז.`);
      }
      // an earlier send whose answer was lost is looked up in SAP first; nothing new is made without the approval
      if (!round.sapSendAttemptedAt) this.assertSendApproved(round.sapApprovedAt);
      const all = this.sapLines(roundId);
      if (all.length === 0) throw new AppError('VALIDATION', 'אין פריטים לשליחה');
      if (all.some((l) => l.countedQty < 0)) {
        throw new AppError('VALIDATION', 'יש פריטים עם כמות שלילית אחרי תיקונים. יש לאשר להם כמות סופית לפני השליחה.');
      }
      const moved = await this.movedKeys(round);
      const lines = all.filter((l) => !moved.has(`${l.warehouse}|${l.itemCode}`));
      const movedLines: MovedLine[] = all
        .filter((l) => moved.has(`${l.warehouse}|${l.itemCode}`))
        .map((l) => ({ itemCode: l.itemCode, warehouse: l.warehouse, itemName: l.itemName, countedQty: l.countedQty, sapQty: l.sapQty, stage: 'send' }));
      if (lines.length === 0) {
        throw new AppError('VALIDATION', 'כל הפריטים שנספרו זזו ב-SAP אחרי הספירה. אין מה לשלוח אוטומטית - יש לטפל בהם ידנית.');
      }
      // second review 19.12: a send whose answer was lost (timeout, restart) created the document anyway, and the
      // retry created a second one. SAP is asked first; a document of this round is taken over, never repeated.
      const existing = await this.adoptSentDocument(actor, round);
      if (existing) return { ...existing, lines: lines.length, moved: movedLines.length, adopted: true };
      this.assertSendApproved(round.sapApprovedAt);
      this.db.prepare("UPDATE rounds SET sap_send_attempted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(roundId);
      let doc;
      try {
        doc = await this.sap.createInventoryCounting({
          reference: `ספירה #${round.id} ${round.name}`.slice(0, 250),
          ref2: sapReference(round.id),
          countDate: localDate(),
          lines: lines.map((l) => {
            const found = this.countedSerials(roundId, l.warehouse, l.itemCode);
            // more serials than the approved quantity would be refused by SAP and stop the whole document
            const serials = found.length <= l.countedQty ? found : [];
            return { itemCode: l.itemCode, warehouse: l.warehouse, countedQty: l.countedQty, ...(serials.length ? { serials } : {}) };
          }),
        });
      } catch (e) {
        audit(this.db, actor.id, 'round.sap_send_failed', 'round', roundId, { error: String(e) });
        const why = await explainSendFailure(this.sap, e);
        if (why.notCreated) this.db.prepare('UPDATE rounds SET sap_send_attempted_at=NULL WHERE id=?').run(roundId);
        throw new AppError('SAP_ERROR', why.message, String(e));
      }
      this.db
        .prepare(
          `UPDATE rounds SET sap_doc_entry=?, sap_doc_num=?, sap_sent_by=?, sap_moved_lines=?,
             sap_sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), sap_send_attempted_at=NULL WHERE id=?`,
        )
        .run(doc.docEntry, doc.docNum, actor.id, JSON.stringify(movedLines), roundId);
      audit(this.db, actor.id, 'round.sap_sent', 'round', roundId, { ...doc, lines: lines.length, moved: movedLines.length });
      return { ...doc, lines: lines.length, moved: movedLines.length };
    });
  }

  /** READ-ONLY: what the final posting would do, as SAP sees the counting document now. */
  async postingPreview(actor: User, roundId: number) {
    this.assertPoster(actor);
    const round = this.get(roundId);
    if (!round.sapDocEntry) throw new AppError('VALIDATION', 'הסבב עדיין לא הועבר ל-SAP');
    if (round.consolidationId) {
      // the document holds lines of several rounds, each with its own snapshot: the stock update is done in SAP
      throw new AppError('VALIDATION', `מסמך הספירה ${round.sapDocNum} מרכז כמה סבבים. את עדכון המלאי עושים ב-SAP.`);
    }
    let doc;
    try {
      doc = await this.sap.getInventoryCounting(round.sapDocEntry);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'קריאת מסמך הספירה מ-SAP נכשלה', String(e));
    }
    const moved = await this.movedKeys(round);
    const isMoved = (l: (typeof doc.lines)[number]) => moved.has(`${l.warehouse}|${l.itemCode}`);
    // TEST_OIG 19.12: SAP computes the counting line's in-warehouse qty itself (from its stock journal). Where that
    // differs from the frozen snapshot the managers approved against, SAP would post a variance nobody saw (e.g.
    // snapshot 19, counted 19, SAP says 3 -> +16). Such lines are never posted automatically.
    const snap = this.db.prepare('SELECT item_name, sap_qty FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?');
    const snapOf = (l: (typeof doc.lines)[number]) =>
      snap.get(roundId, l.warehouse, l.itemCode) as { item_name: string; sap_qty: number } | undefined;
    const isMismatch = (l: (typeof doc.lines)[number]) => Math.abs(l.inWhsQty - (snapOf(l)?.sap_qty ?? 0)) > 1e-6;
    const movedNow = doc.lines.filter(isMoved);
    const mismatch = doc.lines.filter((l) => !isMoved(l) && isMismatch(l));
    const rest = doc.lines.filter((l) => !isMoved(l) && !isMismatch(l));
    const manual = rest.filter((l) => l.managed && l.variance !== 0);
    // TEST_OIG 19.12: SAP refuses the whole posting when one line has a variance and no positive price to value it
    // ("234000027 Specify a price that is positive"). Valuing such stock is an accounting decision: left for Maly.
    // A line with NO variance and no evaluated price is refused too; it changes no stock value, so it is posted at the
    // last purchase price. Only when there is none either is it left out.
    const priceless = (l: (typeof doc.lines)[number]) => l.price !== undefined && !(l.price > 0);
    const noPrice = rest.filter(
      (l) => !(l.managed && l.variance !== 0) && priceless(l) && (l.variance !== 0 || !((l.fallbackPrice ?? 0) > 0)),
    );
    const post = rest.filter((l) => !(l.managed && l.variance !== 0) && !noPrice.includes(l));
    const withName = (l: (typeof doc.lines)[number]) => {
      const s = snapOf(l);
      return { ...l, itemName: s?.item_name ?? '', snapshotQty: s?.sap_qty ?? 0 };
    };
    return {
      enabled: this.postingEnabled,
      docNum: doc.docNum,
      open: doc.open,
      post: post.map(withName),
      manual: manual.map(withName),
      /** SAP's in-warehouse qty differs from the frozen snapshot: not posted automatically */
      mismatch: mismatch.map(withName),
      /** variance with no price in SAP to value it: not posted automatically */
      noPrice: noPrice.map(withName),
      /** lines of the document whose item moved in SAP after the snapshot: not posted automatically */
      moved: movedNow.map(withName),
      unitsUp: post.filter((l) => l.variance > 0).reduce((t, l) => t + l.variance, 0),
      unitsDown: post.filter((l) => l.variance < 0).reduce((t, l) => t - l.variance, 0),
    };
  }

  /**
   * Step 2 (authorised user only, after her final confirmation): posts the counting document in SAP
   * (Inventory Posting). THIS CHANGES STOCK in the counted warehouses. Serial/batch items with a variance, and items
   * that moved in SAP after the snapshot, are left in the open counting document to be handled by hand in SAP.
   */
  async postToSap(actor: User, roundId: number, opts: { confirmed?: boolean; confirmText?: string }) {
    this.assertPoster(actor);
    if (!this.postingEnabled) {
      throw new AppError('FORBIDDEN', 'עדכון מלאי ב-SAP עדיין לא הופעל בשרת (SAP_ALLOW_POSTING). מסמך הספירה נשאר פתוח ב-SAP.');
    }
    if (!opts.confirmed || opts.confirmText?.trim() !== 'עדכון מלאי') {
      throw new AppError('VALIDATION', 'לאישור סופי יש לסמן את האישור ולהקליד "עדכון מלאי"');
    }
    return this.exclusive(roundId, async () => {
      const round = this.get(roundId);
      if (!round.sapDocEntry) throw new AppError('VALIDATION', 'יש להעביר קודם את הספירה ל-SAP');
      if (round.sapPostedAt) throw new AppError('CONFLICT', `המלאי כבר עודכן ב-SAP (מסמך ${round.sapPostingNum})`);
      // second review 19.12: a posting whose answer was lost changed stock anyway. Ask SAP first and record it.
      const done = await this.adoptPosting(actor, round);
      if (done) return { ...done, lines: 0, manual: 0, moved: 0, adopted: true };
      const preview = await this.postingPreview(actor, roundId);
      if (!preview.open) throw new AppError('CONFLICT', `מסמך הספירה ${preview.docNum} כבר סגור ב-SAP`);
      if (preview.post.length === 0) {
        throw new AppError('VALIDATION', 'אין שורות שאפשר לעדכן אוטומטית. את הפריטים עם מס"ד, שזזו ב-SAP, שהכמות שלהם ב-SAP שונה מהצילום או שאין להם מחיר ב-SAP יש לעדכן ידנית.');
      }
      let doc;
      try {
        doc = await this.sap.createInventoryPosting({
          countingEntry: round.sapDocEntry,
          countDate: localDate(),
          remarks: `עדכון ספירה #${round.id} ${round.name}`,
          lines: preview.post.map((l) => ({
            lineNum: l.lineNum,
            itemCode: l.itemCode,
            warehouse: l.warehouse,
            countedQty: l.countedQty,
            ...(l.uomCode ? { uomCode: l.uomCode } : {}),
            // neutral price only for a no-variance line SAP has no evaluated price for (see noPrice above)
            ...(l.variance === 0 && l.price !== undefined && !(l.price > 0) ? { price: l.fallbackPrice } : {}),
          })),
        });
      } catch (e) {
        audit(this.db, actor.id, 'round.sap_post_failed', 'round', roundId, { error: String(e) });
        const after = await this.adoptPosting(actor, round).catch(() => null);
        if (after) return { ...after, lines: preview.post.length, manual: 0, moved: 0, adopted: true };
        throw new AppError(
          'SAP_ERROR',
          `עדכון המלאי ב-SAP נכשל או שהתשובה לא הגיעה. בניסיון הבא המערכת תבדוק קודם ב-SAP אם נוצר עדכון מלאי ממסמך הספירה ${round.sapDocNum}.`,
          String(e),
        );
      }
      const manual: ManualLine[] = [
        ...preview.manual.map(({ itemCode, warehouse, countedQty, inWhsQty, variance }) => ({
          itemCode,
          warehouse,
          countedQty,
          inWhsQty,
          variance,
          reason: 'serial' as const,
        })),
        ...preview.mismatch.map(({ itemCode, warehouse, countedQty, inWhsQty, variance, snapshotQty }) => ({
          itemCode,
          warehouse,
          countedQty,
          inWhsQty,
          variance,
          reason: 'mismatch' as const,
          snapshotQty,
        })),
        ...preview.noPrice.map(({ itemCode, warehouse, countedQty, inWhsQty, variance }) => ({
          itemCode,
          warehouse,
          countedQty,
          inWhsQty,
          variance,
          reason: 'noprice' as const,
        })),
      ];
      const movedAtPost: MovedLine[] = preview.moved
        .filter((l) => !round.sapMovedLines.some((m) => m.itemCode === l.itemCode && m.warehouse === l.warehouse))
        .map((l) => ({ itemCode: l.itemCode, warehouse: l.warehouse, itemName: l.itemName, countedQty: l.countedQty, sapQty: l.inWhsQty, stage: 'post' }));
      this.db
        .prepare(
          `UPDATE rounds SET sap_posting_entry=?, sap_posting_num=?, sap_posted_by=?, sap_manual_lines=?, sap_moved_lines=?,
             sap_posted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`,
        )
        .run(doc.docEntry, doc.docNum, actor.id, JSON.stringify(manual), JSON.stringify([...round.sapMovedLines, ...movedAtPost]), roundId);
      audit(this.db, actor.id, 'round.sap_posted', 'round', roundId, {
        ...doc,
        lines: preview.post.length,
        manual: manual.length,
        moved: movedAtPost.length,
      });
      return { ...doc, lines: preview.post.length, manual: manual.length, moved: movedAtPost.length };
    });
  }
}

/** The round's mark in SAP (Reference2, 11 characters at most): unique per round, so a lost send can be found. */
export function sapReference(roundId: number) {
  return `IC#${roundId}`;
}

/** Today in Israel (the count date in SAP); toISOString() gave yesterday between midnight and 02:00/03:00. */
export function localDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(d);
}

export const STATUS_HE: Record<RoundStatus, string> = {
  open: 'פתוח',
  paused: 'מושהה',
  review: 'בבקרה',
  closed: 'סגור',
};
