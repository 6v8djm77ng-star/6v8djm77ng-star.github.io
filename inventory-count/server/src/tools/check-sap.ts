/**
 * READ-ONLY pre-flight check of an instance's SAP settings, before it runs in live mode.
 * Only SELECT queries, plus a Service Layer Login/Logout (opens and closes a session, writes no data).
 *
 *   node dist/tools/check-sap.js                   check this instance's .env
 *   node dist/tools/check-sap.js --list-companies  list SAP companies on the SQL server (dbName, name)
 *   node dist/tools/check-sap.js --discover a,b    companies whose name or db contains a or b, with their warehouses
 *   node dist/tools/check-sap.js --no-sl           skip the Service Layer login
 *   node dist/tools/check-sap.js --missing         list serials that exist in the reference company but not in this one
 *   node dist/tools/check-sap.js --find T12345     look a code up in the reference company (SAP_LOOKUP_DATABASE)
 *   node dist/tools/check-sap.js --posting-schema  show how this company's latest counting + stock posting look in the
 *                                                  Service Layer (GET only), to verify the fields the app posts with
 *
 * Prints OK / WARN / FAIL lines and never prints a password. Exit code 1 when any check fails.
 */
import sql from 'mssql';
import https from 'node:https';
import { loadDotEnv } from '../env.js';

loadDotEnv();
const env = process.env;
const has = (name: string) => process.argv.includes(`--${name}`);

let failed = false;
const ok = (m: string) => console.log(`OK    ${m}`);
const warn = (m: string) => console.log(`WARN  ${m}`);
const fail = (m: string) => {
  failed = true;
  console.log(`FAIL  ${m}`);
};

function warehouseCodes(): string[] {
  return (env.WAREHOUSES ?? '')
    .split(',')
    .map((p) => (p.split(':')[0] ?? '').trim())
    .filter(Boolean);
}

async function connect(database: string) {
  return new sql.ConnectionPool({
    server: env.SAP_SQL_SERVER!,
    database,
    user: env.SAP_SQL_USER!,
    password: env.SAP_SQL_PASSWORD!,
    options: { encrypt: env.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true },
    requestTimeout: 30000,
  }).connect();
}

async function listCompanies() {
  const pool = await connect('master');
  try {
    // READ-ONLY: SAP's company registry
    const r = await pool.request().query('SELECT dbName, cmpName FROM [SBO-COMMON].dbo.SRGC ORDER BY dbName');
    for (const row of r.recordset) console.log(`${String(row.dbName).padEnd(24)} ${row.cmpName}`);
  } finally {
    await pool.close();
  }
}

/** READ-ONLY: find a company by part of its name or db name, and list its warehouses with stock, for a new instance. */
async function discover(parts: string[]) {
  const master = await connect('master');
  let companies: { dbName: string; cmpName: string }[];
  try {
    try {
      // READ-ONLY: SAP's own company list
      companies = (await master.request().query('SELECT dbName, cmpName FROM [SBO-COMMON].dbo.SRGC ORDER BY dbName')).recordset;
    } catch (e) {
      // The SQL login may not see SBO-COMMON. Fall back to the databases it can open that hold an SAP company (OADM).
      warn(`SBO-COMMON not readable (${e instanceof Error ? e.message : e}) – scanning databases this login can open`);
      // READ-ONLY: database names visible to this login, and whether it can open each one
      const dbs = (await master.request().query(
        "SELECT name, HAS_DBACCESS(name) AS acc FROM sys.databases WHERE database_id > 4 AND state_desc = 'ONLINE' ORDER BY name",
      )).recordset as { name: string; acc: number }[];
      companies = [];
      for (const d of dbs) {
        const db = String(d.name).replace(/[^A-Za-z0-9_-]/g, '');
        if (d.acc !== 1) { companies.push({ dbName: db, cmpName: '(no access for this SQL login)' }); continue; }
        try {
          // READ-ONLY: company name, if this database is an SAP company
          const r = await master.request().query(`SELECT TOP 1 CompnyName FROM [${db}].dbo.OADM`);
          companies.push({ dbName: db, cmpName: String(r.recordset[0]?.CompnyName ?? '') });
        } catch {
          /* not an SAP company database */
        }
      }
    }
  } finally {
    await master.close();
  }
  const hits = companies.filter((c) => parts.some((p) => `${c.dbName} ${c.cmpName}`.toLowerCase().includes(p.toLowerCase())));
  if (!hits.length) {
    fail(`no SAP company matches ${parts.join(' / ')} – all companies:`);
    for (const c of companies) console.log(`      ${String(c.dbName).padEnd(24)} ${c.cmpName}`);
    return;
  }
  for (const c of hits) {
    if (c.cmpName === '(no access for this SQL login)') {
      warn(`${c.dbName}: the SQL login has no access to this database – grant it read access (db_datareader) to continue`);
      continue;
    }
    const db = String(c.dbName).replace(/[^A-Za-z0-9_]/g, '');
    console.log('');
    ok(`company ${db} "${c.cmpName}"`);
    const pool = await connect(db);
    try {
      // READ-ONLY: warehouses and how many items have stock in each
      const r = await pool.request().query(`
        SELECT W.WhsCode, W.WhsName, W.Inactive,
               (SELECT COUNT(*) FROM OITW S WHERE S.WhsCode = W.WhsCode AND S.OnHand <> 0) AS items
          FROM OWHS W ORDER BY W.WhsCode`);
      for (const w of r.recordset) console.log(`      ${String(w.WhsCode).padEnd(8)} ${String(w.items).padStart(6)} items  ${w.Inactive === 'Y' ? '(inactive) ' : ''}${w.WhsName}`);
      const withStock = r.recordset.filter((w) => w.items > 0 && w.Inactive !== 'Y').map((w) => w.WhsCode);
      console.log(`      warehouses with stock: ${withStock.join(',') || '(none)'}`);
    } catch (e) {
      warn(`${db}: ${e instanceof Error ? e.message : e}`);
    } finally {
      await pool.close();
    }
  }
}

async function checkLookup() {
  const db = env.SAP_LOOKUP_DATABASE!;
  const pool = await connect(db);
  try {
    // READ-ONLY
    const r = (await pool.request().query('SELECT (SELECT TOP 1 CompnyName FROM OADM) AS company, (SELECT COUNT(*) FROM OSRN) AS serials')).recordset[0];
    ok(`reference company ${db} ("${r.company}") readable – ${r.serials} serials`);
    if (has('missing')) {
      // READ-ONLY, both companies on the same SQL server: units known in TEST but missing in the counted company.
      const own = (env.SAP_SQL_DATABASE ?? '').replace(/[^A-Za-z0-9_]/g, '');
      const m = await pool.request().query(`
        SELECT TOP 25 T.ItemCode, I.ItemName, T.MnfSerial, T.DistNumber,
               CASE WHEN EXISTS (SELECT 1 FROM [${own}].dbo.OITM P WHERE P.ItemCode = T.ItemCode) THEN 'yes' ELSE 'no' END AS ItemInOwn
          FROM OSRN T JOIN OITM I ON I.ItemCode = T.ItemCode
         WHERE NOT EXISTS (SELECT 1 FROM [${own}].dbo.OSRN P WHERE P.DistNumber = T.DistNumber AND P.ItemCode = T.ItemCode)
         ORDER BY T.AbsEntry DESC`);
      console.log(`      serials in ${db} missing in ${own} (newest 25): serial | mnf serial | item | item exists in ${own}`);
      for (const r of m.recordset) console.log(`      ${r.DistNumber} | ${r.MnfSerial ?? ''} | ${r.ItemCode} | ${r.ItemInOwn}`);
    }
    const code = process.argv[process.argv.indexOf('--find') + 1];
    if (has('find') && code) {
      const req = pool.request();
      req.input('c', sql.NVarChar(64), code);
      const f = (
        await req.query(`SELECT TOP 1 S.ItemCode, I.ItemName, S.MnfSerial, S.DistNumber FROM OSRN S JOIN OITM I ON I.ItemCode=S.ItemCode
                         WHERE S.DistNumber=@c OR S.MnfSerial=@c`)
      ).recordset[0];
      if (f) ok(`found ${code} in ${db}: ${f.ItemCode} "${f.ItemName}" (serial ${f.DistNumber}, mnf ${f.MnfSerial ?? ''})`);
      else warn(`${code} not found as a serial in ${db}`);
    }
  } finally {
    await pool.close();
  }
}

async function checkSql() {
  const db = env.SAP_SQL_DATABASE!;
  const pool = await connect(db);
  try {
    // READ-ONLY
    const who = (
      await pool.request().query(`SELECT DB_NAME() AS db, (SELECT TOP 1 CompnyName FROM OADM) AS company,
        IS_ROLEMEMBER('db_owner') AS isOwner, IS_ROLEMEMBER('db_datawriter') AS isWriter, IS_SRVROLEMEMBER('sysadmin') AS isSa`)
    ).recordset[0];
    ok(`SQL: connected to ${who.db} – SAP company "${who.company}"`);
    if (who.isOwner || who.isWriter || who.isSa) {
      warn('SQL: this login can WRITE to the company DB. The app only reads, but a db_datareader login is safer.');
    } else ok('SQL: login is read-only');

    const whs = (await pool.request().query('SELECT WhsCode, WhsName FROM OWHS WITH (NOLOCK)')).recordset as { WhsCode: string; WhsName: string }[];
    const counts = new Map<string, number>(
      (
        await pool.request().query('SELECT WhsCode, COUNT(*) AS n FROM OITW WITH (NOLOCK) WHERE OnHand <> 0 GROUP BY WhsCode')
      ).recordset.map((r: { WhsCode: string; n: number }) => [String(r.WhsCode), Number(r.n)]),
    );
    const wanted = warehouseCodes();
    if (wanted.length === 0) {
      fail('WAREHOUSES is empty. Warehouses in this company (code, items in stock, name):');
      for (const w of whs) console.log(`        ${String(w.WhsCode).padEnd(8)} ${String(counts.get(w.WhsCode) ?? 0).padStart(6)}  ${w.WhsName}`);
    }
    for (const code of wanted) {
      const w = whs.find((x) => x.WhsCode === code);
      if (!w) fail(`warehouse ${code} does not exist in ${db}`);
      else ok(`warehouse ${code} "${w.WhsName}" – ${counts.get(code) ?? 0} items in stock`);
    }
  } finally {
    await pool.close();
  }
}

function slCall(method: string, path: string, body?: unknown, cookie?: string) {
  const url = new URL(env.SL_URL!.replace(/\/$/, '') + path);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const agent = new https.Agent({ rejectUnauthorized: env.SL_TLS_VERIFY !== 'false' });
  return new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        agent,
        timeout: 20000,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: data,
            cookie: (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; '),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function checkServiceLayer() {
  const login = await slCall('POST', '/Login', { CompanyDB: env.SL_COMPANY_DB, UserName: env.SL_USER, Password: env.SL_PASSWORD });
  if (login.status >= 400) {
    let msg = '';
    try {
      msg = JSON.parse(login.body)?.error?.message?.value ?? '';
    } catch {
      /* not JSON */
    }
    fail(`Service Layer: login to ${env.SL_COMPANY_DB} as ${env.SL_USER} refused (${login.status}) ${msg}`);
    return;
  }
  ok(`Service Layer: login to ${env.SL_COMPANY_DB} as ${env.SL_USER} works`);
  await slCall('POST', '/Logout', undefined, login.cookie).catch(() => undefined);
}

/** GET-only: field names and sample values of the latest counting and stock posting, to verify createInventoryPosting. */
async function postingSchema() {
  const login = await slCall('POST', '/Login', { CompanyDB: env.SL_COMPANY_DB, UserName: env.SL_USER, Password: env.SL_PASSWORD });
  if (login.status >= 400) return fail(`Service Layer: login refused (${login.status})`);
  const show = (v: unknown) => (v === null || v === undefined || v === '' ? '' : String(v).slice(0, 40));
  try {
    for (const [label, path, linesKey] of [
      ['counting', '/InventoryCountings', 'InventoryCountingLines'],
      ['stock posting', '/InventoryPostings', 'InventoryPostingLines'],
    ] as const) {
      const r = await slCall('GET', `${path}?$top=1&$orderby=DocumentEntry desc`, undefined, login.cookie);
      if (r.status >= 400) {
        fail(`${label}: GET ${path} refused (${r.status})`);
        continue;
      }
      const doc = (JSON.parse(r.body).value ?? [])[0] as Record<string, unknown> | undefined;
      if (!doc) {
        warn(`${label}: no documents in ${env.SL_COMPANY_DB} yet`);
        continue;
      }
      ok(`${label}: latest is DocumentEntry ${doc.DocumentEntry} / DocumentNumber ${doc.DocumentNumber} (${show(doc.CountDate)})`);
      const head = Object.keys(doc).filter((k) => !Array.isArray(doc[k]));
      console.log(`      header fields: ${head.join(', ')}`);
      const lines = (doc[linesKey] as Record<string, unknown>[] | undefined) ?? [];
      const line = lines[0];
      if (!line) {
        warn(`${label}: ${linesKey} is empty`);
        continue;
      }
      console.log(`      ${lines.length} lines; line fields with values:`);
      for (const k of Object.keys(line)) {
        const v = line[k];
        if (Array.isArray(v)) console.log(`        ${k}: [${v.length}] ${v[0] ? Object.keys(v[0] as object).join(', ') : ''}`);
        else if (show(v)) console.log(`        ${k} = ${show(v)}`);
      }
      for (const k of ['BaseType', 'BaseEntry', 'BaseLine', 'CountedQuantity', 'WarehouseCode']) {
        if (label === 'stock posting' && !(k in line)) warn(`stock posting line has no field ${k}: the app's posting would be refused`);
      }
    }
  } finally {
    await slCall('POST', '/Logout', undefined, login.cookie).catch(() => undefined);
  }
}

async function main() {
  const needSql = ['SAP_SQL_SERVER', 'SAP_SQL_USER', 'SAP_SQL_PASSWORD'].filter((k) => !env[k]);
  if (needSql.length) {
    fail(`missing in .env: ${needSql.join(', ')}`);
    return;
  }
  if (has('list-companies')) return listCompanies();
  if (has('discover')) {
    const v = process.argv[process.argv.indexOf('--discover') + 1] ?? '';
    return discover(v.split(',').map((s) => s.trim()).filter(Boolean));
  }
  if (has('posting-schema')) return postingSchema();

  const need = ['SAP_SQL_DATABASE', ...(has('no-sl') ? [] : ['SL_URL', 'SL_COMPANY_DB', 'SL_USER', 'SL_PASSWORD'])].filter((k) => !env[k]);
  if (need.length) fail(`missing in .env: ${need.join(', ')}`);
  if (!env.COMPANY_NAME) warn('COMPANY_NAME is empty: the screen will not show which company this is');
  if (env.SL_COMPANY_DB && env.SAP_SQL_DATABASE && env.SL_COMPANY_DB.toLowerCase() !== env.SAP_SQL_DATABASE.toLowerCase()) {
    fail(`SAP_SQL_DATABASE (${env.SAP_SQL_DATABASE}) and SL_COMPANY_DB (${env.SL_COMPANY_DB}) differ: reads and writes would hit different companies`);
  }
  if (env.SAP_SQL_DATABASE) await checkSql().catch((e) => fail(`SQL: ${e instanceof Error ? e.message : e}`));
  if (env.SAP_LOOKUP_DATABASE) await checkLookup().catch((e) => warn(`reference company ${env.SAP_LOOKUP_DATABASE}: ${e instanceof Error ? e.message : e}`));
  else warn('SAP_LOOKUP_DATABASE is empty: unknown units will not get a description from TEST');
  if (env.SAP_ALLOW_ITEM_CREATE === 'true') warn('SAP_ALLOW_ITEM_CREATE=true: managers can create item masters in SAP from TEST');
  else ok('item creation in SAP is off (SAP_ALLOW_ITEM_CREATE)');
  if (!has('no-sl') && env.SL_URL && env.SL_USER && env.SL_PASSWORD) {
    await checkServiceLayer().catch((e) => fail(`Service Layer at ${env.SL_URL}: ${e instanceof Error ? e.message : e}`));
  }
}

main()
  .catch((e) => fail(e instanceof Error ? e.message : String(e)))
  .finally(() => {
    console.log(failed ? 'RESULT: FAIL' : 'RESULT: OK');
    process.exit(failed ? 1 : 0);
  });
