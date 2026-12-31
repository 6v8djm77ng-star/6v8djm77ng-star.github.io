import { existsSync, readFileSync } from 'node:fs';
import type { CountingDoc, InventoryCountingInput, ReferenceItem, SapGateway, SnapshotRow, StockMovement } from './types.js';

/**
 * Optional real-data file for demo mode (written by tools/extract-mock-items).
 * Lets people test with real SKUs/descriptions while nothing is ever written to SAP.
 */
export function loadMockFile(path: string | undefined): SnapshotRow[] | null {
  if (!path || !existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
  const list = Array.isArray(raw) ? raw : (raw as { items?: unknown[] }).items;
  if (!Array.isArray(list)) throw new Error(`${path}: expected an array of items`);
  const rows = list.map((r, i) => {
    const o = r as Record<string, unknown>;
    if (typeof o.warehouse !== 'string' || typeof o.itemCode !== 'string' || typeof o.itemName !== 'string' || typeof o.onHand !== 'number') {
      throw new Error(`${path}: item #${i + 1} must have warehouse, itemCode, itemName (strings) and onHand (number)`);
    }
    const barcodes = Array.isArray(o.barcodes) ? o.barcodes.filter((b): b is string => typeof b === 'string' && b.trim() !== '') : [];
    const serials = Array.isArray(o.serials)
      ? o.serials
          .map((x) => (typeof x === 'string' ? { serial: x } : (x as { serial?: unknown; mnfSerial?: unknown })))
          .filter((x): x is { serial: string; mnfSerial?: string } => typeof x.serial === 'string' && x.serial.trim() !== '')
          .map((x) => ({ serial: x.serial.trim(), mnfSerial: typeof x.mnfSerial === 'string' && x.mnfSerial.trim() ? x.mnfSerial.trim() : null }))
      : undefined;
    return { warehouse: o.warehouse, itemCode: o.itemCode, itemName: o.itemName, barcodes, onHand: o.onHand, ...(serials?.length ? { serials } : {}) };
  });
  if (rows.length === 0) throw new Error(`${path}: file has no items`);
  return rows;
}

const NAMES = [
  'מיקסר ידני 400W', 'קומקום חשמלי 1.7 ל׳', 'מצנם 2 פרוסות', 'טוסטר אובן 23 ל׳', 'בלנדר מוט',
  'מסחטת הדרים', 'מכונת קפה קפסולות', 'מגהץ אדים', 'שואב אבק אלחוטי', 'מאוורר עמוד',
  'תנור חימום שמן', 'מייבש שיער 2200W', 'מחליק שיער', 'מכונת גילוח', 'מטחנת קפה',
  'סיר בישול איטי', 'סיר לחץ חשמלי', 'מכשיר אדים', 'פלטת שבת', 'מיחם 30 כוסות',
  'גריל חשמלי', 'מעבד מזון', 'משקל מטבח דיגיטלי', 'מסנן מים', 'כבל מתאם חשמל',
  'מנוע מיקסר – חלק חילוף', 'להב בלנדר – חלק חילוף', 'ידית קומקום – חלק חילוף', 'כרטיס בקר', 'ספק כוח 12V',
];

function seed(): SnapshotRow[] {
  const rows: SnapshotRow[] = [];
  // Fixed acceptance-test items from the spec
  rows.push({ warehouse: '15', itemCode: '1111', itemName: 'מוצר לדוגמה', barcodes: ['7290000001111'], onHand: 20 });
  rows.push({ warehouse: '151', itemCode: '1111', itemName: 'מוצר לדוגמה', barcodes: ['7290000001111'], onHand: 35 });
  rows.push({ warehouse: '15', itemCode: '2222', itemName: 'פריט ביתרה אפס', barcodes: ['7290000002222'], onHand: 0 });
  rows.push({ warehouse: '151', itemCode: '2222', itemName: 'פריט ביתרה אפס', barcodes: ['7290000002222'], onHand: 0 });
  NAMES.forEach((name, i) => {
    const code = `OIG-${String(1000 + i * 7)}`;
    const barcode = `72900${String(10000000 + i * 131).slice(0, 8)}`;
    for (const wh of ['15', '151']) {
      const onHand = (i * 13 + (wh === '15' ? 5 : 11)) % 47;
      rows.push({ warehouse: wh, itemCode: code, itemName: name, barcodes: [barcode], onHand: i % 9 === 4 ? 0 : onHand });
    }
  });
  // Warehouse 3 (surplus): display/used units, serial-managed (examples from Moti 07/12).
  const ser = (...l: string[]) => l.map((serial) => ({ serial, mnfSerial: serial }));
  rows.push({ warehouse: '3', itemCode: '022205', itemName: 'כירת בישול קרמי יחיד DAV 305-תצוגה', barcodes: [], onHand: 2, serials: ser('T4492', 'T4489') });
  rows.push({ warehouse: '3', itemCode: '022206', itemName: 'כירת בישול קרמי כפול DAV 306-תצוגה', barcodes: [], onHand: 1, serials: ser('T4530') });
  rows.push({ warehouse: '3', itemCode: '20216', itemName: 'מיקסר DAVO PRO DSM 5260 שחור-משומש', barcodes: [], onHand: 6, serials: ser('M1190', 'M1193', 'M1639', 'M2016', 'M2041', 'M2225') });
  rows.push({ warehouse: '3', itemCode: '20230', itemName: 'מטחנת בשר-משומש', barcodes: [], onHand: 1, serials: ser('804417') });
  return rows;
}

/** In-memory SAP stand-in for demos and tests. */
export class MockSapGateway implements SapGateway {
  readonly mode = 'mock' as const;
  private rows: SnapshotRow[];
  readonly source: 'file' | 'seed';
  private movements: StockMovement[] = [];
  private transNum = 500000;
  private docEntry = 900;
  /** Demo/test reference company (stands in for TEST). */
  readonly referenceItems: ReferenceItem[] = [
    { itemCode: 'T-DEMO-1', itemName: 'מקרר דמו – קיים רק בחברת TEST', serial: 'T999001', source: 'TEST' },
  ];
  readonly createdDocuments: (InventoryCountingInput & { docEntry: number })[] = [];

  constructor(dataFile?: string) {
    const fromFile = loadMockFile(dataFile);
    this.rows = fromFile ?? seed();
    this.source = fromFile ? 'file' : 'seed';
  }

  async loadSnapshot(warehouses: string[]) {
    return {
      rows: this.rows
        .filter((r) => warehouses.includes(r.warehouse))
        .map((r) => ({ ...r, barcodes: [...r.barcodes], ...(r.serials ? { serials: r.serials.map((x) => ({ ...x })) } : {}) })),
      lastTransNum: this.transNum,
    };
  }

  async getMovementsSince(warehouses: string[], transNum: number) {
    return this.movements.filter((m) => m.transNum > transNum && warehouses.includes(m.warehouse));
  }

  async getMovedItemsSince(warehouses: string[], transNum: number) {
    const seen = new Map<string, { warehouse: string; itemCode: string }>();
    for (const m of await this.getMovementsSince(warehouses, transNum)) seen.set(`${m.warehouse}|${m.itemCode}`, { warehouse: m.warehouse, itemCode: m.itemCode });
    return [...seen.values()];
  }

  async lookupReference(code: string) {
    const c = code.trim().toLowerCase();
    const bySerial = this.referenceItems.find((r) => r.serial?.toLowerCase() === c);
    if (bySerial) return { ...bySerial };
    const byCode = this.referenceItems.find((r) => r.itemCode.toLowerCase() === c);
    return byCode ? { ...byCode, serial: null } : null;
  }

  readonly createdItems: string[] = [];
  async createItemFromReference(itemCode: string) {
    const ref = this.referenceItems.find((r) => r.itemCode === itemCode);
    if (!ref) throw new Error(`הפריט ${itemCode} לא נמצא בחברת TEST`);
    if (this.rows.some((r) => r.itemCode === itemCode) || this.createdItems.includes(itemCode)) {
      return { itemCode, itemName: ref.itemName, created: false };
    }
    this.createdItems.push(itemCode);
    return { itemCode, itemName: ref.itemName, created: true };
  }

  async createInventoryCounting(input: InventoryCountingInput) {
    const docEntry = ++this.docEntry;
    this.createdDocuments.push({ ...input, docEntry });
    return { docEntry, docNum: docEntry };
  }

  async findCountingByReference(reference: string, _since: string) {
    const d = [...this.createdDocuments].reverse().find((x) => (x.ref2 ?? x.reference).slice(0, 11) === reference.slice(0, 11));
    return d ? { docEntry: d.docEntry, docNum: d.docEntry, open: !this.postings.some((p) => p.countingEntry === d.docEntry) } : null;
  }

  /** counting documents closed by hand in SAP (tests) */
  closedCountings = new Set<number>();

  async findOpenCountings(itemCode: string, warehouse: string) {
    return this.createdDocuments
      .filter((d) => !this.closedCountings.has(d.docEntry) && d.lines.some((l) => l.itemCode === itemCode && l.warehouse === warehouse))
      .map((d) => d.docEntry);
  }

  async getCountingState(docEntry: number) {
    const d = this.createdDocuments.find((x) => x.docEntry === docEntry);
    return d ? { docNum: docEntry, open: !this.closedCountings.has(docEntry) && !this.postings.some((p) => p.countingEntry === docEntry) } : null;
  }

  async findPostingForCounting(countingEntry: number) {
    const p = this.postings.find((x) => x.countingEntry === countingEntry);
    return p ? { docEntry: p.docEntry, docNum: p.docEntry } : null;
  }

  async getInventoryCounting(docEntry: number): Promise<CountingDoc> {
    const doc = this.createdDocuments.find((d) => d.docEntry === docEntry);
    if (!doc) throw new Error(`מסמך ספירה ${docEntry} לא נמצא`);
    return {
      docEntry,
      docNum: docEntry,
      open: !this.postings.some((p) => p.countingEntry === docEntry),
      lines: doc.lines.map((l, lineNum) => {
        const row = this.rows.find((r) => r.itemCode === l.itemCode && r.warehouse === l.warehouse);
        const inWhsQty = this.journalQty.get(`${l.warehouse}|${l.itemCode}`) ?? row?.onHand ?? 0;
        const price = this.noPrice.has(`${l.warehouse}|${l.itemCode}`) ? 0 : 10;
        return { lineNum, ...l, inWhsQty, variance: l.countedQty - inWhsQty, managed: !!row?.serials?.length, price, fallbackPrice: 7, uomCode: 'ידני' };
      }),
    };
  }

  readonly postings: { countingEntry: number; docEntry: number; lines: { lineNum: number; itemCode: string; warehouse: string; countedQty: number; price?: number; uomCode?: string }[] }[] = [];
  async createInventoryPosting(input: {
    countingEntry: number;
    countDate: string;
    remarks: string;
    lines: { lineNum: number; itemCode: string; warehouse: string; countedQty: number; price?: number; uomCode?: string }[];
  }) {
    const docEntry = ++this.docEntry;
    this.postings.push({ countingEntry: input.countingEntry, docEntry, lines: input.lines });
    for (const l of input.lines) {
      const row = this.rows.find((r) => r.itemCode === l.itemCode && r.warehouse === l.warehouse);
      if (row) row.onHand = l.countedQty;
    }
    return { docEntry, docNum: docEntry };
  }

  /** Test helper: SAP's stock journal disagrees with the stored stock (TEST_OIG 19.12), so the counting document's
   * in-warehouse qty differs from the snapshot although nothing moved. */
  readonly journalQty = new Map<string, number>();
  /** Test helper: items with no price in SAP (no last evaluated price). */
  readonly noPrice = new Set<string>();

  /** Test/demo helper: simulate a stock transaction in SAP (breaks the freeze). */
  simulateMovement(itemCode: string, warehouse: string, qty: number) {
    const m: StockMovement = {
      transNum: ++this.transNum,
      transType: 15,
      baseRef: String(70000 + this.transNum % 1000),
      itemCode,
      warehouse,
      qty,
      createdAt: new Date().toISOString(),
    };
    this.movements.push(m);
    return m;
  }

  async close() {}
}
