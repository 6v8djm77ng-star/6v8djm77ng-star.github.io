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
  if (L[0] && !('CountQty' in L[0] && 'OnHandBef' in L[0] && 'Quantity' in L[0])) { console.log('UNEXPECTED COLUMNS - no result: ' + Object.keys(L[0]).join(',')); continue; }
  const d = (x) => N(x.CountQty) - N(x.OnHandBef); const abs = (a, b) => Math.abs(d(b)) - Math.abs(d(a)); const ch = L.filter((x) => d(x)).sort(abs);
  const sum = (l, f) => Math.round(l.reduce((a, x) => a + f(x), 0) * 100) / 100;
  const base = [...new Set(L.map((x) => N(x.BaseEntry)))];
  const rounds = db.prepare('SELECT id FROM rounds WHERE sap_doc_entry IN (SELECT value FROM json_each(?))').all(JSON.stringify(base)).map((x) => x.id);
  const q = db.prepare("SELECT SUM(qty) q FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved' AND type IN ('count','correction')");
  const cnt = (x) => rounds.map((r) => q.get(r, x.WhsCode, x.ItemCode).q).filter((v) => v != null);
  const app = (x) => { const c = cnt(x); return c.length ? c.reduce((a, v) => a + v, 0) : null; };
  console.log(`== stock posting ${h.DocNum} | by ${h.WhoName ?? h.UserSign} | created ${day(h.CreateDate)} | posting date ${day(h.DocDate)} | from counting ${base.join(', ')} | rounds ${rounds.join(', ') || 'none'} | warehouses ${[...new Set(L.map((x) => x.WhsCode))].join(', ')}`);
  console.log(`   lines ${L.length} | not changed ${L.length - ch.length} | changed ${ch.length} | units added ${sum(ch.filter((x) => d(x) > 0), d)} | units removed ${-sum(ch.filter((x) => d(x) < 0), d)} | value ${sum(L, (x) => N(x.PostValueL))}`);
  const bad = L.filter((x) => Math.abs(d(x) - N(x.Quantity)) > 0.001); console.log(`   check: lines where SAP's own difference is not count minus before: ${bad.length}${bad[0] ? ' e.g. ' + bad.slice(0, 5).map((x) => `${x.ItemCode} before ${N(x.OnHandBef)} count ${N(x.CountQty)} qty ${N(x.Quantity)}`).join('; ') : ''}`);
  const line = (x) => console.log(`   ${x.ItemCode} | before ${N(x.OnHandBef)} -> ${N(x.CountQty)} | ${d(x) > 0 ? '+' : ''}${d(x)} | app ${app(x) ?? 'not counted'} | SAP now ${N(x.StockNow)} | ${x.NameNow ?? ''}`);
  const pr = (t, l, n) => { console.log(`-- ${t}: ${l.length} lines, ${sum(l, (x) => Math.abs(d(x)))} units${l.length > n ? ` (first ${n})` : ''}`); l.slice(0, n).forEach(line); };
  pr('ZEROED although SAP had stock and the app did not count it', ch.filter((x) => !N(x.CountQty) && app(x) == null), 60);
  pr('zeroed, counted as 0 in the app', ch.filter((x) => !N(x.CountQty) && app(x) != null), 30);
  pr('posted quantity is not the app count', L.filter((x) => app(x) != null && app(x) !== N(x.CountQty)), 30);
  pr('stock value 0 on a changed line', ch.filter((x) => !N(x.PostValueL)), 10);
  pr('biggest increases', ch.filter((x) => d(x) > 0), 15);
  pr('biggest decreases', ch.filter((x) => d(x) < 0), 25);
}
await p.close();
