import sql from 'mssql';
import { groupSerials, serialsQuery } from './serials-sql.js';
import https from 'node:https';
import { SapRefusedError, sapErrorText } from './refused.js';
import type { Config } from '../config.js';
import type { CountingDoc, InventoryCountingInput, ReferenceItem, SapGateway, SnapshotRow, StockMovement } from './types.js';
import type { SerialNo } from './types.js';

/**
 * Real SAP B1 gateway.
 *  - Reads: direct READ-ONLY SQL against the company DB (use a db_datareader login).
 *  - Write: Service Layer, Inventory Counting document only (does not change stock).
 */
export class LiveSapGateway implements SapGateway {
  readonly mode = 'live' as const;
  private pool: Promise<sql.ConnectionPool> | null = null;
  private lookupPool: Promise<sql.ConnectionPool> | null = null;
  private slSession: { cookie: string; expires: number } | null = null;
  private agent: https.Agent;

  constructor(private cfg: Config) {
    this.agent = new https.Agent({ rejectUnauthorized: cfg.SL_TLS_VERIFY, keepAlive: true });
    // Warm up, but never let a failed first connect crash the process (unhandled rejection).
    // 18.12: SQL was unreachable for ~15s right after a restart and the server died on start.
    void this.getPool().catch(() => {});
  }

  /** Opened on first use; a failed connect is dropped so the next request tries again. */
  private getPool() {
    this.pool ??= new sql.ConnectionPool({
      server: this.cfg.SAP_SQL_SERVER!,
      database: this.cfg.SAP_SQL_DATABASE!,
      user: this.cfg.SAP_SQL_USER!,
      password: this.cfg.SAP_SQL_PASSWORD!,
      options: { encrypt: this.cfg.SAP_SQL_ENCRYPT, trustServerCertificate: true, readOnlyIntent: true },
      pool: { max: 4 },
      requestTimeout: 60000,
    })
      .connect()
      .catch((e) => {
        this.pool = null;
        throw e;
      });
    return this.pool;
  }

  private async request() {
    return (await this.getPool()).request();
  }

  private bindWarehouses(req: sql.Request, warehouses: string[]) {
    return warehouses
      .map((w, i) => {
        req.input(`w${i}`, sql.NVarChar(8), w);
        return `@w${i}`;
      })
      .join(',');
  }

  async loadSnapshot(warehouses: string[]) {
    // READ-ONLY
    const req = await this.request();
    const inList = this.bindWarehouses(req, warehouses);
    const result = await req.query(`
      SELECT ISNULL(MAX(TransNum),0) AS LastTransNum FROM OINM WITH (NOLOCK);

      SELECT W.WhsCode, I.ItemCode, I.ItemName, I.CodeBars, W.OnHand
      FROM OITW W WITH (NOLOCK)
      JOIN OITM I WITH (NOLOCK) ON I.ItemCode = W.ItemCode
      WHERE W.WhsCode IN (${inList})
        AND I.InvntItem = 'Y'
        AND (W.OnHand <> 0 OR I.frozenFor = 'N');

      SELECT DISTINCT B.ItemCode, B.BcdCode
      FROM OBCD B WITH (NOLOCK)
      JOIN OITW W WITH (NOLOCK) ON W.ItemCode = B.ItemCode
      WHERE W.WhsCode IN (${inList});
    `);
    const sets = result.recordsets as unknown as Record<string, unknown>[][];
    const lastTransNum = Number(sets[0]?.[0]?.LastTransNum ?? 0);
    const extra = new Map<string, Set<string>>();
    for (const r of sets[2] ?? []) {
      const code = String(r.ItemCode);
      if (!extra.has(code)) extra.set(code, new Set());
      if (r.BcdCode) extra.get(code)!.add(String(r.BcdCode).trim());
    }
    // Serials are a separate read: if it fails (older SAP schema), items are still counted by quantity.
    let serials = new Map<string, SerialNo[]>();
    try {
      const sreq = await this.request();
      serials = groupSerials((await sreq.query(serialsQuery(this.bindWarehouses(sreq, warehouses)))).recordset);
    } catch (e) {
      console.warn('[sap] serial numbers not loaded:', e instanceof Error ? e.message : e);
    }
    const rows: SnapshotRow[] = (sets[1] ?? []).map((r) => {
      const code = String(r.ItemCode);
      const ser = serials.get(`${String(r.WhsCode)}|${code}`);
      const bc = new Set(extra.get(code) ?? []);
      if (r.CodeBars) bc.add(String(r.CodeBars).trim());
      return {
        warehouse: String(r.WhsCode),
        itemCode: code,
        itemName: String(r.ItemName ?? ''),
        barcodes: [...bc].filter(Boolean),
        onHand: Number(r.OnHand ?? 0),
        ...(ser?.length ? { serials: ser } : {}),
      };
    });
    return { rows, lastTransNum };
  }

  /** READ-ONLY: the reference company (e.g. TEST_OIG) on the same SQL server, opened on first use. */
  private lookupRequest() {
    const db = this.cfg.SAP_LOOKUP_DATABASE;
    if (!db) return null;
    this.lookupPool ??= new sql.ConnectionPool({
      server: this.cfg.SAP_SQL_SERVER!,
      database: db,
      user: this.cfg.SAP_SQL_USER!,
      password: this.cfg.SAP_SQL_PASSWORD!,
      options: { encrypt: this.cfg.SAP_SQL_ENCRYPT, trustServerCertificate: true, readOnlyIntent: true },
      pool: { max: 2 },
      requestTimeout: 15000,
    })
      .connect()
      .catch((e) => {
        this.lookupPool = null; // retry on the next lookup
        throw e;
      });
    return this.lookupPool.then((p) => p.request());
  }

  async lookupReference(code: string): Promise<ReferenceItem | null> {
    const reqP = this.lookupRequest();
    if (!reqP) return null;
    const req = await reqP;
    req.input('c', sql.NVarChar(64), code.trim());
    // READ-ONLY: serial (DistNumber / manufacturer serial) first, then item code, then barcode.
    const r = await req.query(`
      SELECT TOP 1 ItemCode, ItemName, Serial FROM (
        SELECT S.ItemCode, I.ItemName, ISNULL(NULLIF(S.MnfSerial,''), S.DistNumber) AS Serial, 1 AS Rnk
          FROM OSRN S WITH (NOLOCK) JOIN OITM I WITH (NOLOCK) ON I.ItemCode = S.ItemCode
         WHERE S.DistNumber = @c OR S.MnfSerial = @c
        UNION ALL
        SELECT I.ItemCode, I.ItemName, NULL, 2 FROM OITM I WITH (NOLOCK) WHERE I.ItemCode = @c OR I.CodeBars = @c
        UNION ALL
        SELECT I.ItemCode, I.ItemName, NULL, 3
          FROM OBCD B WITH (NOLOCK) JOIN OITM I WITH (NOLOCK) ON I.ItemCode = B.ItemCode WHERE B.BcdCode = @c
      ) X ORDER BY Rnk`);
    const row = r.recordset[0];
    if (!row) return null;
    return {
      itemCode: String(row.ItemCode),
      itemName: String(row.ItemName ?? ''),
      serial: row.Serial ? String(row.Serial) : null,
      source: this.cfg.SAP_LOOKUP_LABEL,
    };
  }

  async createItemFromReference(itemCode: string) {
    const reqP = this.lookupRequest();
    if (!reqP) throw new Error('לא הוגדרה חברת TEST (SAP_LOOKUP_DATABASE)');
    // READ-ONLY: the item as it is in the reference company.
    const tReq = await reqP;
    tReq.input('c', sql.NVarChar(50), itemCode);
    const t = (
      await tReq.query(`SELECT ItemCode, ItemName, FrgnName, ItmsGrpCod, InvntItem, SellItem, PrchseItem,
                               ManSerNum, ManBtchNum, InvntryUom, CodeBars
                          FROM OITM WITH (NOLOCK) WHERE ItemCode = @c`)
    ).recordset[0];
    if (!t) throw new Error(`הפריט ${itemCode} לא נמצא בחברת ${this.cfg.SAP_LOOKUP_LABEL}`);
    // READ-ONLY: already in the counted company? Then nothing is written.
    const pReq = await this.request();
    pReq.input('c', sql.NVarChar(50), itemCode);
    const existing = (await pReq.query('SELECT ItemName FROM OITM WITH (NOLOCK) WHERE ItemCode = @c')).recordset[0];
    if (existing) return { itemCode, itemName: String(existing.ItemName), created: false };
    const yn = (v: unknown) => (v === 'Y' ? 'tYES' : 'tNO');
    // WRITE: item master only (no stock, no serials, no prices).
    await this.sl('POST', '/Items', {
      ItemCode: t.ItemCode,
      ItemName: t.ItemName,
      ...(t.FrgnName ? { ForeignName: t.FrgnName } : {}),
      ItemsGroupCode: t.ItmsGrpCod,
      InventoryItem: yn(t.InvntItem),
      SalesItem: yn(t.SellItem),
      PurchaseItem: yn(t.PrchseItem),
      ManageSerialNumbers: yn(t.ManSerNum),
      ManageBatchNumbers: yn(t.ManBtchNum),
      ...(t.InvntryUom ? { InventoryUOM: t.InvntryUom } : {}),
      ...(t.CodeBars ? { BarCode: t.CodeBars } : {}),
    });
    return { itemCode: String(t.ItemCode), itemName: String(t.ItemName), created: true };
  }

  async getMovementsSince(warehouses: string[], transNum: number): Promise<StockMovement[]> {
    // READ-ONLY
    const req = await this.request();
    const inList = this.bindWarehouses(req, warehouses);
    req.input('t', sql.Int, transNum);
    const result = await req.query(`
      SELECT TOP 500 TransNum, TransType, BASE_REF, ItemCode, Warehouse,
             (InQty - OutQty) AS Qty, CreateDate
      FROM OINM WITH (NOLOCK)
      WHERE TransNum > @t AND Warehouse IN (${inList})
      ORDER BY TransNum`);
    return result.recordset.map((r: Record<string, unknown>) => ({
      transNum: Number(r.TransNum),
      transType: Number(r.TransType),
      baseRef: r.BASE_REF == null ? null : String(r.BASE_REF),
      itemCode: String(r.ItemCode),
      warehouse: String(r.Warehouse),
      qty: Number(r.Qty),
      createdAt: r.CreateDate ? new Date(r.CreateDate as string).toISOString() : null,
    }));
  }

  async getMovedItemsSince(warehouses: string[], transNum: number) {
    // READ-ONLY: no TOP here - every moved item must be known before stock is changed
    const req = await this.request();
    const inList = this.bindWarehouses(req, warehouses);
    req.input('t', sql.Int, transNum);
    const result = await req.query(`
      SELECT DISTINCT Warehouse, ItemCode FROM OINM WITH (NOLOCK)
      WHERE TransNum > @t AND Warehouse IN (${inList}) AND (InQty <> 0 OR OutQty <> 0)`);
    return result.recordset.map((r: Record<string, unknown>) => ({ warehouse: String(r.Warehouse), itemCode: String(r.ItemCode) }));
  }

  async findCountingByReference(reference: string, since: string) {
    // READ-ONLY (OINC = Inventory Counting header). Reference2 is what createInventoryCounting writes.
    const req = await this.request();
    req.input('r', sql.NVarChar(11), reference.slice(0, 11));
    req.input('d', sql.Date, since);
    const result = await req.query(`
      SELECT TOP 1 DocEntry, DocNum, Status FROM OINC WITH (NOLOCK)
      WHERE Ref2 = @r AND CreateDate >= @d ORDER BY DocEntry DESC`);
    const r = result.recordset[0] as { DocEntry: number; DocNum: number; Status: string } | undefined;
    return r ? { docEntry: Number(r.DocEntry), docNum: Number(r.DocNum), open: String(r.Status) !== 'C' } : null;
  }

  async findOpenCountings(itemCode: string, warehouse: string) {
    // READ-ONLY (OINC/INC1)
    const req = await this.request();
    req.input('i', sql.NVarChar(50), itemCode);
    req.input('w', sql.NVarChar(8), warehouse);
    const result = await req.query(`
      SELECT DISTINCT TOP 5 H.DocNum FROM OINC H WITH (NOLOCK)
      JOIN INC1 L WITH (NOLOCK) ON L.DocEntry = H.DocEntry
      WHERE H.Status <> 'C' AND L.LineStatus <> 'C' AND L.ItemCode = @i AND L.WhsCode = @w ORDER BY H.DocNum`);
    return (result.recordset as { DocNum: number }[]).map((r) => Number(r.DocNum));
  }

  async getCountingState(docEntry: number) {
    // READ-ONLY (OINC). Anything but 'C' counts as open.
    const req = await this.request();
    req.input('e', sql.Int, docEntry);
    const result = await req.query('SELECT DocNum, Status FROM OINC WITH (NOLOCK) WHERE DocEntry = @e');
    const r = result.recordset[0] as { DocNum: number; Status: string } | undefined;
    return r ? { docNum: Number(r.DocNum), open: String(r.Status) !== 'C' } : null;
  }

  async findPostingForCounting(countingEntry: number) {
    // READ-ONLY (OIQR/IQR1 = Inventory Posting). A posting line keeps the counting document it came from.
    const req = await this.request();
    req.input('e', sql.Int, countingEntry);
    const result = await req.query(`
      SELECT TOP 1 h.DocEntry, h.DocNum FROM OIQR h WITH (NOLOCK)
      JOIN IQR1 l WITH (NOLOCK) ON l.DocEntry = h.DocEntry
      WHERE l.BaseEntry = @e AND l.BaseType = 1470000065 ORDER BY h.DocEntry DESC`);
    const r = result.recordset[0] as { DocEntry: number; DocNum: number } | undefined;
    return r ? { docEntry: Number(r.DocEntry), docNum: Number(r.DocNum) } : null;
  }

  private async sl(method: string, path: string, body?: unknown, retry = true): Promise<unknown> {
    if (!this.slSession || Date.now() > this.slSession.expires) await this.slLogin();
    const res = await this.slFetch(method, path, body, this.slSession!.cookie);
    if (res.status === 401 && retry) {
      this.slSession = null;
      return this.sl(method, path, body, false);
    }
    if (res.status >= 400) {
      const message = `Service Layer ${method} ${path} failed (${res.status}): ${res.body.slice(0, 500)}`;
      const text = res.status === 400 ? sapErrorText(res.body) : null;
      throw text ? new SapRefusedError(message, text) : new Error(message);
    }
    return res.body ? JSON.parse(res.body) : null;
  }

  private async slLogin() {
    const res = await this.slFetch('POST', '/Login', {
      CompanyDB: this.cfg.SL_COMPANY_DB,
      UserName: this.cfg.SL_USER,
      Password: this.cfg.SL_PASSWORD,
    });
    if (res.status >= 400) throw new Error(`Service Layer login failed (${res.status})`);
    const cookies = res.setCookie.map((c) => c.split(';')[0]).join('; ');
    const timeoutMin = Number(JSON.parse(res.body).SessionTimeout ?? 30);
    this.slSession = { cookie: cookies, expires: Date.now() + (timeoutMin - 2) * 60000 };
  }

  private slFetch(method: string, path: string, body?: unknown, cookie?: string) {
    const url = new URL(this.cfg.SL_URL!.replace(/\/$/, '') + path);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<{ status: number; body: string; setCookie: string[] }>((resolve, reject) => {
      const req = https.request(
        url,
        {
          method,
          agent: this.agent,
          headers: {
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
          },
          timeout: 120000,
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (data += c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: data, setCookie: res.headers['set-cookie'] ?? [] }),
          );
        },
      );
      req.on('timeout', () => req.destroy(new Error('Service Layer timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async createInventoryCounting(input: InventoryCountingInput) {
    const doc = (await this.sl('POST', '/InventoryCountings', {
      CountDate: input.countDate,
      Reference2: (input.ref2 ?? input.reference).slice(0, 11),
      Remarks: input.reference,
      InventoryCountingLines: input.lines.map((l) => ({
        ItemCode: l.itemCode,
        WarehouseCode: l.warehouse,
        CountedQuantity: l.countedQty,
        Counted: 'tYES',
        // Maly 22.12: the serials found go into the counting document, so she does not pick them again in SAP.
        // Only serials SAP already holds in this warehouse (from the round's snapshot); extras stay manual.
        ...(l.serials?.length
          ? {
              InventoryCountingSerialNumbers: l.serials.map((x) => ({
                InternalSerialNumber: x.serial,
                ...(x.mnfSerial ? { ManufacturerSerialNumber: x.mnfSerial } : {}),
                Quantity: 1,
              })),
            }
          : {}),
      })),
    })) as { DocumentEntry: number; DocumentNumber: number };
    return { docEntry: doc.DocumentEntry, docNum: doc.DocumentNumber };
  }

  async getInventoryCounting(docEntry: number): Promise<CountingDoc> {
    const doc = (await this.sl('GET', `/InventoryCountings(${Number(docEntry)})`)) as {
      DocumentEntry: number;
      DocumentNumber: number;
      DocumentStatus: string;
      InventoryCountingLines: {
        LineNumber: number;
        ItemCode: string;
        WarehouseCode: string;
        CountedQuantity: number;
        InWarehouseQuantity: number;
        Variance: number;
        LineStatus?: string;
        UoMCode?: string;
      }[];
    };
    // A line already posted (closed) is never offered again: a retry after a partial posting must not post it twice.
    const lines = (doc.InventoryCountingLines ?? []).filter((l) => !/clos/i.test(String(l.LineStatus ?? '')));
    // READ-ONLY: which items need serials/batches to post a variance.
    const managed = new Set<string>();
    const lastEvaluated = new Map<string, number>();
    const lastPurchase = new Map<string, number>();
    const byLastEvaluated = (await this.postingPriceSource()) === 'ippsLastEvaluatedPrice';
    const codes = [...new Set(lines.map((l) => l.ItemCode))];
    for (let i = 0; i < codes.length; i += 500) {
      const req = await this.request();
      const chunk = codes.slice(i, i + 500);
      chunk.forEach((c, j) => req.input(`c${j}`, sql.NVarChar(50), c));
      const res = await req.query(
        `SELECT ItemCode, CASE WHEN ManSerNum = 'Y' OR ManBtchNum = 'Y' THEN 1 ELSE 0 END AS Managed, ISNULL(LstEvlPric, 0) AS LstEvlPric, ISNULL(LastPurPrc, 0) AS LastPurPrc
           FROM OITM WITH (NOLOCK) WHERE ItemCode IN (${chunk.map((_, j) => `@c${j}`).join(',')})`,
      );
      for (const r of res.recordset as { ItemCode: string; Managed: number; LstEvlPric: number; LastPurPrc: number }[]) {
        if (r.Managed) managed.add(String(r.ItemCode));
        lastEvaluated.set(String(r.ItemCode), Number(r.LstEvlPric));
        lastPurchase.set(String(r.ItemCode), Number(r.LastPurPrc));
      }
    }
    return {
      docEntry: doc.DocumentEntry,
      docNum: doc.DocumentNumber,
      open: !/clos/i.test(String(doc.DocumentStatus ?? '')),
      lines: lines.map((l) => ({
        lineNum: l.LineNumber,
        itemCode: l.ItemCode,
        warehouse: l.WarehouseCode,
        countedQty: Number(l.CountedQuantity ?? 0),
        inWhsQty: Number(l.InWarehouseQuantity ?? 0),
        variance: Number(l.Variance ?? 0),
        managed: managed.has(l.ItemCode),
        ...(l.UoMCode ? { uomCode: String(l.UoMCode) } : {}),
        ...(byLastEvaluated ? { price: lastEvaluated.get(l.ItemCode) ?? 0, fallbackPrice: lastPurchase.get(l.ItemCode) ?? 0 } : {}),
      })),
    };
  }

  async createInventoryPosting(input: {
    countingEntry: number;
    countDate: string;
    remarks: string;
    lines: { lineNum: number; itemCode: string; warehouse: string; countedQty: number; price?: number; uomCode?: string }[];
  }) {
    const priceSource = await this.postingPriceSource();
    // TEST_OIG 19.12: "1470000405 [InventoryPostingLines.CountDate]" - the posting's count date/time may not be earlier
    // than the counting document's (today with no time = 00:00 < 15:24). SAP's own postings copy the counting
    // document's CountDate + CountTime to the header and to every line (posting 145 from counting 171). READ-ONLY GET.
    const base = (await this.sl('GET', `/InventoryCountings(${input.countingEntry})?$select=CountDate,CountTime`)) as {
      CountDate?: string;
      CountTime?: string;
    };
    const when = {
      CountDate: base?.CountDate ? String(base.CountDate).slice(0, 10) : input.countDate,
      ...(base?.CountTime ? { CountTime: String(base.CountTime) } : {}),
    };
    const doc = (await this.sl('POST', '/InventoryPostings', {
      ...when,
      ...(priceSource ? { PriceSource: priceSource } : {}),
      Remarks: input.remarks.slice(0, 250),
      InventoryPostingLines: input.lines.map((l) => ({
        ItemCode: l.itemCode,
        WarehouseCode: l.warehouse,
        CountedQuantity: l.countedQty,
        BaseType: 1470000065, // Inventory Counting
        BaseEntry: input.countingEntry,
        BaseLine: l.lineNum,
        ...(l.price !== undefined && l.price > 0 ? { Price: l.price } : {}),
        ...(l.uomCode ? { UoMCode: l.uomCode } : {}),
        ...when,
      })),
    })) as { DocumentEntry: number; DocumentNumber: number };
    return { docEntry: doc.DocumentEntry, docNum: doc.DocumentNumber };
  }

  /**
   * TEST_OIG 19.12: without an explicit PriceSource SAP filled in a default it then refused ("Invalid value '3'
   * [OIQR.PriceSrc]"). Use SL_POSTING_PRICE_SOURCE, else the price source of the company's latest stock posting
   * (READ-ONLY GET), so the posting values variances the way this company already does.
   */
  private async postingPriceSource(): Promise<string | undefined> {
    const set = this.cfg.SL_POSTING_PRICE_SOURCE?.trim();
    if (set) return set;
    try {
      const r = (await this.sl('GET', '/InventoryPostings?$select=PriceSource&$orderby=DocumentEntry%20desc&$top=1')) as {
        value?: { PriceSource?: string }[];
      };
      const v = r?.value?.[0]?.PriceSource;
      return typeof v === 'string' && v ? v : undefined;
    } catch {
      return undefined;
    }
  }

  async close() {
    if (this.lookupPool) await (await this.lookupPool.catch(() => null))?.close();
    if (this.pool) await (await this.pool.catch(() => null))?.close();
  }
}
