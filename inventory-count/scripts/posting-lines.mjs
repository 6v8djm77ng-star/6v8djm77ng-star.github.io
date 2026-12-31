// READ-ONLY: every stock posting (inventory posting) created since a date, with what it changed. Usage: node posting-lines.mjs <yyyymmdd>
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const since = process.argv[2]; if (!/^\d{8}$/.test(since)) throw new Error('bad date');
const db = new D('data/inventory.db', { readonly: true });
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
const Q = async (q) => (await p.request().query(q)).recordset; const N = (v) => Number(v ?? 0); const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '?');
console.log(`===== ${e.SAP_SQL_DATABASE}`);
const H = await Q(`SELECT H.*, U.U_NAME AS WhoName FROM OIQR H WITH (NOLOCK) LEFT JOIN OUSR U WITH (NOLOCK) ON U.USERID=H.UserSign WHERE H.CreateDate>='${since}' ORDER BY H.DocEntry`);
if (!H.length) console.log('no stock postings since that date');
for (const h of H) {
  const L = await Q(`SELECT L.*, I.ItemName AS NameNow, W.OnHand AS StockNow FROM IQR1 L WITH (NOLOCK) LEFT JOIN OITM I WITH (NOLOCK) ON I.ItemCode=L.ItemCode LEFT JOIN OITW W WITH (NOLOCK) ON W.ItemCode=L.ItemCode AND W.WhsCode=L.WhsCode WHERE L.DocEntry=${N(h.DocEntry)}`);
  const d = (x) => N(x.CountQty) - N(x.InWhsQty); const ch = L.filter((x) => d(x)).sort((a, b) => Math.abs(d(b)) - Math.abs(d(a)));
  console.log(`== stock posting ${h.DocNum} | by ${h.WhoName ?? h.UserSign} | created ${day(h.CreateDate)} time ${h.CreateTS ?? h.CreateTime ?? '?'} | posting date ${day(h.DocDate ?? h.PostDate)} | from counting ${[...new Set(L.map((x) => x.BaseEntry))].join(', ')} | warehouses ${[...new Set(L.map((x) => x.WhsCode))].join(', ')}`);
  console.log(`   lines ${L.length} | changed the stock ${ch.length} | units added ${ch.filter((x) => d(x) > 0).reduce((a, x) => a + d(x), 0)} | units removed ${ch.filter((x) => d(x) < 0).reduce((a, x) => a - d(x), 0)}`);
  const rounds = db.prepare('SELECT id FROM rounds WHERE sap_doc_entry IN (SELECT value FROM json_each(?))').all(JSON.stringify([...new Set(L.map((x) => N(x.BaseEntry)))])).map((x) => x.id);
  const app = (x) => rounds.map((r) => [r, db.prepare("SELECT SUM(qty) q FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved' AND type IN ('count','correction')").get(r, x.WhsCode, x.ItemCode).q]).filter((v) => v[1] != null).map((v) => `r${v[0]}=${v[1]}`).join(' ') || 'not counted';
  for (const x of ch.slice(0, 80)) console.log(`   ${x.ItemCode} whs ${x.WhsCode} | before ${N(x.InWhsQty)} -> after ${N(x.CountQty)} | ${d(x) > 0 ? '+' : ''}${d(x)} | app: ${app(x)} | SAP now ${N(x.StockNow)} | ${x.NameNow ?? ''}`);
  if (ch.length > 80) console.log(`   ... ${ch.length - 80} more`);
  if (L[0] && !('CountQty' in L[0] && 'InWhsQty' in L[0])) console.log('columns: ' + Object.keys(L[0]).join(','));
}
await p.close();
