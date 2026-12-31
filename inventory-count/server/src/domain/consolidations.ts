import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import type { SapGateway } from '../sap/types.js';
import { AppError } from './errors.js';
import { explainSendFailure } from './send-error.js';
import { addSheet, newWorkbook } from './reports.js';
import { localDate, type MovedLine, type RoundService } from './rounds.js';
import type { User } from './users.js';

/**
 * Consolidation (Izik + Maly 27.12, like EasySale's "temporary counts" -> one counting document): several closed
 * rounds become ONE Inventory Counting document in SAP. SAP allows an item in only one open counting document per
 * warehouse, so rounds that counted the same warehouse must go together.
 *
 * An item counted in more than one round is summed by default (each round counted another area). A manager must
 * approve every such item before the send, or pick the one round whose count is the right one (a recount of the
 * same place). Items nobody counted are not sent, as with a single round: their stock in SAP is not touched.
 */

export interface Contribution {
  roundId: number;
  roundName: string;
  qty: number;
}

export interface ConsolidatedLine {
  warehouse: string;
  itemCode: string;
  itemName: string;
  contributions: Contribution[];
  /** 'sum' or the id of the round whose count is taken; null = counted in several rounds and not approved yet */
  choice: string | null;
  qty: number;
}

/** One row of the full consolidated list. qty null = has stock in SAP and was counted in none of the rounds. */
export interface ConsolidatedItem {
  warehouse: string;
  itemCode: string;
  itemName: string;
  contributions: Contribution[];
  qty: number | null;
  /** SAP stock when the newest round of that warehouse was opened */
  sapQty: number;
  diff: number | null;
}

/** An item reported in a round as not in the list ("פריט חריג"). It has no line in the document sent to SAP. */
export interface ConsolidatedException {
  id: string;
  roundId: number;
  warehouse: string;
  code: string | null;
  barcode: string | null;
  serial: string | null;
  description: string;
  qty: number;
  notes: string | null;
  sapItemCode: string | null;
  reviewStatus: 'pending' | 'resolved';
  reviewNote: string | null;
  userName: string;
}

export interface Consolidation {
  id: number;
  name: string;
  createdAt: string;
  createdBy: string;
  rounds: { id: number; name: string; warehouses: string[]; closedAt: string | null }[];
  sapDocEntry: number | null;
  sapDocNum: number | null;
  sapSentAt: string | null;
  sapSentBy: string | null;
  sapSendAttemptedAt: string | null;
  /** an approver allowed the send to SAP; gone when a decision in the consolidation changes */
  sapApprovedAt: string | null;
  sapApprovedBy: string | null;
  sapMovedLines: MovedLine[];
}

interface Row {
  id: number;
  name: string;
  created_at: string;
  created_by_name: string;
  sap_doc_entry: number | null;
  sap_doc_num: number | null;
  sap_sent_at: string | null;
  sap_sent_by_name: string | null;
  sap_send_attempted_at: string | null;
  sap_approved_at: string | null;
  sap_approved_by_name: string | null;
  sap_moved_lines: string | null;
}

const SELECT = `SELECT c.*, u.display_name AS created_by_name, us.display_name AS sap_sent_by_name,
    ua.display_name AS sap_approved_by_name
  FROM consolidations c JOIN users u ON u.id=c.created_by LEFT JOIN users us ON us.id=c.sap_sent_by
    LEFT JOIN users ua ON ua.id=c.sap_approved_by`;

/** The consolidation's mark in SAP (Reference2, 11 characters at most); rounds use IC#<id>. */
export function consolidationReference(id: number) {
  return `IC#C${id}`;
}

export class ConsolidationService {
  private busy = new Set<number>();

  constructor(
    private db: Db,
    private sap: SapGateway,
    private rounds: RoundService,
  ) {}

  /** Closed rounds that were not sent to SAP (and no send of them is pending) and are in no consolidation. */
  candidates() {
    return this.rounds
      .list()
      .filter((r) => r.status === 'closed' && !r.sapSentAt && !r.sapSendAttemptedAt && !r.consolidationId)
      .map((r) => ({ id: r.id, name: r.name, warehouses: r.warehouses, closedAt: r.closedAt, lines: this.rounds.sapLines(r.id).length }));
  }

  list(): Consolidation[] {
    const rows = this.db.prepare(`${SELECT} ORDER BY c.id DESC`).all() as Row[];
    return rows.map((r) => this.toConsolidation(r));
  }

  get(id: number): Consolidation {
    const r = this.db.prepare(`${SELECT} WHERE c.id=?`).get(id) as Row | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'הריכוז לא נמצא');
    return this.toConsolidation(r);
  }

  private roundIds(id: number) {
    return (
      this.db.prepare('SELECT round_id FROM consolidation_rounds WHERE consolidation_id=? ORDER BY round_id').all(id) as { round_id: number }[]
    ).map((x) => x.round_id);
  }

  private toConsolidation(r: Row): Consolidation {
    return {
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      createdBy: r.created_by_name,
      rounds: this.roundIds(r.id).map((rid) => {
        const x = this.rounds.get(rid);
        return { id: x.id, name: x.name, warehouses: x.warehouses, closedAt: x.closedAt };
      }),
      sapDocEntry: r.sap_doc_entry,
      sapDocNum: r.sap_doc_num,
      sapSentAt: r.sap_sent_at,
      sapSentBy: r.sap_sent_by_name,
      sapSendAttemptedAt: r.sap_send_attempted_at,
      sapApprovedAt: r.sap_approved_at,
      sapApprovedBy: r.sap_approved_by_name,
      sapMovedLines: r.sap_moved_lines ? (JSON.parse(r.sap_moved_lines) as MovedLine[]) : [],
    };
  }

  create(actor: User, input: { name: string; roundIds: number[] }) {
    const name = input.name.trim();
    if (!name) throw new AppError('VALIDATION', 'חסר שם לריכוז');
    const ids = [...new Set(input.roundIds)];
    if (ids.length < 2) throw new AppError('VALIDATION', 'יש לבחור לפחות שני סבבים לריכוז');
    const id = this.db.transaction(() => {
      // checked inside the transaction: a round sent or consolidated meanwhile is refused
      for (const rid of ids) {
        const r = this.rounds.get(rid);
        if (r.status !== 'closed') throw new AppError('VALIDATION', `סבב #${r.id} "${r.name}" עדיין לא סגור. מרכזים רק סבבים סגורים.`);
        if (r.sapSentAt || r.sapSendAttemptedAt) throw new AppError('CONFLICT', `סבב #${r.id} "${r.name}" כבר נשלח ל-SAP`);
        if (r.consolidationId) throw new AppError('CONFLICT', `סבב #${r.id} "${r.name}" כבר שייך לריכוז #${r.consolidationId}`);
        if (this.rounds.isBusy(rid)) throw new AppError('CONFLICT', `על סבב #${r.id} מתבצעת כרגע פעולה אחרת. נסו שוב בעוד רגע.`);
      }
      const cid = Number(this.db.prepare('INSERT INTO consolidations (name, created_by) VALUES (?,?)').run(name, actor.id).lastInsertRowid);
      const ins = this.db.prepare('INSERT INTO consolidation_rounds (consolidation_id, round_id) VALUES (?,?)');
      ids.forEach((rid) => ins.run(cid, rid));
      // from here on the approval is of the consolidation, not of each round
      const clear = this.db.prepare('UPDATE rounds SET sap_approved_at=NULL, sap_approved_by=NULL WHERE id=?');
      ids.forEach((rid) => clear.run(rid));
      return cid;
    })();
    audit(this.db, actor.id, 'consolidation.create', 'consolidation', id, { name, roundIds: ids });
    return this.get(id);
  }

  /** Cancels a consolidation that was not sent: its rounds go back to being closed rounds of their own. */
  remove(actor: User, id: number) {
    if (this.busy.has(id)) throw new AppError('CONFLICT', 'השליחה של הריכוז ל-SAP עדיין בביצוע');
    const c = this.get(id);
    if (c.sapSentAt) throw new AppError('CONFLICT', `הריכוז כבר נשלח ל-SAP (מסמך ספירה ${c.sapDocNum}) ולא ניתן לבטל אותו`);
    if (c.sapSendAttemptedAt) {
      throw new AppError('CONFLICT', 'שליחה קודמת של הריכוז ל-SAP לא הסתיימה בבירור. יש לנסות לשלוח שוב: המערכת תבדוק קודם ב-SAP.');
    }
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM consolidation_choices WHERE consolidation_id=?').run(id);
      this.db.prepare('DELETE FROM consolidation_rounds WHERE consolidation_id=?').run(id);
      this.db.prepare('DELETE FROM consolidations WHERE id=? AND sap_sent_at IS NULL AND sap_send_attempted_at IS NULL').run(id);
    })();
    audit(this.db, actor.id, 'consolidation.remove', 'consolidation', id, { roundIds: c.rounds.map((r) => r.id) });
    return { removed: true };
  }

  /**
   * Maly 30.12: a consolidation sent too early. Its document was closed by hand in SAP (checked, read-only); the
   * consolidation is dissolved and its rounds are closed rounds again, with all their counts. Writes nothing to SAP.
   */
  async release(actor: User, id: number) {
    if (this.busy.has(id)) throw new AppError('CONFLICT', 'השליחה של הריכוז ל-SAP עדיין בביצוע');
    this.busy.add(id);
    try {
      const c = this.get(id);
      const { sapDocEntry: entry, sapDocNum: num } = c;
      if (!c.sapSentAt || !entry) throw new AppError('CONFLICT', 'הריכוז לא נשלח ל-SAP');
      const roundIds = c.rounds.map((r) => r.id);
      return await this.rounds.lockRounds(roundIds, async () => {
        await this.rounds.assertDocumentGivenUp(entry, num);
        this.db.transaction(() => {
          this.rounds.forgetDocument(actor, consolidationReference(id), entry, num, roundIds);
          for (const t of ['consolidation_choices', 'consolidation_rounds']) this.db.prepare(`DELETE FROM ${t} WHERE consolidation_id=?`).run(id);
          this.db.prepare('DELETE FROM consolidations WHERE id=?').run(id);
        })();
        audit(this.db, actor.id, 'consolidation.sap_released', 'consolidation', id, { docEntry: entry, docNum: num, name: c.name, roundIds });
        return { released: true };
      });
    } finally {
      this.busy.delete(id);
    }
  }

  /** Every counted item of the rounds, one line per warehouse + item, with what each round counted. */
  lines(id: number): ConsolidatedLine[] {
    const ids = this.roundIds(id);
    const names = new Map(ids.map((rid) => [rid, this.rounds.get(rid).name]));
    const choices = new Map(
      (
        this.db.prepare('SELECT warehouse, item_code, source FROM consolidation_choices WHERE consolidation_id=?').all(id) as {
          warehouse: string;
          item_code: string;
          source: string;
        }[]
      ).map((c) => [`${c.warehouse}|${c.item_code}`, c.source]),
    );
    const byKey = new Map<string, ConsolidatedLine>();
    for (const rid of ids) {
      for (const l of this.rounds.sapLines(rid)) {
        const key = `${l.warehouse}|${l.itemCode}`;
        let line = byKey.get(key);
        if (!line) {
          line = { warehouse: l.warehouse, itemCode: l.itemCode, itemName: l.itemName, contributions: [], choice: null, qty: 0 };
          byKey.set(key, line);
        }
        line.contributions.push({ roundId: rid, roundName: names.get(rid) ?? '', qty: l.countedQty });
      }
    }
    const out = [...byKey.values()].sort((a, b) => a.warehouse.localeCompare(b.warehouse) || a.itemCode.localeCompare(b.itemCode));
    for (const line of out) {
      const sum = line.contributions.reduce((t, c) => t + c.qty, 0);
      if (line.contributions.length === 1) {
        line.choice = 'single';
        line.qty = sum;
        continue;
      }
      const choice = choices.get(`${line.warehouse}|${line.itemCode}`) ?? null;
      const picked = choice && choice !== 'sum' ? line.contributions.find((c) => String(c.roundId) === choice) : undefined;
      line.choice = choice;
      line.qty = picked ? picked.qty : sum;
    }
    return out;
  }

  view(id: number) {
    const consolidation = this.get(id);
    const lines = this.lines(id);
    const overlaps = lines.filter((l) => l.contributions.length > 1);
    return {
      consolidation,
      totalLines: lines.length,
      overlaps,
      pendingOverlaps: overlaps.filter((l) => l.choice === null).length,
      negative: lines.filter((l) => l.qty < 0).length,
    };
  }

  /**
   * Shay 29.12: the whole consolidated list - every counted item with what each round counted, against SAP's stock when
   * the newest round of the warehouse was opened, and the items with stock that none of the rounds counted. Read-only.
   */
  items(id: number): { rounds: { id: number; name: string }[]; items: ConsolidatedItem[]; exceptions: ConsolidatedException[] } {
    const c = this.get(id);
    const newest = new Map<string, number>();
    for (const r of c.rounds) for (const w of r.warehouses) newest.set(w, Math.max(newest.get(w) ?? 0, r.id));
    const sap = new Map<string, { name: string; qty: number }>();
    const snap = this.db.prepare('SELECT item_code, item_name, sap_qty FROM snapshot_items WHERE round_id=? AND warehouse=?');
    for (const [w, rid] of newest) {
      for (const s of snap.all(rid, w) as { item_code: string; item_name: string; sap_qty: number }[]) {
        sap.set(`${w}|${s.item_code}`, { name: s.item_name, qty: s.sap_qty });
      }
    }
    const items: ConsolidatedItem[] = this.lines(id).map((l) => {
      const key = `${l.warehouse}|${l.itemCode}`;
      const sapQty = sap.get(key)?.qty ?? 0;
      sap.delete(key);
      const { warehouse, itemCode, itemName, contributions, qty } = l;
      return { warehouse, itemCode, itemName, contributions, qty, sapQty, diff: qty - sapQty };
    });
    for (const [key, s] of sap) {
      if (!s.qty) continue;
      const at = key.indexOf('|');
      items.push({
        warehouse: key.slice(0, at),
        itemCode: key.slice(at + 1),
        itemName: s.name,
        contributions: [],
        qty: null,
        sapQty: s.qty,
        diff: null,
      });
    }
    items.sort((a, b) => a.warehouse.localeCompare(b.warehouse) || a.itemCode.localeCompare(b.itemCode));
    return { rounds: c.rounds.map((r) => ({ id: r.id, name: r.name })), items, exceptions: this.exceptions(id) };
  }

  /** Shay 30.12: the exception items of all the rounds (cancelled reports excluded), so none is forgotten. Read-only. */
  private exceptions(id: number) {
    return this.db
      .prepare(
        `SELECT e.id, e.round_id AS roundId, e.warehouse, e.code, e.barcode, e.serial, e.description, e.qty, e.notes,
                e.sap_item_code AS sapItemCode, e.review_status AS reviewStatus, e.review_note AS reviewNote, u.display_name AS userName
         FROM exception_items e JOIN consolidation_rounds cr ON cr.round_id=e.round_id JOIN users u ON u.id=e.user_id
         WHERE cr.consolidation_id=? AND e.cancelled_at IS NULL ORDER BY e.warehouse, e.round_id, e.created_at`,
      )
      .all(id) as ConsolidatedException[];
  }

  async excel(id: number): Promise<{ buffer: Buffer; filename: string }> {
    const { rounds, items, exceptions } = this.items(id);
    const wb = newWorkbook();
    addSheet(wb, {
      name: 'ריכוז ספירות',
      columns: [
        { header: 'מחסן', key: 'warehouse', width: 8 },
        { header: 'מק"ט', key: 'itemCode', width: 16 },
        { header: 'תיאור', key: 'itemName', width: 40 },
        ...rounds.map((r) => ({ header: `סבב ${r.id}`, key: `r${r.id}`, width: 11, numeric: true })),
        { header: 'סה"כ נספר', key: 'qty', width: 11, numeric: true },
        { header: 'יתרת SAP', key: 'sapQty', width: 11, numeric: true },
        { header: 'הפרש', key: 'diff', width: 9, numeric: true },
        { header: 'מצב', key: 'state', width: 12 },
      ],
      rows: items.map((i) => ({
        warehouse: i.warehouse,
        itemCode: i.itemCode,
        itemName: i.itemName,
        ...Object.fromEntries(i.contributions.map((x) => [`r${x.roundId}`, x.qty])),
        qty: i.qty,
        sapQty: i.sapQty,
        diff: i.diff,
        state: i.qty === null ? 'לא נספר' : i.diff === 0 ? 'תואם' : 'הפרש',
      })),
    });
    addSheet(wb, {
      name: 'פריטים חריגים',
      columns: [
        { header: 'מחסן', key: 'warehouse', width: 8 },
        { header: 'סבב', key: 'roundId', width: 8, numeric: true },
        { header: 'תיאור', key: 'description', width: 40 },
        { header: 'כמות', key: 'qty', width: 9, numeric: true },
        { header: 'מס"ד', key: 'serial', width: 16 },
        { header: 'קוד', key: 'code', width: 16 },
        { header: 'ברקוד', key: 'barcode', width: 18 },
        { header: 'מק"ט ב-SAP', key: 'sapItemCode', width: 14 },
        { header: 'סופר', key: 'userName', width: 14 },
        { header: 'הערות', key: 'notes', width: 30 },
        { header: 'מצב', key: 'state', width: 12 },
        { header: 'ממצא הבדיקה', key: 'reviewNote', width: 30 },
      ],
      rows: exceptions.map((e) => ({ ...e, state: e.reviewStatus === 'resolved' ? 'נבדק' : 'ממתין' })),
    });
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), filename: `consolidation-${id}-${new Date().toISOString().slice(0, 10)}.xlsx` };
  }

  private assertEditable(id: number) {
    if (this.busy.has(id)) throw new AppError('CONFLICT', 'השליחה של הריכוז ל-SAP עדיין בביצוע');
    const c = this.get(id);
    if (c.sapSentAt || c.sapSendAttemptedAt) throw new AppError('CONFLICT', 'הריכוז כבר נשלח ל-SAP. אי אפשר לשנות אותו.');
    return c;
  }

  /** What was approved has changed: the approver looks again. */
  private clearApproval(id: number) {
    this.db.prepare('UPDATE consolidations SET sap_approved_at=NULL, sap_approved_by=NULL WHERE id=?').run(id);
  }

  /** Approver only (Izik 31.12): allows the poster to send this consolidation, or takes it back. Writes nothing to SAP. */
  approveSend(actor: User, id: number, approved: boolean) {
    this.rounds.assertApprover(actor);
    if (this.busy.has(id)) throw new AppError('CONFLICT', 'השליחה של הריכוז ל-SAP עדיין בביצוע');
    const c = this.get(id);
    if (c.sapSentAt) throw new AppError('CONFLICT', `הריכוז כבר הועבר ל-SAP (מסמך ספירה ${c.sapDocNum})`);
    const v = this.view(id);
    if (approved) {
      if (v.totalLines === 0) throw new AppError('VALIDATION', 'אין פריטים לשליחה');
      if (v.pendingOverlaps > 0) throw new AppError('VALIDATION', `${v.pendingOverlaps} פריטים נספרו ביותר מסבב אחד ועדיין לא אושרו.`);
      if (v.negative > 0) throw new AppError('VALIDATION', 'יש פריטים עם כמות שלילית. יש לתקן אותם בסבב לפני האישור.');
      this.db
        .prepare("UPDATE consolidations SET sap_approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), sap_approved_by=? WHERE id=?")
        .run(actor.id, id);
    } else this.clearApproval(id);
    audit(this.db, actor.id, approved ? 'consolidation.sap_approved' : 'consolidation.sap_approval_removed', 'consolidation', id, { lines: v.totalLines });
    return this.view(id);
  }

  /** Manager's decision for an item counted in several rounds: 'sum', or the id of the round whose count is right. */
  choose(actor: User, id: number, input: { warehouse: string; itemCode: string; source: string }) {
    this.assertEditable(id);
    const line = this.lines(id).find((l) => l.warehouse === input.warehouse && l.itemCode === input.itemCode);
    if (!line || line.contributions.length < 2) throw new AppError('VALIDATION', 'הפריט לא נספר ביותר מסבב אחד בריכוז הזה');
    if (input.source !== 'sum' && !line.contributions.some((c) => String(c.roundId) === input.source)) {
      throw new AppError('VALIDATION', 'הסבב שנבחר לא ספר את הפריט הזה');
    }
    this.db
      .prepare(
        `INSERT INTO consolidation_choices (consolidation_id, warehouse, item_code, source, approved_by) VALUES (?,?,?,?,?)
         ON CONFLICT(consolidation_id, warehouse, item_code) DO UPDATE SET source=excluded.source,
           approved_by=excluded.approved_by, approved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      )
      .run(id, input.warehouse, input.itemCode, input.source, actor.id);
    this.clearApproval(id);
    audit(this.db, actor.id, 'consolidation.choose', 'consolidation', id, input);
    return this.view(id);
  }

  /** Approves as "sum" every item counted in several rounds that has no decision yet. */
  approveAllSum(actor: User, id: number) {
    this.assertEditable(id);
    const pending = this.lines(id).filter((l) => l.contributions.length > 1 && l.choice === null);
    const ins = this.db.prepare(
      'INSERT OR IGNORE INTO consolidation_choices (consolidation_id, warehouse, item_code, source, approved_by) VALUES (?,?,?,?,?)',
    );
    this.db.transaction(() => pending.forEach((l) => ins.run(id, l.warehouse, l.itemCode, 'sum', actor.id)))();
    if (pending.length) this.clearApproval(id);
    audit(this.db, actor.id, 'consolidation.approve_all_sum', 'consolidation', id, { items: pending.length });
    return this.view(id);
  }

  /** READ-ONLY on SAP: items moved after the snapshot of the round(s) whose count is used for them. */
  private async movedKeysPerRound(roundIds: number[]) {
    const out = new Map<number, Set<string>>();
    for (const rid of roundIds) {
      const r = this.rounds.get(rid);
      let moved;
      try {
        moved = await this.sap.getMovedItemsSince(r.warehouses, r.snapshotTransNum);
      } catch (e) {
        throw new AppError('SAP_ERROR', 'בדיקת תנועות המלאי ב-SAP נכשלה. לא נשלח דבר.', String(e));
      }
      out.set(rid, new Set(moved.map((m) => `${m.warehouse}|${m.itemCode}`)));
    }
    return out;
  }

  /** READ-ONLY on SAP: a counting document of this consolidation whose answer was lost is recorded, never repeated. */
  private async adoptSent(actor: User, c: Consolidation) {
    if (!c.sapSendAttemptedAt) return null;
    let doc;
    try {
      doc = await this.sap.findCountingByReference(consolidationReference(c.id), c.createdAt.slice(0, 10));
    } catch (e) {
      throw new AppError('SAP_ERROR', 'לא ניתן לבדוק ב-SAP אם מסמך הספירה של הריכוז כבר נוצר. לא נשלח דבר.', String(e));
    }
    if (!doc || this.rounds.wasReleased(consolidationReference(c.id), doc.docEntry)) {
      this.db.prepare('UPDATE consolidations SET sap_send_attempted_at=NULL WHERE id=?').run(c.id);
      return null;
    }
    this.markSent(actor, c.id, doc, null);
    audit(this.db, actor.id, 'consolidation.sap_sent_adopted', 'consolidation', c.id, doc);
    return { docEntry: doc.docEntry, docNum: doc.docNum };
  }

  private markSent(actor: User, id: number, doc: { docEntry: number; docNum: number }, moved: MovedLine[] | null) {
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE consolidations SET sap_doc_entry=?, sap_doc_num=?, sap_sent_by=?, sap_send_attempted_at=NULL,
             sap_moved_lines=COALESCE(?, sap_moved_lines), sap_sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id=? AND sap_sent_at IS NULL`,
        )
        .run(doc.docEntry, doc.docNum, actor.id, moved ? JSON.stringify(moved) : null, id);
      // each round shows the document and can no longer be reopened or sent on its own
      this.db
        .prepare(
          `UPDATE rounds SET sap_doc_entry=?, sap_doc_num=?, sap_sent_by=?, sap_sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id IN (SELECT round_id FROM consolidation_rounds WHERE consolidation_id=?) AND sap_sent_at IS NULL`,
        )
        .run(doc.docEntry, doc.docNum, actor.id, id);
    })();
  }

  /**
   * Authorised SAP user only: creates ONE Inventory Counting document in SAP for all the rounds. It stays open in
   * SAP, like a draft, and changes no stock. Maly posts it in SAP.
   */
  async sendToSap(actor: User, id: number) {
    if (!actor.canPostSap) throw new AppError('FORBIDDEN', 'רק משתמש שהוגדר בשרת כמורשה SAP יכול להעביר ספירות ל-SAP');
    if (this.busy.has(id)) throw new AppError('CONFLICT', 'השליחה של הריכוז ל-SAP כבר בביצוע');
    this.busy.add(id);
    try {
      const first = this.get(id);
      const roundIds = first.rounds.map((r) => r.id);
      return await this.rounds.lockRounds(roundIds, async () => {
        const c = this.get(id);
        if (c.sapSentAt) throw new AppError('CONFLICT', `הריכוז כבר הועבר ל-SAP (מסמך ספירה ${c.sapDocNum})`);
        for (const rid of roundIds) {
          const r = this.rounds.get(rid);
          if (r.sapSentAt || r.sapSendAttemptedAt) throw new AppError('CONFLICT', `סבב #${r.id} כבר נשלח ל-SAP בנפרד. יש לבטל את הריכוז.`);
        }
        if (!c.sapSendAttemptedAt) this.rounds.assertSendApproved(c.sapApprovedAt);
        const all = this.lines(id);
        if (all.length === 0) throw new AppError('VALIDATION', 'אין פריטים לשליחה');
        const pending = all.filter((l) => l.choice === null).length;
        if (pending > 0) {
          throw new AppError('VALIDATION', `${pending} פריטים נספרו ביותר מסבב אחד ועדיין לא אושרו. יש לאשר אותם (סכום או סבב אחד) לפני השליחה.`);
        }
        if (all.some((l) => l.qty < 0)) throw new AppError('VALIDATION', 'יש פריטים עם כמות שלילית. יש לתקן אותם בסבב לפני השליחה.');

        // the rounds whose count is used for each line: all of them for a sum, one for a pick
        const sources = (l: ConsolidatedLine) =>
          l.choice && l.choice !== 'sum' && l.choice !== 'single' ? l.contributions.filter((x) => String(x.roundId) === l.choice) : l.contributions;
        const movedBy = await this.movedKeysPerRound(roundIds);
        const isMoved = (l: ConsolidatedLine) => sources(l).some((x) => movedBy.get(x.roundId)?.has(`${l.warehouse}|${l.itemCode}`));
        const lines = all.filter((l) => !isMoved(l));
        const snapQty = this.db.prepare('SELECT sap_qty FROM snapshot_items WHERE round_id=? AND warehouse=? AND item_code=?');
        const movedLines: MovedLine[] = all.filter(isMoved).map((l) => ({
          itemCode: l.itemCode,
          warehouse: l.warehouse,
          itemName: l.itemName,
          countedQty: l.qty,
          sapQty: (snapQty.get(sources(l)[0]!.roundId, l.warehouse, l.itemCode) as { sap_qty: number } | undefined)?.sap_qty ?? 0,
          stage: 'send',
        }));
        if (lines.length === 0) {
          throw new AppError('VALIDATION', 'כל הפריטים שנספרו זזו ב-SAP אחרי הספירה. אין מה לשלוח אוטומטית - יש לטפל בהם ידנית.');
        }

        const existing = await this.adoptSent(actor, c);
        if (existing) return { ...existing, lines: lines.length, moved: movedLines.length, adopted: true };
        this.rounds.assertSendApproved(c.sapApprovedAt);
        this.db.prepare("UPDATE consolidations SET sap_send_attempted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(id);

        let doc;
        try {
          doc = await this.sap.createInventoryCounting({
            reference: `ריכוז ספירות #${c.id} ${c.name}`.slice(0, 250),
            ref2: consolidationReference(c.id),
            countDate: localDate(),
            lines: lines.map((l) => {
              const seen = new Set<string>();
              const found = sources(l)
                .flatMap((x) => this.rounds.countedSerials(x.roundId, l.warehouse, l.itemCode))
                .filter((s) => (seen.has(s.serial) ? false : (seen.add(s.serial), true)));
              // more serials than the quantity would be refused by SAP and stop the whole document
              const serials = found.length <= l.qty ? found : [];
              return { itemCode: l.itemCode, warehouse: l.warehouse, countedQty: l.qty, ...(serials.length ? { serials } : {}) };
            }),
          });
        } catch (e) {
          audit(this.db, actor.id, 'consolidation.sap_send_failed', 'consolidation', id, { error: String(e) });
          const why = await explainSendFailure(this.sap, e);
          if (why.notCreated) this.db.prepare('UPDATE consolidations SET sap_send_attempted_at=NULL WHERE id=?').run(id);
          throw new AppError('SAP_ERROR', why.message, String(e));
        }
        this.markSent(actor, id, doc, movedLines);
        audit(this.db, actor.id, 'consolidation.sap_sent', 'consolidation', id, { ...doc, lines: lines.length, moved: movedLines.length, roundIds });
        return { ...doc, lines: lines.length, moved: movedLines.length };
      });
    } finally {
      this.busy.delete(id);
    }
  }
}
