// READ-ONLY: final comparison of a warehouse's counting rounds with SAP. Usage: node count-final.mjs <csv prefix> <warehouses> <counting document numbers, or since:yyyy-mm-dd for all of them>
import { pathToFileURL } from 'node:url'; import path from 'node:path'; import { writeFileSync } from 'node:fs';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const db = new D('data/inventory.db', { readonly: true });
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
const Q = async (q) => (await p.request().query(q)).recordset;
const lines = (id, w) => db.prepare(`SELECT s.item_code i, s.item_name n, s.sap_qty snap, COALESCE(a.approved_qty, c.q) q FROM snapshot_items s LEFT JOIN (SELECT item_code, SUM(qty) q FROM count_actions WHERE round_id=? AND warehouse=? AND status='saved' AND type IN ('count','correction') GROUP BY item_code) c ON c.item_code=s.item_code LEFT JOIN approvals a ON a.round_id=s.round_id AND a.warehouse=s.warehouse AND a.item_code=s.item_code WHERE s.round_id=? AND s.warehouse=?`).all(id, w, id, w);
const rounds = (w) => db.prepare('SELECT r.id, r.name, r.status, r.sap_doc_num doc, r.sap_send_attempted_at att, (SELECT consolidation_id FROM consolidation_rounds x WHERE x.round_id=r.id) cons FROM rounds r JOIN round_warehouses w ON w.round_id=r.id WHERE w.warehouse=? ORDER BY r.id').all(w);
const show = (w) => { const rs = rounds(w); for (const r of rs) { r.l = new Map(lines(r.id, w).map((x) => [x.i, x])); r.n = [...r.l.values()].filter((x) => x.q != null).length;
  const x = db.prepare("SELECT COUNT(*) n, SUM(review_status='pending') p FROM exception_items WHERE round_id=? AND warehouse=? AND cancelled_at IS NULL").get(r.id, w);
  console.log(`round ${r.id} "${r.name}" ${r.status} | items counted ${r.n} | exceptions ${x.n} (not marked checked: ${x.p ?? 0}) | SAP document: ${r.doc ?? (r.att ? 'UNCLEAR SEND' : 'not sent')} | consolidation: ${r.cons ?? 'none'}`); } return rs; };
const [prefix, whs, docs] = process.argv.slice(2);
console.log(`===== ${e.SAP_SQL_DATABASE}`);
const list = docs.startsWith('since:') ? (await Q(`SELECT DocNum FROM OINC WITH (NOLOCK) WHERE CreateDate>='${new Date(docs.slice(6)).toISOString().slice(0, 10).replaceAll('-', '')}' ORDER BY DocEntry`)).map((x) => Number(x.DocNum)) : docs.split(',').map(Number);
if (!list.length) console.log('no counting documents since that date');
for (const n of list) {
  const h = (await Q(`SELECT DocEntry, DocNum, Status, Ref2 FROM OINC WITH (NOLOCK) WHERE DocNum=${n}`))[0];
  if (!h) { console.log(`counting document ${n}: not in this company`); continue; }
  const post = await Q(`SELECT DISTINCT DocEntry FROM IQR1 WITH (NOLOCK) WHERE BaseEntry=${Number(h.DocEntry)} AND BaseType=1470000065`);
  const held = db.prepare('SELECT id FROM rounds WHERE sap_doc_entry=?').all(h.DocEntry).map((x) => x.id);
  console.log(`counting document ${n} (${h.Ref2 ?? '-'}): ${h.Status === 'C' ? 'CLOSED' : 'STILL OPEN'} | stock postings from it: ${post.map((x) => x.DocEntry).join(', ') || 'none'} | rounds still tied to it in the app: ${held.join(', ') || 'none'}`);
}
for (const W of whs.split(',')) {
console.log(`===== warehouse ${W}`); const all = show(W); const unsent = all.filter((r) => r.n && !r.doc && !r.att); const live = unsent.length ? unsent : all.filter((r) => r.n);
if (!unsent.length && live.length) console.log('!! EVERY COUNTED ROUND WAS ALREADY SENT TO SAP - comparing what was counted anyway');
const cid = Math.max(0, ...live.map((r) => r.cons ?? 0)); const R = cid ? live.filter((r) => r.cons === cid) : live; const out = live.filter((r) => !R.includes(r));
console.log(cid ? `using consolidation ${cid}: rounds ${R.map((r) => r.id).join(', ')}${out.length ? ` | NOT IN IT: rounds ${out.map((r) => r.id).join(', ')}` : ' | no counted round is left out'}` : 'no consolidation: using all unsent rounds');
if (cid) { const u = db.prepare('SELECT warehouse w, item_code i FROM consolidation_choices WHERE consolidation_id=?').all(cid).length; console.log(`decisions saved for items counted twice: ${u}`); }
if (R.length) {
  const sap = new Map((await Q(`SELECT W.ItemCode i, I.ItemName n, W.OnHand q FROM OITW W WITH (NOLOCK) JOIN OITM I WITH (NOLOCK) ON I.ItemCode=W.ItemCode WHERE W.WhsCode='${W}' AND I.InvntItem='Y'`)).map((x) => [x.i, x]));
  const pick = new Map(db.prepare("SELECT c.consolidation_id || '|' || c.item_code k, c.source s FROM consolidation_choices c WHERE c.warehouse=?").all(W).map((x) => [x.k, x.s]));
  const keys = new Set([...sap.values()].filter((x) => Number(x.q)).map((x) => x.i)); for (const r of R) for (const x of r.l.values()) if (x.q != null) keys.add(x.i);
  const rows = [...keys].sort().map((i) => { const c = R.filter((r) => r.l.get(i)?.q != null); const s = Number(sap.get(i)?.q ?? 0); const ch = c.map((r) => pick.get(`${r.cons}|${i}`)).find((v) => v && v !== 'sum');
    const one = ch && c.find((r) => String(r.id) === ch); const q = !c.length ? null : one ? one.l.get(i).q : c.reduce((t, r) => t + r.l.get(i).q, 0); const last = c[c.length - 1] ?? R[R.length - 1]; const snap = last.l.get(i)?.snap ?? 0;
    return { i, n: sap.get(i)?.n ?? last.l.get(i)?.n ?? '', per: c.map((r) => `r${r.id}=${r.l.get(i).q}`).join(' '), k: c.length, q, s, d: q == null ? null : q - s, moved: snap !== s ? `SAP was ${snap}` : '' }; });
  const f = (t) => rows.filter(t); const diff = f((x) => x.d); const miss = f((x) => x.q == null);
  console.log(`counted ${f((x) => x.q != null).length} | same as SAP now ${f((x) => x.d === 0).length} | different ${diff.length} | stock in SAP but NOT counted ${miss.length} (${miss.reduce((t, x) => t + x.s, 0)} units) | counted in more than one round ${f((x) => x.k > 1).length}`);
  const pr = (t, l, m) => { console.log(`== ${t}: ${l.length}${l.length > m ? ` (first ${m}, the rest in the file)` : ''}`); l.slice(0, m).forEach((x) => console.log(`   ${x.i}: ${x.per || 'not counted'}${x.k > 1 ? ` total ${x.q}` : ''} | SAP now ${x.s}${x.d ? ` | diff ${x.d > 0 ? '+' : ''}${x.d}` : ''}${x.moved ? ` | ${x.moved} when the round opened` : ''} | ${x.n}`)); };
  pr('counted, different from SAP', diff.sort((a, b) => Math.abs(b.d) - Math.abs(a.d)), 70); pr('counted in more than one round', f((x) => x.k > 1), 40); pr('stock in SAP, not counted', miss.sort((a, b) => b.s - a.s), 25);
  const c = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const file = `${prefix}-whs${W}.csv`; writeFileSync(file, '\ufeff' + ['item,name,rounds,counted,sap_now,diff,note', ...rows.map((x) => [c(x.i), c(x.n), c(x.per), x.q ?? '', x.s, x.d ?? '', c(x.q == null ? 'NOT COUNTED' : x.moved)].join(','))].join('\r\n')); console.log('full list: ' + file);
} else console.log('no unsent rounds with counts');
}
await p.close();
