import ExcelJS from 'exceljs';
import type { Db } from '../db/database.js';
import { AppError } from './errors.js';
import type { ItemFilter, ItemRow, ReviewService } from './review.js';
import type { RoundService } from './rounds.js';

export const REPORTS = {
  general: 'דוח ספירה כללי',
  differences: 'דוח הפרשים',
  not_counted: 'פריטים שלא נספרו',
  zero_found: 'יתרת אפס שנמצאה',
  exceptions: 'פריטים חריגים',
  notes: 'הערות סופרים',
  by_user: 'לפי סופר',
  by_zone: 'לפי אזור',
  multi_zone: 'מק"טים ביותר מאזור',
  recounts: 'ספירות חוזרות',
  actions: 'יומן פעולות מלא',
  serials: 'מספרים סידוריים: חסרים ועודפים',
} as const;
export type ReportType = keyof typeof REPORTS;

export interface ReportColumn {
  header: string;
  key: string;
  width: number;
  numeric?: boolean;
}
export interface ReportSection {
  name: string;
  columns: ReportColumn[];
  rows: Record<string, string | number | null>[];
}
/** Format-neutral report: rendered to Excel on the server and to a printable page (PDF) in the browser. */
export interface ReportTable {
  type: ReportType;
  title: string;
  round: { id: number; name: string; warehouses: string[]; snapshotAt: string; status: string };
  generatedAt: string;
  sections: ReportSection[];
}

const STATE_HE: Record<ItemRow['state'], string> = {
  not_counted: 'טרם נספר',
  counted: 'נספר',
  recount: 'נדרשת ספירה חוזרת',
  approved: 'אושר',
};
const CMP_HE = { higher: 'גבוה מ-SAP', lower: 'נמוך מ-SAP', match: 'תואם' } as const;
const TYPE_HE = { count: 'ספירה', recount: 'ספירה חוזרת', correction: 'תיקון' } as const;

const n = (header: string, key: string, width: number): ReportColumn => ({ header, key, width, numeric: true });
const t = (header: string, key: string, width: number): ReportColumn => ({ header, key, width });

const itemCols: ReportColumn[] = [
  t('מחסן', 'warehouse', 8),
  t('מק"ט', 'itemCode', 16),
  t('תיאור', 'itemName', 36),
  n('יתרת SAP', 'sapQty', 11),
  n('נספר', 'counted', 9),
  n('ספירה חוזרת', 'recounted', 12),
  n('כמות מאושרת', 'approvedQty', 12),
  n('כמות סופית', 'finalQty', 11),
  n('הפרש', 'diff', 9),
  t('השוואה', 'comparisonHe', 13),
  t('סטטוס', 'stateHe', 18),
  t('אזורים', 'zoneNames', 22),
  n('פעולות', 'actions', 8),
];

export class ReportService {
  constructor(
    private db: Db,
    private rounds: RoundService,
    private review: ReviewService,
  ) {}

  table(roundId: number, type: ReportType): ReportTable {
    if (!Object.prototype.hasOwnProperty.call(REPORTS, type)) throw new AppError('NOT_FOUND', 'סוג דוח לא מוכר');
    const round = this.rounds.get(roundId);
    const items = (filter: ItemFilter) =>
      this.review.items(roundId, { filter }).map((i) => ({
        warehouse: i.warehouse,
        itemCode: i.itemCode,
        itemName: i.itemName,
        sapQty: i.sapQty,
        counted: i.counted,
        recounted: i.recounted,
        approvedQty: i.approvedQty,
        finalQty: i.finalQty,
        diff: i.diff,
        comparisonHe: i.comparison ? CMP_HE[i.comparison] : '',
        stateHe: STATE_HE[i.state],
        zoneNames: i.zoneNames,
        actions: i.actions,
      }));

    let sections: ReportSection[];
    switch (type) {
      case 'general': {
        const all = items('all');
        sections = round.warehouses.map((wh) => ({ name: `מחסן ${wh}`, columns: itemCols, rows: all.filter((r) => r.warehouse === wh) }));
        break;
      }
      case 'differences': {
        const diff = items('diff');
        sections = [
          { name: REPORTS[type], columns: itemCols, rows: diff },
          { ...this.serialRows(roundId, new Set(diff.map((r) => `${r.warehouse}|${r.itemCode}`))), name: 'הפרשים – מס"דים' },
        ];
        break;
      }
      case 'not_counted':
        sections = [{ name: REPORTS[type], columns: itemCols.slice(0, 4), rows: items('not_counted') }];
        break;
      case 'zero_found':
        sections = [{ name: REPORTS[type], columns: itemCols, rows: items('zero_found') }];
        break;
      case 'multi_zone':
        sections = [{ name: REPORTS[type], columns: itemCols, rows: items('multi_zone') }];
        break;
      case 'recounts':
        sections = [{ name: REPORTS[type], columns: itemCols, rows: items('recount') }];
        break;
      case 'exceptions':
        sections = [
          {
            name: REPORTS[type],
            columns: [
              t('מחסן', 'warehouse', 8),
              t('מק"ט', 'code', 16),
              t('ברקוד', 'barcode', 16),
              t('מס"ד', 'serial', 14),
              t('תיאור', 'description', 36),
              t('מקור התיאור', 'refSource', 12),
              n('כמות', 'qty', 8),
              t('הערות', 'notes', 30),
              t('סופר', 'userName', 16),
              t('אזור', 'zoneName', 16),
              t('דווח', 'createdAt', 18),
              t('תמונה', 'photoHe', 8),
              t('סטטוס', 'statusHe', 12),
              t('ממצא בדיקה', 'reviewNote', 30),
            ],
            rows: (this.review.exceptions(roundId) as Record<string, unknown>[]).map((e) => ({
              warehouse: e.warehouse as string,
              code: (e.code as string) ?? '',
              barcode: (e.barcode as string) ?? '',
              serial: (e.serial as string) ?? '',
              description: e.description as string,
              refSource: (e.refSource as string) ?? '',
              qty: e.qty as number,
              notes: (e.notes as string) ?? '',
              userName: e.userName as string,
              zoneName: (e.zoneName as string) ?? '',
              createdAt: fmtDate(e.createdAt as string),
              photoHe: e.hasPhoto ? 'יש' : '',
              statusHe: e.reviewStatus === 'resolved' ? 'נבדק' : 'ממתין',
              reviewNote: (e.reviewNote as string) ?? '',
            })),
          },
        ];
        break;
      case 'notes':
        sections = [
          {
            name: REPORTS[type],
            columns: [t('מחסן', 'warehouse', 8), t('מק"ט', 'itemCode', 16), t('תיאור', 'itemName', 36), t('הערה', 'text', 50), t('סופר', 'userName', 16), t('נכתב', 'createdAt', 18)],
            rows: this.review.allNotes(roundId).map((x) => ({ ...x, itemName: x.itemName ?? '', createdAt: fmtDate(x.createdAt) })),
          },
        ];
        break;
      case 'by_user': {
        const d = this.review.dashboard(roundId);
        sections = [
          {
            name: REPORTS[type],
            columns: [t('סופר', 'displayName', 20), t('מחסן', 'warehouse', 8), t('אזור', 'zoneName', 18), n('פעולות', 'actions', 10), n('פריטים', 'items', 10), t('פעולה אחרונה', 'lastAt', 18)],
            rows: d.byUser.map((u) => {
              const r = u as Record<string, string | number | null>;
              return { ...r, lastAt: fmtDate(r.lastAt as string | null) };
            }),
          },
        ];
        break;
      }
      case 'by_zone': {
        const d = this.review.dashboard(roundId);
        sections = [
          {
            name: REPORTS[type],
            columns: [t('מחסן', 'warehouse', 8), t('אזור', 'zoneName', 20), n('סופרים משובצים', 'counters', 14), n('פעולות', 'actions', 10), n('פריטים', 'items', 10)],
            rows: d.byZone as Record<string, string | number | null>[],
          },
        ];
        break;
      }
      case 'serials': {
        // Expected (in SAP at snapshot) vs found, per serial. Extra = typed but not in SAP -> reported as exception items.
        const expected = this.db
          .prepare(
            `SELECT x.warehouse, x.item_code, s.item_name, COALESCE(NULLIF(x.mnf_serial,''), x.serial) AS mnf, x.serial,
                    (SELECT u.display_name || ' · ' || c.created_at FROM count_actions c JOIN users u ON u.id=c.user_id
                     WHERE c.round_id=x.round_id AND c.warehouse=x.warehouse AND c.item_code=x.item_code AND c.serial=x.serial
                       AND c.status='saved' AND c.type IN ('count','recount') ORDER BY c.created_at LIMIT 1) AS found
             FROM snapshot_serials x
             JOIN snapshot_items s ON s.round_id=x.round_id AND s.warehouse=x.warehouse AND s.item_code=x.item_code
             WHERE x.round_id=? ORDER BY (found IS NOT NULL), x.warehouse, x.item_code, mnf`,
          )
          .all(roundId) as Record<string, string | null>[];
        const cols = [
          t('מחסן', 'warehouse', 8),
          t('מק"ט', 'item_code', 14),
          t('תיאור', 'item_name', 34),
          t('מס"ד יצרן', 'mnf', 16),
          t('מס"ד מערכת', 'serial', 18),
          t('סטטוס', 'statusHe', 10),
          t('נמצא ע"י / מתי', 'foundHe', 26),
        ];
        const toRow = (r: Record<string, string | null>) => ({
          ...r,
          statusHe: r.found ? 'נמצא' : 'חסר',
          foundHe: r.found ? r.found.replace(/ · (.+)$/, (_m, d: string) => ` · ${fmtDate(d)}`) : '',
        });
        const extra = (this.review.exceptions(roundId) as Record<string, unknown>[]).filter((e) => {
          if (e.serial) return true; // a unit by serial that is not in the counted company
          const code = String(e.code ?? '').trim();
          return code && !this.db.prepare('SELECT 1 FROM snapshot_items WHERE round_id=? AND item_code=? LIMIT 1').get(roundId, code);
        });
        sections = [
          this.serialRows(roundId),
          { name: 'חסרים (ב-SAP ולא נמצאו)', columns: cols, rows: expected.filter((r) => !r.found).map(toRow) },
          {
            name: 'עודפים (נמצאו ולא קיימים ב-SAP)',
            columns: [t('מחסן', 'warehouse', 8), t('מס"ד', 'serial', 14), t('קוד', 'code', 14), t('תיאור', 'description', 36), t('סופר', 'userName', 16), t('דווח', 'createdAt', 18)],
            rows: extra.map((e) => ({
              warehouse: e.warehouse as string,
              serial: (e.serial as string) ?? '',
              code: (e.code as string) ?? '',
              description: e.description as string,
              userName: e.userName as string,
              createdAt: fmtDate(e.createdAt as string),
            })),
          },
          { name: 'נמצאו', columns: cols, rows: expected.filter((r) => r.found).map(toRow) },
        ];
        break;
      }
      case 'actions': {
        const rows = this.db
          .prepare(
            `SELECT c.created_at, c.warehouse, c.item_code, s.item_name, c.qty,
                    COALESCE((SELECT NULLIF(x.mnf_serial,'') FROM snapshot_serials x WHERE x.round_id=c.round_id AND x.warehouse=c.warehouse
                              AND x.item_code=c.item_code AND x.serial=c.serial), c.serial) AS serial, c.type, c.status, c.note, c.cancel_reason,
                    u.display_name AS user_name, z.name AS zone_name
             FROM count_actions c JOIN users u ON u.id=c.user_id
             JOIN snapshot_items s ON s.round_id=c.round_id AND s.warehouse=c.warehouse AND s.item_code=c.item_code
             LEFT JOIN zones z ON z.id=c.zone_id WHERE c.round_id=? ORDER BY c.created_at`,
          )
          .all(roundId) as Record<string, string | number | null>[];
        sections = [
          {
            name: REPORTS[type],
            columns: [
              t('זמן', 'at', 18),
              t('מחסן', 'warehouse', 8),
              t('מק"ט', 'item_code', 16),
              t('תיאור', 'item_name', 34),
              n('כמות', 'qty', 8),
              t('מס"ד', 'serial', 16),
              t('סוג', 'typeHe', 12),
              t('סטטוס', 'statusHe', 10),
              t('סופר', 'user_name', 16),
              t('אזור', 'zone_name', 16),
              t('הערה / סיבת ביטול', 'remark', 30),
            ],
            rows: rows.map((r) => ({
              ...r,
              at: fmtDate(r.created_at as string),
              typeHe: TYPE_HE[r.type as keyof typeof TYPE_HE],
              statusHe: r.status === 'cancelled' ? 'בוטל' : 'נשמר',
              remark: (r.cancel_reason as string) || (r.note as string) || '',
            })),
          },
        ];
        break;
      }
    }
    return {
      type,
      title: REPORTS[type],
      round: { id: round.id, name: round.name, warehouses: round.warehouses, snapshotAt: round.snapshotAt, status: round.status },
      generatedAt: new Date().toISOString(),
      sections,
    };
  }

  /**
   * One row per serial (Moti + Maly 21/12): every unit SAP held at the snapshot, counted or not, plus units found
   * that SAP does not hold. Optional filter: only these warehouse|item keys.
   */
  private serialRows(roundId: number, only?: Set<string>): ReportSection {
    const rows = this.db
      .prepare(
        `SELECT x.warehouse, x.item_code, s.item_name, NULLIF(x.mnf_serial,'') AS mnf, x.serial,
                (SELECT u.display_name FROM count_actions c JOIN users u ON u.id=c.user_id
                 WHERE c.round_id=x.round_id AND c.warehouse=x.warehouse AND c.item_code=x.item_code AND c.serial=x.serial
                   AND c.status='saved' AND c.type IN ('count','recount') ORDER BY c.created_at LIMIT 1) AS by_user,
                (SELECT c.created_at FROM count_actions c
                 WHERE c.round_id=x.round_id AND c.warehouse=x.warehouse AND c.item_code=x.item_code AND c.serial=x.serial
                   AND c.status='saved' AND c.type IN ('count','recount') ORDER BY c.created_at LIMIT 1) AS at
         FROM snapshot_serials x
         JOIN snapshot_items s ON s.round_id=x.round_id AND s.warehouse=x.warehouse AND s.item_code=x.item_code
         WHERE x.round_id=? ORDER BY x.warehouse, x.item_code, (at IS NULL), COALESCE(NULLIF(x.mnf_serial,''), x.serial)`,
      )
      .all(roundId) as { warehouse: string; item_code: string; item_name: string; mnf: string | null; serial: string; by_user: string | null; at: string | null }[];
    const out: ReportSection['rows'] = rows
      .filter((r) => !only || only.has(`${r.warehouse}|${r.item_code}`))
      .map((r) => ({
        warehouse: r.warehouse,
        itemCode: r.item_code,
        itemName: r.item_name,
        mnf: r.mnf ?? '',
        serial: r.serial,
        statusHe: r.at ? 'נספר' : 'לא נספר',
        // What Maly does in SAP (item + qty, then Ctrl+Tab to pick the serials): a unit not found leaves the stock.
        sapAction: r.at ? '' : 'להוציא',
        byUser: r.by_user ?? '',
        at: fmtDate(r.at),
      }));
    {
      for (const e of this.review.exceptions(roundId) as Record<string, unknown>[]) {
        if (!e.serial) continue;
        // in the differences sheet: only units Maly already tied to an item of that list
        if (only && !only.has(`${e.warehouse as string}|${(e.sapItemCode as string) || ''}`)) continue;
        out.push({
          warehouse: e.warehouse as string,
          itemCode: (e.sapItemCode as string) || '',
          itemName: e.description as string,
          mnf: e.serial as string,
          serial: '',
          statusHe: 'עודף – לא ב-SAP',
          sapAction: 'להוסיף',
          byUser: e.userName as string,
          at: fmtDate(e.createdAt as string),
        });
      }
    }
    return {
      name: 'מס"דים – שורה לכל מס"ד',
      columns: [
        t('מחסן', 'warehouse', 8),
        t('מק"ט', 'itemCode', 14),
        t('תיאור', 'itemName', 36),
        t('מס"ד יצרן', 'mnf', 18),
        t('מס"ד מערכת', 'serial', 18),
        t('סטטוס', 'statusHe', 16),
        t('פעולה ב-SAP', 'sapAction', 12),
        t('נספר ע"י', 'byUser', 16),
        t('מתי', 'at', 18),
      ],
      rows: out,
    };
  }

  async build(roundId: number, type: ReportType): Promise<{ buffer: Buffer; filename: string }> {
    const wb = newWorkbook();
    for (const s of this.table(roundId, type).sections) addSheet(wb, s);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, filename: `round-${roundId}-${type}-${stamp()}.xlsx` };
  }

  /** One workbook with every report of the round (a summary sheet first) – the "export to Excel" of a closed round. */
  async buildAll(roundId: number): Promise<{ buffer: Buffer; filename: string }> {
    const round = this.rounds.get(roundId);
    const wb = newWorkbook();
    const summary: ReportSection = {
      name: 'סיכום',
      columns: [
        { key: 'k', header: 'שדה', width: 26 },
        { key: 'v', header: 'ערך', width: 50 },
      ],
      rows: [
        { k: 'סבב', v: `#${round.id} – ${round.name}` },
        { k: 'מחסנים', v: round.warehouses.join(', ') },
        { k: 'סטטוס', v: STATUS_HE[round.status] },
        { k: 'צילום מצב SAP', v: fmtDate(round.snapshotAt) },
        { k: 'נפתח ע״י', v: round.createdBy },
        { k: 'נסגר', v: round.closedAt ? fmtDate(round.closedAt) : '' },
        { k: 'מסמך ספירה ב-SAP', v: round.sapDocNum ?? '' },
        { k: 'מסמך עדכון מלאי ב-SAP', v: round.sapPostingNum ?? '' },
        { k: 'הופק', v: fmtDate(new Date().toISOString()) },
      ],
    };
    addSheet(wb, summary);
    for (const type of Object.keys(REPORTS) as ReportType[]) {
      for (const s of this.table(roundId, type).sections) addSheet(wb, s);
    }
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, filename: `round-${roundId}-all-${stamp()}.xlsx` };
  }
}

function fmtDate(iso: string | null | undefined) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
}

const STATUS_HE = { open: 'פתוח', paused: 'מושהה', review: 'בבדיקה', closed: 'סגור' } as const;
const stamp = () => new Date().toISOString().slice(0, 10);

export function newWorkbook(): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Inventory Count';
  wb.created = new Date();
  return wb;
}

/** A sheet per section; Excel sheet names are max 31 chars, without \\ / * ? : [ ], and unique per workbook. */
export function addSheet(wb: ExcelJS.Workbook, s: ReportSection): void {
  const base = s.name.replace(/[\\/*?:[\]]/g, '').slice(0, 31) || 'גיליון';
  let name = base;
  for (let n = 2; wb.getWorksheet(name); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  const ws = wb.addWorksheet(name, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  ws.columns = s.columns.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  s.rows.forEach((r) => ws.addRow(r));
  const head = ws.getRow(1);
  head.font = { bold: true };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7ECF3' } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.columns.length } };
}
