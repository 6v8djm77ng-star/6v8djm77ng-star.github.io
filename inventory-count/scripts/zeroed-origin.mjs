// READ-ONLY: where the stock came from that a stock posting set to zero without a count, and whether it ever left the warehouse.
// Usage: node zeroed-origin.mjs <posting number> <how many items to detail>
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const [P, TOP = '10'] = process.argv.slice(2); if (!/^\d+$/.test(P ?? '') || !/^\d{1,3}$/.test(TOP)) throw new Error('bad arguments');
const db = new D('data/inventory.db', { readonly: true });
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
const Q = async (q) => (await p.request().query(q)).recordset; const N = (v) => Number(v ?? 0); const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '?'); const s = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const T = { 13: 'invoice', 14: 'credit note', 15: 'delivery', 16: 'return', 18: 'purchase invoice', 19: 'purchase credit', 20: 'goods receipt PO', 21: 'goods return', 59: 'goods receipt', 60: 'goods issue', 67: 'transfer', 69: 'landed costs', 162: 'revaluation', 10000071: 'stock posting', 310000001: 'opening balance' };
const lines = await Q(`SELECT L.ItemCode i, L.WhsCode w, L.OnHandBef b, L.CountQty c, L.BaseEntry e, I.ItemName n FROM OIQR H WITH (NOLOCK) JOIN IQR1 L WITH (NOLOCK) ON L.DocEntry=H.DocEntry LEFT JOIN OITM I WITH (NOLOCK) ON I.ItemCode=L.ItemCode WHERE H.DocNum=${P}`);
const R = db.prepare('SELECT id FROM rounds WHERE sap_doc_entry IN (SELECT value FROM json_each(?))').all(JSON.stringify([...new Set(lines.map((x) => N(x.e)))])).map((x) => x.id);
const cq = db.prepare("SELECT SUM(qty) q FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved' AND type IN ('count','correction')");
const Z = lines.filter((x) => !N(x.c) && N(x.b) > 0 && !R.some((r) => cq.get(r, x.w, x.i).q != null)).map((x) => ({ ...x, b: N(x.b) })).sort((a, b) => b.b - a.b);
const key = (i, w) => `${i}\u0000${w}`; const M = new Map(Z.map((x) => [key(x.i, x.w), []]));
const mv = await Q(`SELECT N.ItemCode i, N.Warehouse w, N.TransNum t, N.TransType y, N.CreatedBy e, N.BASE_REF r, N.DocDate d, N.InQty a, N.OutQty o, N.CardName k, N.Comments c, U.U_NAME u FROM OINM N WITH (NOLOCK) LEFT JOIN OUSR U WITH (NOLOCK) ON U.USERID=N.UserSign WHERE (N.InQty<>0 OR N.OutQty<>0) AND EXISTS (SELECT 1 FROM OIQR H WITH (NOLOCK) JOIN IQR1 L WITH (NOLOCK) ON L.DocEntry=H.DocEntry WHERE H.DocNum=${P} AND L.CountQty=0 AND L.ItemCode=N.ItemCode AND L.WhsCode=N.Warehouse) ORDER BY N.TransNum`);
for (const x of mv) if (!(N(x.y) === 10000071 && s(x.r) === P)) M.get(key(x.i, x.w))?.push({ ...x, v: N(x.a) - N(x.o), y: N(x.y) });
const te = [...new Set(mv.filter((x) => N(x.y) === 67).map((x) => N(x.e)))]; const tr = new Map();
for (let k = 0; k < te.length; k += 500) for (const x of await Q(`SELECT DocEntry e, ItemCode i, FromWhsCod f, WhsCode w FROM WTR1 WITH (NOLOCK) WHERE DocEntry IN (${te.slice(k, k + 500).join(',')})`)) tr.set(`${x.e}|${x.i}`, `${x.f}->${x.w}`);
const how = (m) => `${T[m.y] ?? 'type ' + m.y} ${s(m.r)}${m.y === 67 ? ' ' + (tr.get(`${m.e}|${m.i}`) ?? '') : ''}`;
const docs = new Map(); const g = { never: [], left: [], none: [] }; let off = 0;
for (const x of Z) {
  x.m = M.get(key(x.i, x.w)); if (Math.abs(x.m.reduce((a, m) => a + m.v, 0) - x.b) > 1e-6) off++;
  // a movement and its cancellation in the same quantity still count as "left"; only pure receipts are "never"
  (!x.m.length ? g.none : x.m.some((m) => m.v < 0) ? g.left : g.never).push(x);
  let rest = x.b; for (const m of [...x.m].reverse()) { if (rest <= 0) break; if (m.v <= 0) continue; const u = Math.min(rest, m.v); rest -= u; const k = how(m); const o = docs.get(k) ?? { k, d: m.d, u: 0, n: new Set(), who: s(m.u), c: s(m.k) || s(m.c) }; o.u += u; o.n.add(x.i); docs.set(k, o); }
}
const sum = (l) => l.reduce((a, x) => a + x.b, 0);
console.log(`===== ${e.SAP_SQL_DATABASE} stock posting ${P}: ${Z.length} items zeroed without a count, ${sum(Z)} units`);
console.log(`came in and NOTHING ever left the warehouse in SAP: ${g.never.length} items, ${sum(g.never)} units`);
console.log(`some movement out before: ${g.left.length} items, ${sum(g.left)} units`);
if (g.none.length) console.log(`no movement found: ${g.none.length} items, ${sum(g.none)} units`);
console.log(`check: items whose movements do not add up to the stock before the posting: ${off}`);
const l = [...docs.values()].sort((a, b) => b.u - a.u);
console.log(`== documents that brought this stock in (newest receipts first): ${l.length}${l.length > 15 ? ', largest 15' : ''}`);
for (const o of l.slice(0, 15)) console.log(`   ${day(o.d)} ${o.k} | ${o.n.size} items, ${o.u} units | by ${o.who} | ${o.c.slice(0, 70)}`);
console.log(`== the ${Math.min(N(TOP), Z.length)} largest items, last 6 movements each`);
for (const x of Z.slice(0, N(TOP))) { console.log(`-- ${x.i} | ${x.b} units | movements ${x.m.length} | ${x.n ?? ''}`); for (const m of x.m.slice(-6)) console.log(`   ${day(m.d)} ${how(m)} ${m.v > 0 ? '+' : ''}${m.v} | ${s(m.u)}`); }
await p.close(); console.log('DONE (SAP and the app were only read)');
