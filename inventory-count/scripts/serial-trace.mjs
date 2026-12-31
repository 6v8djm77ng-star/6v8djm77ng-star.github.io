// READ-ONLY: where each serial stands in SAP and in the counting app. Usage: node serial-trace.mjs <serial,serial,...>
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const { loadDotEnv } = await import(pathToFileURL(path.resolve('dist/env.js')).href); loadDotEnv();
const sql = (await import('mssql')).default; const D = (await import('better-sqlite3')).default; const e = process.env;
const db = new D('data/inventory.db', { readonly: true });
const p = await new sql.ConnectionPool({ server: e.SAP_SQL_SERVER, database: e.SAP_SQL_DATABASE, user: e.SAP_SQL_USER, password: e.SAP_SQL_PASSWORD, requestTimeout: 60000, options: { encrypt: e.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true } }).connect();
console.log(`===== ${e.SAP_SQL_DATABASE}: serials`);
for (const sn of (process.argv[2] ?? '').split(',').filter((x) => /^[A-Za-z0-9-]{2,40}$/.test(x))) {
  const rq = p.request(); rq.input('s', sn);
  const rows = (await rq.query(`SELECT N.ItemCode i, N.DistNumber d, N.MnfSerial m, I.ManSerNum ms, I.frozenFor fr, Q.WhsCode w, Q.Quantity q, W.OnHand oh
    FROM OSRN N WITH (NOLOCK) JOIN OITM I WITH (NOLOCK) ON I.ItemCode=N.ItemCode
    LEFT JOIN OSRQ Q WITH (NOLOCK) ON Q.ItemCode=N.ItemCode AND Q.SysNumber=N.SysNumber AND Q.Quantity<>0
    LEFT JOIN OITW W WITH (NOLOCK) ON W.ItemCode=Q.ItemCode AND W.WhsCode=Q.WhsCode
    WHERE N.DistNumber=@s OR N.MnfSerial=@s`)).recordset;
  console.log(`-- ${sn}: ${rows.length ? '' : 'NOT IN THIS COMPANY'}`);
  for (const r of rows) console.log(`   SAP: item ${r.i} | serial number [${r.d}] manufacturer serial [${r.m ?? ''}] | serial-managed ${r.ms} frozen ${r.fr} | ${r.w ? `in whs ${r.w} qty ${r.q} (item stock there ${r.oh})` : 'NOT IN STOCK in any warehouse'}`);
  for (const x of db.prepare('SELECT s.round_id r, r.status st, s.warehouse w, s.item_code i, s.serial d, s.mnf_serial m FROM snapshot_serials s JOIN rounds r ON r.id=s.round_id WHERE s.serial=? COLLATE NOCASE OR s.mnf_serial=? COLLATE NOCASE ORDER BY 1').all(sn, sn))
    console.log(`   app list: round ${x.r} (${x.st}) whs ${x.w} item ${x.i} [${x.d}] [${x.m ?? ''}]`);
  const ids = [...new Set([sn, ...rows.map((r) => r.d), ...rows.map((r) => r.m)].filter(Boolean))]; const q = ids.map(() => '?').join(',');
  for (const x of db.prepare(`SELECT round_id r, warehouse w, item_code i, serial s, type t, status st, created_at c FROM count_actions WHERE serial IN (${q}) ORDER BY c`).all(...ids))
    console.log(`   counted: round ${x.r} whs ${x.w} item ${x.i} [${x.s}] ${x.t} ${x.st} ${x.c}`);
  for (const x of db.prepare(`SELECT round_id r, warehouse w, serial s, code c, review_status rs, cancelled_at ca, created_at t FROM exception_items WHERE serial IN (${q}) OR code IN (${q}) ORDER BY t`).all(...ids, ...ids))
    console.log(`   exception report: round ${x.r} whs ${x.w} [${x.s ?? x.c}] ${x.ca ? 'cancelled' : x.rs} ${x.t}`);
}
await p.close();
