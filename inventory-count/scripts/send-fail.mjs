// READ-ONLY: why a send to SAP failed. Usage: node send-fail.mjs <warehouse> <item codes to look at>
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const db = new D('data/inventory.db', { readonly: true }); const [W, items = ''] = process.argv.slice(2);
if (!/^\w{1,8}$/.test(W) || !/^[\w,]*$/.test(items)) throw new Error('bad arguments');
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
const Q = async (q) => (await p.request().query(q)).recordset;
console.log(`===== ${e.SAP_SQL_DATABASE}`);
console.log('== last failed sends recorded by the app');
const f = db.prepare("SELECT * FROM audit_log WHERE action LIKE '%sap_send_failed' ORDER BY id DESC LIMIT 5").all();
for (const x of f) console.log('   ' + JSON.stringify(x).slice(0, 900));
if (!f.length) console.log('   none');
console.log(`== rounds of warehouse ${W}`);
const R = db.prepare('SELECT r.id, r.name, r.status, r.sap_doc_num doc, r.sap_send_attempted_at att, (SELECT consolidation_id FROM consolidation_rounds x WHERE x.round_id=r.id) cons, (SELECT COUNT(DISTINCT item_code) FROM count_actions c WHERE c.round_id=r.id AND c.warehouse=w.warehouse AND c.status=\'saved\') n FROM rounds r JOIN round_warehouses w ON w.round_id=r.id WHERE w.warehouse=? ORDER BY r.id').all(W);
for (const r of R) console.log(`   round ${r.id} "${r.name}" ${r.status} | items ${r.n} | SAP document ${r.doc ?? 'not sent'} | consolidation ${r.cons ?? 'none'}`);
const mine = new Set(db.prepare("SELECT DISTINCT item_code i FROM count_actions WHERE warehouse=? AND status='saved'").all(W).map((x) => x.i));
console.log(`== OPEN counting documents in SAP that hold warehouse ${W}`);
const L = await Q(`SELECT H.DocNum d, H.CreateDate c, H.Ref2 r, L.ItemCode i, L.LineStatus t FROM OINC H WITH (NOLOCK) JOIN INC1 L WITH (NOLOCK) ON L.DocEntry=H.DocEntry WHERE H.Status='O' AND L.WhsCode='${W}'`);
const docs = new Map(); for (const x of L) { if (!docs.has(x.d)) docs.set(x.d, []); docs.get(x.d).push(x); }
for (const [d, l] of docs) { const open = l.filter((x) => x.t !== 'C'); const hit = open.filter((x) => mine.has(x.i)); console.log(`   document ${d} (${l[0].r ?? 'made by hand'}) created ${new Date(l[0].c).toISOString().slice(0, 10)} | lines ${l.length}, open ${open.length} | of them counted in the app: ${hit.length}${hit.length ? ' - ' + hit.slice(0, 20).map((x) => x.i).join(', ') : ''}`); }
if (!docs.size) console.log('   none');
console.log('== documents sent from the app for a consolidation');
for (const x of await Q("SELECT DocNum d, Status s, Ref2 r, CreateDate c FROM OINC WITH (NOLOCK) WHERE Ref2 LIKE 'IC#C%' ORDER BY DocEntry")) console.log(`   ${x.d} ${x.r} ${x.s === 'C' ? 'CLOSED' : 'OPEN'} ${new Date(x.c).toISOString().slice(0, 10)}`);
for (const i of items.split(',').filter(Boolean)) {
  const it = (await Q(`SELECT ItemName n, InvntItem v, frozenFor z FROM OITM WITH (NOLOCK) WHERE ItemCode='${i}'`))[0];
  if (!it) { console.log(`== item ${i}: not in this company`); continue; }
  const s = await Q(`SELECT WhsCode w, OnHand q FROM OITW WITH (NOLOCK) WHERE ItemCode='${i}' ORDER BY WhsCode`);
  console.log(`== item ${i} ${it.n} | stock item ${it.v} | frozen ${it.z} | defined in warehouses ${s.map((x) => x.w).join(', ') || 'none'} | stock ${s.filter((x) => Number(x.q)).map((x) => `${x.w}=${Number(x.q)}`).join(', ') || 'none'}`);
  for (const r of db.prepare('SELECT r.id, r.status, s.warehouse w FROM snapshot_items s JOIN rounds r ON r.id=s.round_id WHERE s.item_code=?').all(i)) console.log(`   in the app list of round ${r.id} (${r.status}) warehouse ${r.w}`);
  for (const r of db.prepare("SELECT round_id r, warehouse w, SUM(qty) q FROM count_actions WHERE item_code=? AND status='saved' AND type IN ('count','correction') GROUP BY round_id, warehouse").all(i)) console.log(`   counted in round ${r.r} warehouse ${r.w}: ${r.q}`);
}
await p.close();
