// READ-ONLY: lines of SAP counting documents whose counted quantity differs from the stock now, next to what the app counted. Usage: node doc-diffs.mjs <document numbers>
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const db = new D('data/inventory.db', { readonly: true });
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
const Q = async (q) => (await p.request().query(q)).recordset;
console.log(`===== ${e.SAP_SQL_DATABASE}`);
for (const n of process.argv[2].split(',').map(Number)) {
  const h = (await Q(`SELECT DocEntry, DocNum, Status, Ref2 FROM OINC WITH (NOLOCK) WHERE DocNum=${n}`))[0];
  if (!h) { console.log(`document ${n}: not in this company`); continue; }
  const post = await Q(`SELECT DISTINCT DocEntry FROM IQR1 WITH (NOLOCK) WHERE BaseEntry=${Number(h.DocEntry)} AND BaseType=1470000065`);
  const L = await Q(`SELECT L.ItemCode i, L.WhsCode w, L.Counted k, L.CountQty c, L.InWhsQty b, L.LineStatus t, I.ItemName n, W.OnHand s FROM INC1 L WITH (NOLOCK) LEFT JOIN OITM I WITH (NOLOCK) ON I.ItemCode=L.ItemCode LEFT JOIN OITW W WITH (NOLOCK) ON W.ItemCode=L.ItemCode AND W.WhsCode=L.WhsCode WHERE L.DocEntry=${Number(h.DocEntry)}`);
  const rounds = db.prepare('SELECT id FROM rounds WHERE sap_doc_entry=?').all(h.DocEntry).map((x) => x.id);
  const app = (i, w) => { const v = rounds.map((r) => [r, db.prepare("SELECT SUM(qty) q FROM count_actions WHERE round_id=? AND warehouse=? AND item_code=? AND status='saved' AND type IN ('count','correction')").get(r, w, i).q]).filter((x) => x[1] != null); return v.length ? v.map((x) => `r${x[0]}=${x[1]}`).join(' ') : 'not counted'; };
  const x = L.filter((l) => l.k !== 'N' && Number(l.c) !== Number(l.s ?? 0)).sort((a, b) => Math.abs(b.c - b.s) - Math.abs(a.c - a.s));
  console.log(`== document ${n} (${h.Ref2 ?? 'made by hand'}) ${h.Status === 'C' ? 'CLOSED' : 'OPEN'} | stock postings: ${post.map((y) => y.DocEntry).join(', ') || 'none'} | lines ${L.length} | marked not counted ${L.filter((l) => l.k === 'N').length} | different from stock now ${x.length}`);
  for (const l of x) console.log(`   ${l.i} whs ${l.w} | document ${Number(l.c)}${Number(l.c) === 0 ? ' (ZERO)' : ''} | SAP now ${Number(l.s ?? 0)} | SAP in the document ${Number(l.b ?? 0)}${rounds.length ? ` | app: ${app(l.i, l.w)}` : ''} | ${l.n ?? ''}`);
}
await p.close();
