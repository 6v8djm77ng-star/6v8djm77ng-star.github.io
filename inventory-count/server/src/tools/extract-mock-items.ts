/**
 * READ-ONLY extract of real items from SAP B1 into the demo-mode items file.
 * Only SELECT queries; nothing in SAP is changed.
 *
 *   node dist/tools/extract-mock-items.js --list-groups
 *   node dist/tools/extract-mock-items.js --groups 105,112
 *   node dist/tools/extract-mock-items.js --all
 *
 * Connection: SAP_SQL_SERVER / SAP_SQL_DATABASE / SAP_SQL_USER / SAP_SQL_PASSWORD (from server/.env or environment).
 * Options: --warehouses 15,151   --out ./data/mock-items.json
 */
import sql from 'mssql';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { groupSerials, serialsQuery } from '../sap/serials-sql.js';
import { loadDotEnv } from '../env.js';

loadDotEnv();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

const warehouses = (arg('warehouses') ?? '15,151').split(',').map((w) => w.trim()).filter(Boolean);
const out = resolve(arg('out') ?? process.env.MOCK_DATA_PATH ?? './data/mock-items.json');
const groups = (arg('groups') ?? '').split(',').map((g) => Number(g.trim())).filter((g) => Number.isInteger(g) && g > 0);

const need = ['SAP_SQL_SERVER', 'SAP_SQL_DATABASE', 'SAP_SQL_USER', 'SAP_SQL_PASSWORD'].filter((k) => !process.env[k]);
if (need.length) {
  console.error(`Missing ${need.join(', ')} (put them in server/.env). SAP_MODE can stay "mock".`);
  process.exit(2);
}
if (!has('list-groups') && !has('all') && groups.length === 0) {
  console.error('Choose items: --list-groups to see item groups, then --groups <codes> (or --all).');
  process.exit(2);
}

const pool = await new sql.ConnectionPool({
  server: process.env.SAP_SQL_SERVER!,
  database: process.env.SAP_SQL_DATABASE!,
  user: process.env.SAP_SQL_USER!,
  password: process.env.SAP_SQL_PASSWORD!,
  options: { encrypt: process.env.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true },
  requestTimeout: 120000,
}).connect();

try {
  const req = pool.request();
  const whList = warehouses.map((w, i) => (req.input(`w${i}`, sql.NVarChar(8), w), `@w${i}`)).join(',');

  if (has('list-groups')) {
    // READ-ONLY
    const r = await req.query(`
      SELECT G.ItmsGrpCod AS code, G.ItmsGrpNam AS name, W.WhsCode AS wh,
             COUNT(*) AS items, SUM(CASE WHEN W.OnHand > 0 THEN 1 ELSE 0 END) AS withStock
      FROM OITW W WITH (NOLOCK)
      JOIN OITM I WITH (NOLOCK) ON I.ItemCode = W.ItemCode
      JOIN OITB G WITH (NOLOCK) ON G.ItmsGrpCod = I.ItmsGrpCod
      WHERE W.WhsCode IN (${whList}) AND I.InvntItem = 'Y'
      GROUP BY G.ItmsGrpCod, G.ItmsGrpNam, W.WhsCode
      HAVING SUM(CASE WHEN W.OnHand > 0 THEN 1 ELSE 0 END) > 0
      ORDER BY G.ItmsGrpNam, W.WhsCode`);
    console.table(r.recordset);
    console.log('Next: node dist/tools/extract-mock-items.js --groups <code,code>');
  } else {
    const grpFilter = groups.length ? `AND I.ItmsGrpCod IN (${groups.map((g, i) => (req.input(`g${i}`, sql.Int, g), `@g${i}`)).join(',')})` : '';
    // READ-ONLY
    const r = await req.query(`
      SELECT W.WhsCode, I.ItemCode, I.ItemName, I.CodeBars, W.OnHand
      FROM OITW W WITH (NOLOCK)
      JOIN OITM I WITH (NOLOCK) ON I.ItemCode = W.ItemCode
      WHERE W.WhsCode IN (${whList}) AND I.InvntItem = 'Y' ${grpFilter}
        AND (W.OnHand <> 0 OR I.frozenFor = 'N');

      SELECT DISTINCT B.ItemCode, B.BcdCode
      FROM OBCD B WITH (NOLOCK)
      JOIN OITW W WITH (NOLOCK) ON W.ItemCode = B.ItemCode
      JOIN OITM I WITH (NOLOCK) ON I.ItemCode = B.ItemCode
      WHERE W.WhsCode IN (${whList}) ${grpFilter};`);
    const sets = r.recordsets as unknown as Record<string, unknown>[][];
    const extra = new Map<string, Set<string>>();
    for (const b of sets[1] ?? []) {
      const k = String(b.ItemCode);
      if (!extra.has(k)) extra.set(k, new Set());
      if (b.BcdCode) extra.get(k)!.add(String(b.BcdCode).trim());
    }
    // READ-ONLY: serials of serial-managed items (warehouse 3)
    const serials = groupSerials((await req.query(serialsQuery(whList, grpFilter))).recordset);
    const items = (sets[0] ?? []).map((x) => {
      const code = String(x.ItemCode);
      const ser = serials.get(`${String(x.WhsCode)}|${code}`);
      const bc = new Set(extra.get(code) ?? []);
      if (x.CodeBars) bc.add(String(x.CodeBars).trim());
      return {
        warehouse: String(x.WhsCode),
        itemCode: code,
        itemName: String(x.ItemName ?? '').trim(),
        barcodes: [...bc].filter(Boolean),
        onHand: Number(x.OnHand ?? 0),
        ...(ser?.length ? { serials: ser } : {}),
      };
    });
    const serialCount = items.reduce((t, i) => t + (i.serials?.length ?? 0), 0);
    if (items.length === 0) throw new Error('No items matched. Check --groups / --warehouses.');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ extractedAt: new Date().toISOString(), warehouses, groups, items }, null, 1), 'utf8');

    const perWh = warehouses.map((w) => `${w}: ${items.filter((i) => i.warehouse === w).length}`).join(', ');
    const longest = [...new Map(items.map((i) => [i.itemCode, i])).values()].sort((a, b) => b.itemName.length - a.itemName.length).slice(0, 5);
    console.log(`Wrote ${items.length} rows (${perWh}), ${serialCount} serial numbers, to ${out}`);
    console.log('Longest descriptions:');
    longest.forEach((i) => console.log(`  ${i.itemName.length} chars  ${i.itemCode}  ${i.itemName}`));
    console.log('Restart the server, then open a NEW round: the snapshot is taken when a round opens.');
  }
} finally {
  await pool.close();
}
