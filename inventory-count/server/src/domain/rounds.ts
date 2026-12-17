import type { Notifier } from '../notify/mailer.js';
import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import type { SapGateway } from '../sap/types.js';
import { AppError } from './errors.js';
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
}

export interface ManualLine {
  itemCode: string;
  warehouse: string;
  countedQty: number;
  inWhsQty: number;
  variance: number;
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
}

const ROUND_SELECT = `SELECT r.*, u.display_name AS created_by_name, us.display_name AS sap_sent_by_name,
         up.display_name AS sap_posted_by_name
       FROM rounds r JOIN users u ON u.id=r.created_by
       LEFT JOIN users us ON us.id=r.sap_sent_by LEFT JOIN users up ON up.id=r.sap_posted_by`;

export class RoundService {
  constructor(
    private db: Db,
    private sap: SapGateway,
    private allowedWarehouses: { code: string; name: string }[],
    private opts: { allowPosting?: boolean; notifier?: Notifier } = {},
  ) {}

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
    const busy = this.db
      .prepare(
        `SELECT rw.warehouse, r.name FROM round_warehouses rw JOIN rounds r ON r.id=rw.round_id
         WHERE r.status <> 'closed' AND rw.warehouse IN (${warehouses.map(() => '?').join(',')})`,
      )
      .get(...warehouses) as { warehouse: string; name: string } | undefined;
    if (busy) {
      throw new AppError('CONFLICT', `במחסן ${busy.warehouse} כבר יש סבב פעיל ("${busy.name}"). יש לסגור אותו קודם.`);
    }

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
                a.finished_at AS finishedAt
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
  assignmentFor(userId: number) {
    return this.db
      .prepare(
        `SELECT r.id AS roundId, r.name AS roundName, r.status, z.id AS zoneId, z.name AS zoneName, z.warehouse,
                a.finished_at AS finishedAt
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

  async setStatus(actor: User, roundId: number, next: RoundStatus, opts: { acknowledgeMovements?: boolean; note?: string } = {}) {
    const round = this.get(roundId);
    if (!TRANSITIONS[round.status].includes(next)) {
      throw new AppError('VALIDATION', `אי אפשר לעבור מסטטוס "${STATUS_HE[round.status]}" ל"${STATUS_HE[next]}"`);
    }
    if (round.status === 'closed' && round.sapSentAt) {
      throw new AppError('CONFLICT', 'הסבב כבר נשלח ל-SAP ולא ניתן לפתוח אותו מחדש');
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
    this.db
      .prepare(
        `UPDATE rounds SET status=?,
           closed_at = CASE WHEN ?='closed' THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END,
           closed_by = CASE WHEN ?='closed' THEN ? ELSE NULL END
         WHERE id=?`,
      )
      .run(next, next, next, actor.id, roundId);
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
    const blockers: { code: string; message: string }[] = [];
    if (round.status !== 'review') blockers.push({ code: 'STATUS', message: 'אפשר לסגור רק סבב שנמצא בבקרה' });
    if (openRecounts > 0) blockers.push({ code: 'OPEN_RECOUNTS', message: `${openRecounts} ספירות חוזרות עדיין פתוחות. יש לאשר להן כמות קודם.` });
    if (preview.negative > 0) blockers.push({ code: 'NEGATIVE', message: `${preview.negative} פריטים עם כמות שלילית. יש לאשר להם כמות קודם.` });
    if (preview.lines === 0) blockers.push({ code: 'EMPTY', message: 'אין פריטים שנספרו' });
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

  /**
   * Closes the round for review by Moti and Maly. Sends nothing to SAP.
   * If anything is not clean, nothing is closed.
   */
  async close(actor: User, roundId: number, opts: { acknowledgeMovements?: boolean; note?: string; confirmed?: boolean }) {
    if (!opts.confirmed) throw new AppError('VALIDATION', 'יש לאשר במפורש את סגירת הסבב');
    const check = await this.closeCheck(roundId);
    if (!check.ok) throw new AppError('CONFLICT', check.blockers.map((b) => b.message).join(' '), check);
    if (!check.freeze.clean && (!opts.acknowledgeMovements || !opts.note?.trim())) {
      throw new AppError(
        'FREEZE_VIOLATION',
        `נמצאו ${check.freeze.movements.length} תנועות מלאי ב-SAP מאז פתיחת הסבב. יש לבדוק אותן ולאשר עם הסבר.`,
        check.freeze,
      );
    }
    const round = await this.setStatus(actor, roundId, 'closed', opts);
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
  }

  private assertPoster(actor: User) {
    if (!actor.canPostSap) throw new AppError('FORBIDDEN', 'רק משתמש שהוגדר בשרת כמורשה SAP יכול להעביר ספירות ל-SAP');
  }

  /**
   * Step 1 (authorised user only): creates the Inventory Counting document in SAP. It stays open, like a draft:
   * it does not change stock. Only counted/approved items are sent.
   */
  async sendToSap(actor: User, roundId: number) {
    this.assertPoster(actor);
    const round = this.get(roundId);
    if (round.status !== 'closed') throw new AppError('VALIDATION', 'אפשר להעביר ל-SAP רק סבב סגור');
    if (round.sapSentAt) throw new AppError('CONFLICT', `הסבב כבר הועבר ל-SAP (מסמך ספירה ${round.sapDocNum})`);
    const lines = this.sapLines(roundId);
    if (lines.length === 0) throw new AppError('VALIDATION', 'אין פריטים לשליחה');
    if (lines.some((l) => l.countedQty < 0)) {
      throw new AppError('VALIDATION', 'יש פריטים עם כמות שלילית אחרי תיקונים. יש לאשר להם כמות סופית לפני השליחה.');
    }
    let doc;
    try {
      doc = await this.sap.createInventoryCounting({
        reference: `ספירה #${round.id} ${round.name}`.slice(0, 250),
        countDate: new Date().toISOString().slice(0, 10),
        lines: lines.map((l) => ({ itemCode: l.itemCode, warehouse: l.warehouse, countedQty: l.countedQty })),
      });
    } catch (e) {
      audit(this.db, actor.id, 'round.sap_send_failed', 'round', roundId, { error: String(e) });
      throw new AppError('SAP_ERROR', 'יצירת מסמך ספירת המלאי ב-SAP נכשלה. שום דבר לא השתנה ב-SAP.', String(e));
    }
    this.db
      .prepare(
        "UPDATE rounds SET sap_doc_entry=?, sap_doc_num=?, sap_sent_by=?, sap_sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
      )
      .run(doc.docEntry, doc.docNum, actor.id, roundId);
    audit(this.db, actor.id, 'round.sap_sent', 'round', roundId, { ...doc, lines: lines.length });
    return { ...doc, lines: lines.length };
  }

  /** READ-ONLY: what the final posting would do, as SAP sees the counting document now. */
  async postingPreview(actor: User, roundId: number) {
    this.assertPoster(actor);
    const round = this.get(roundId);
    if (!round.sapDocEntry) throw new AppError('VALIDATION', 'הסבב עדיין לא הועבר ל-SAP');
    let doc;
    try {
      doc = await this.sap.getInventoryCounting(round.sapDocEntry);
    } catch (e) {
      throw new AppError('SAP_ERROR', 'קריאת מסמך הספירה מ-SAP נכשלה', String(e));
    }
    const post = doc.lines.filter((l) => !(l.managed && l.variance !== 0));
    const manual = doc.lines.filter((l) => l.managed && l.variance !== 0);
    const name = this.db.prepare('SELECT item_name FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?');
    const withName = (l: (typeof doc.lines)[number]) => ({
      ...l,
      itemName: (name.get(roundId, l.warehouse, l.itemCode) as { item_name: string } | undefined)?.item_name ?? '',
    });
    return {
      enabled: this.postingEnabled,
      docNum: doc.docNum,
      open: doc.open,
      post: post.map(withName),
      manual: manual.map(withName),
      unitsUp: post.filter((l) => l.variance > 0).reduce((t, l) => t + l.variance, 0),
      unitsDown: post.filter((l) => l.variance < 0).reduce((t, l) => t - l.variance, 0),
    };
  }

  /**
   * Step 2 (authorised user only, after her final confirmation): posts the counting document in SAP
   * (Inventory Posting). THIS CHANGES STOCK in the counted warehouses. Serial/batch items with a variance are
   * left in the open counting document to be posted by hand in SAP, where the serials are chosen.
   */
  async postToSap(actor: User, roundId: number, opts: { confirmed?: boolean; confirmText?: string }) {
    this.assertPoster(actor);
    if (!this.postingEnabled) {
      throw new AppError('FORBIDDEN', 'עדכון מלאי ב-SAP עדיין לא הופעל בשרת (SAP_ALLOW_POSTING). מסמך הספירה נשאר פתוח ב-SAP.');
    }
    const round = this.get(roundId);
    if (!round.sapDocEntry) throw new AppError('VALIDATION', 'יש להעביר קודם את הספירה ל-SAP');
    if (round.sapPostedAt) throw new AppError('CONFLICT', `המלאי כבר עודכן ב-SAP (מסמך ${round.sapPostingNum})`);
    if (!opts.confirmed || opts.confirmText?.trim() !== 'עדכון מלאי') {
      throw new AppError('VALIDATION', 'לאישור סופי יש לסמן את האישור ולהקליד "עדכון מלאי"');
    }
    const preview = await this.postingPreview(actor, roundId);
    if (!preview.open) throw new AppError('CONFLICT', `מסמך הספירה ${preview.docNum} כבר סגור ב-SAP`);
    if (preview.post.length === 0) {
      throw new AppError('VALIDATION', 'אין שורות שאפשר לעדכן אוטומטית. את הפריטים עם מס"ד יש לעדכן ידנית ב-SAP.');
    }
    let doc;
    try {
      doc = await this.sap.createInventoryPosting({
        countingEntry: round.sapDocEntry,
        countDate: new Date().toISOString().slice(0, 10),
        remarks: `עדכון ספירה #${round.id} ${round.name}`,
        lines: preview.post.map((l) => ({ lineNum: l.lineNum, itemCode: l.itemCode, warehouse: l.warehouse, countedQty: l.countedQty })),
      });
    } catch (e) {
      audit(this.db, actor.id, 'round.sap_post_failed', 'round', roundId, { error: String(e) });
      throw new AppError('SAP_ERROR', 'עדכון המלאי ב-SAP נכשל. המלאי לא השתנה, ומסמך הספירה נשאר פתוח.', String(e));
    }
    const manual: ManualLine[] = preview.manual.map(({ itemCode, warehouse, countedQty, inWhsQty, variance }) => ({
      itemCode,
      warehouse,
      countedQty,
      inWhsQty,
      variance,
    }));
    this.db
      .prepare(
        `UPDATE rounds SET sap_posting_entry=?, sap_posting_num=?, sap_posted_by=?, sap_manual_lines=?,
           sap_posted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`,
      )
      .run(doc.docEntry, doc.docNum, actor.id, JSON.stringify(manual), roundId);
    audit(this.db, actor.id, 'round.sap_posted', 'round', roundId, { ...doc, lines: preview.post.length, manual: manual.length });
    return { ...doc, lines: preview.post.length, manual: manual.length };
  }
}

export const STATUS_HE: Record<RoundStatus, string> = {
  open: 'פתוח',
  paused: 'מושהה',
  review: 'בבקרה',
  closed: 'סגור',
};
