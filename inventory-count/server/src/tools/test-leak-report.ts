/**
 * READ-ONLY report: serial units that exist in the reference company (TEST_OIG) but never existed in the
 * counted company (SAP_OIG), with the TEST document that brought each unit in, its date, user and warehouse.
 * Purpose: find units that were received in TEST by mistake, and who/what keeps doing it.
 *
 *   node dist/tools/test-leak-report.js            writes logs/test-leak-YYYYMMDD-HHMM.csv (opens in Excel)
 *
 * Only SELECT queries, on both companies (same SQL server). Nothing is written to SAP.
 */
import sql from 'mssql';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDotEnv } from '../env.js';

loadDotEnv();
const env = process.env;

const DOC_TYPES: Record<number, string> = {
  13: 'חשבונית מס',
  14: 'זיכוי לקוח',
  15: 'תעודת משלוח',
  16: 'החזרה מלקוח',
  18: 'חשבונית ספק',
  19: 'זיכוי ספק',
  20: 'כניסת סחורה',
  21: 'החזרה לספק',
  59: 'קבלה למלאי',
  60: 'הנפקה מהמלאי',
  67: 'העברת מלאי',
  202: 'הוראת ייצור',
  10000071: 'רישום ספירת מלאי',
};
// OITL has no user: the user and comments come from the document header (UserSign -> OUSR).
const HEADERS: [number, string][] = [[59, 'OIGN'], [60, 'OIGE'], [16, 'ORDN'], [20, 'OPDN'], [21, 'ORPD'], [15, 'ODLN'], [13, 'OINV'], [14, 'ORIN'], [18, 'OPCH'], [67, 'OWTR']];
const HEADER_JOIN = `
        LEFT JOIN (${HEADERS.map(([t, tbl]) => `SELECT ${t} AS ObjType, DocEntry, UserSign, CAST(Comments AS NVARCHAR(254)) AS Comments FROM ${tbl} WITH (NOLOCK)`).join(' UNION ALL ')}) H
               ON H.ObjType = f.DocType AND H.DocEntry = f.DocEntry
        LEFT JOIN OUSR U WITH (NOLOCK) ON U.USERID = H.UserSign`;
const TEST_LIKE = /(TEST|E2E|DEMO|BLKTEST|VALTEST)/i;

type Row = {
  ItemCode: string;
  ItemName: string;
  DistNumber: string;
  MnfSerial: string | null;
  SerialCreated: Date | null;
  DocType: number | null;
  DocNum: number | null;
  DocDate: Date | null;
  LocCode: string | null;
  UserName: string | null;
  Comments: string | null;
  QtyInTest: number;
  WhsInTest: string | null;
  ProdSerialSameMnf: string | null;
  DocInProd: number;
};

const day = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const csv = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function category(r: Row) {
  if (TEST_LIKE.test(r.DistNumber) || TEST_LIKE.test(r.MnfSerial ?? '')) return 'נתון בדיקה';
  if (r.ProdSerialSameMnf) return 'קיים ב-SAP במס"ד אחר';
  if (r.DocInProd) return 'המסמך קיים ב-SAP, המס"ד לא';
  return 'כנראה אמיתי – חסר ב-SAP';
}

async function main() {
  const test = env.SAP_LOOKUP_DATABASE;
  const own = (env.SAP_SQL_DATABASE ?? '').replace(/[^A-Za-z0-9_]/g, '');
  const missing = ['SAP_SQL_SERVER', 'SAP_SQL_USER', 'SAP_SQL_PASSWORD', 'SAP_SQL_DATABASE', 'SAP_LOOKUP_DATABASE'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing in .env: ${missing.join(', ')}`);

  const pool = await new sql.ConnectionPool({
    server: env.SAP_SQL_SERVER!,
    database: test!,
    user: env.SAP_SQL_USER!,
    password: env.SAP_SQL_PASSWORD!,
    options: { encrypt: env.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true },
    requestTimeout: 180000,
  }).connect();

  try {
    // READ-ONLY. Serial master in TEST with no serial of the same item+number in the counted company.
    // First inbound transaction (ITL1.Quantity > 0, lowest LogEntry) = the document that brought the unit in.
    const query = (withUser: boolean) => `
      WITH miss AS (
        SELECT T.ItemCode, T.SysNumber, T.DistNumber, T.MnfSerial, T.CreateDate
          FROM OSRN T WITH (NOLOCK)
         WHERE NOT EXISTS (SELECT 1 FROM [${own}].dbo.OSRN P WITH (NOLOCK)
                            WHERE P.ItemCode = T.ItemCode AND P.DistNumber = T.DistNumber)
      ),
      first_in AS (
        SELECT I1.ItemCode, I1.SysNumber, L.DocType, L.DocEntry, L.DocNum, L.DocDate, L.LocCode,
               ROW_NUMBER() OVER (PARTITION BY I1.ItemCode, I1.SysNumber ORDER BY L.LogEntry) AS rn
          FROM ITL1 I1 WITH (NOLOCK) JOIN OITL L WITH (NOLOCK) ON L.LogEntry = I1.LogEntry
         WHERE I1.Quantity > 0
      )
      SELECT m.ItemCode, I.ItemName, m.DistNumber, NULLIF(m.MnfSerial, '') AS MnfSerial, m.CreateDate AS SerialCreated,
             f.DocType, f.DocNum, f.DocDate, f.LocCode, ${withUser ? 'U.U_NAME' : 'NULL'} AS UserName, ${withUser ? 'H.Comments' : 'NULL'} AS Comments,
             ISNULL((SELECT SUM(Q.Quantity) FROM OSRQ Q WITH (NOLOCK) WHERE Q.ItemCode = m.ItemCode AND Q.SysNumber = m.SysNumber), 0) AS QtyInTest,
             (SELECT TOP 1 Q.WhsCode FROM OSRQ Q WITH (NOLOCK) WHERE Q.ItemCode = m.ItemCode AND Q.SysNumber = m.SysNumber AND Q.Quantity > 0) AS WhsInTest,
             (SELECT TOP 1 P.DistNumber FROM [${own}].dbo.OSRN P WITH (NOLOCK)
               WHERE ISNULL(m.MnfSerial, '') <> '' AND P.MnfSerial = m.MnfSerial) AS ProdSerialSameMnf,
             CASE WHEN f.DocNum IS NOT NULL AND EXISTS (SELECT 1 FROM [${own}].dbo.OITL P WITH (NOLOCK)
                    WHERE P.DocType = f.DocType AND P.DocNum = f.DocNum AND P.ItemCode = m.ItemCode) THEN 1 ELSE 0 END AS DocInProd
        FROM miss m
        JOIN OITM I WITH (NOLOCK) ON I.ItemCode = m.ItemCode
        LEFT JOIN first_in f ON f.ItemCode = m.ItemCode AND f.SysNumber = m.SysNumber AND f.rn = 1
        ${withUser ? HEADER_JOIN : ''}
       ORDER BY ISNULL(f.DocDate, m.CreateDate) DESC`;
    let res;
    try {
      res = await pool.request().query(query(true));
    } catch (e) {
      // If a document table is missing in this schema: same report, without user and comments.
      console.log(`WARN  user column unavailable (${e instanceof Error ? e.message : e}) – report without users`);
      res = await pool.request().query(query(false));
    }
    const rows = res.recordset as Row[];

    const cols = ['קטגוריה', 'מק"ט', 'תיאור', 'מס"ד', 'מס"ד יצרן', 'סוג מסמך ב-TEST', 'מס׳ מסמך', 'תאריך מסמך', 'משתמש', 'מחסן קליטה',
      'במלאי ב-TEST', 'מחסן ב-TEST', 'מס"ד ב-SAP עם אותו מס"ד יצרן', 'המסמך קיים ב-SAP', 'הערות המסמך'];
    const lines = [cols.join(',')];
    const byCat = new Map<string, number>();
    const realBy = new Map<string, number>();
    for (const r of rows) {
      const cat = category(r);
      byCat.set(cat, (byCat.get(cat) ?? 0) + 1);
      const docName = r.DocType === null ? '' : (DOC_TYPES[r.DocType] ?? `סוג ${r.DocType}`);
      if (cat.startsWith('כנראה')) {
        const k = `${docName || 'ללא מסמך'} | ${r.UserName ?? 'לא ידוע'} | ${day(r.DocDate).slice(0, 7)}`;
        realBy.set(k, (realBy.get(k) ?? 0) + 1);
      }
      lines.push(
        [cat, r.ItemCode, r.ItemName, r.DistNumber, r.MnfSerial, docName, r.DocNum, day(r.DocDate), r.UserName, r.LocCode,
          r.QtyInTest, r.WhsInTest, r.ProdSerialSameMnf, r.DocInProd ? 'כן' : 'לא', r.Comments].map(csv).join(','),
      );
    }

    mkdirSync(resolve('logs'), { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const file = resolve('logs', `test-leak-${stamp}.csv`);
    writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf8'); // BOM: Excel opens Hebrew correctly

    console.log(`serials in ${test} that never existed in ${own}: ${rows.length}`);
    for (const [k, n] of [...byCat].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${k}`);
    console.log('');
    console.log('likely real, by document | user | month:');
    for (const [k, n] of [...realBy].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${String(n).padStart(5)}  ${k}`);
    console.log('');
    console.log(`REPORT: ${file}`);
  } finally {
    await pool.close();
  }
}

main().catch((e) => {
  console.log(`FAIL  ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
