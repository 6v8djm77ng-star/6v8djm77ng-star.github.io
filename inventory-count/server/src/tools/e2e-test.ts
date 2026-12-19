/**
 * End-to-end trial of the whole counting process through the HTTP API, as real users would do it.
 * Meant for the TEST instance only (TEST_OIG). It refuses to run against any other SAP company.
 *
 *   node dist/tools/e2e-test.js count              stage 1: users, round, counting, mistakes, review, close.
 *                                                  Writes NOTHING to SAP (SQL reads only).
 *   node dist/tools/e2e-test.js sap --confirm-test-oig
 *                                                  stage 2: send to SAP + stock posting IN TEST_OIG, then a
 *                                                  read-only check that SAP stock equals the approved counts.
 *   node dist/tools/e2e-test.js verify             read-only re-check of SAP stock after stage 2.
 *
 * Reads this instance's .env (port, admin PIN, SAP settings). Prints PASS / FAIL lines, never a password or PIN.
 * State between the stages: logs/e2e-state.json (test users' PINs live only there, on the server).
 */
import { randomUUID, randomInt } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import sql from 'mssql';
import { loadDotEnv } from '../env.js';
import { openDatabase } from '../db/database.js';
import { UserService } from '../domain/users.js';

loadDotEnv();
const env = process.env;
const stage = process.argv[2] ?? '';
const flag = (n: string) => process.argv.includes(`--${n}`);
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
// Always this instance's own port: never a --url, so the trial cannot be pointed at another company's instance.
if (!env.PORT) {
  console.log('STOP  PORT missing in .env. Nothing was done.');
  process.exit(2);
}
const BASE = `http://127.0.0.1:${env.PORT}`;
const TRIAL_PREFIX = 'בדיקת קצה לקצה';
const STATE = 'logs/e2e-state.json';
const LIVE = env.SAP_MODE === 'live';
const TEST_DB = 'TEST_OIG';

// ---------------------------------------------------------------- report
let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`FAIL  ${name}${detail ? '  -> ' + detail : ''}`);
  }
}
const section = (t: string) => console.log(`\n== ${t}`);

// ---------------------------------------------------------------- safety
function assertTestCompany() {
  if (!LIVE) return; // mock mode: nothing reaches SAP
  const dbs = [env.SAP_SQL_DATABASE, env.SL_COMPANY_DB];
  if (dbs.some((d) => (d ?? '').trim().toUpperCase() !== TEST_DB)) {
    console.log(`STOP  this instance is not set to ${TEST_DB} (SAP_SQL_DATABASE / SL_COMPANY_DB). Nothing was done.`);
    process.exit(2);
  }
}

/**
 * The server this driver talks to must itself be the TEST_OIG instance (review 19.12): checked through the API,
 * not just this folder's .env. In mock mode the server must be in mock mode.
 */
async function assertServerIsTest(manager: Client) {
  const health = await new Client('x').get('/api/health');
  const meta = await manager.get('/api/meta');
  if (!LIVE) {
    if (health.body?.sapMode !== 'mock') stop('this folder is in mock mode but the server on this port is not');
    return;
  }
  const dbs = meta.body?.sapDatabases ?? {};
  if (health.body?.sapMode !== 'live' || String(dbs.sql).toUpperCase() !== TEST_DB || String(dbs.serviceLayer).toUpperCase() !== TEST_DB) {
    stop(`the server on port ${env.PORT} is not the ${TEST_DB} instance (it reports ${JSON.stringify(dbs)})`);
  }
}
function stop(why: string): never {
  console.log(`STOP  ${why}. Nothing more was done.`);
  process.exit(2);
}

/** Trial users are set on the server itself (like set-pin.js): the screens refuse resetting Maly or Moti, on purpose. */
async function setTrialUsers(people: { username: string; displayName: string; role: 'manager' | 'counter' }[]) {
  const db = openDatabase(resolve(env.DB_PATH ?? './data/inventory.db'));
  const posters = (env.SAP_POSTERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const admins = (env.USER_ADMINS ?? 'admin,moti').split(',').map((x) => x.trim()).filter(Boolean);
  const users = new UserService(db, posters, admins);
  const pins: Record<string, string> = {};
  const ids: Record<string, number> = {};
  try {
    for (const p of people) {
      pins[p.username] = pin();
      const have = users.list().find((u) => u.username.toLowerCase() === p.username);
      const u = have
        ? await users.update(null, have.id, { pin: pins[p.username], role: p.role, active: true, displayName: p.displayName })
        : await users.create(null, { ...p, pin: pins[p.username]! });
      ids[p.username] = u.id;
    }
  } finally {
    db.close();
  }
  return { pins, ids };
}

async function sqlPool() {
  return new sql.ConnectionPool({
    server: env.SAP_SQL_SERVER!,
    database: env.SAP_SQL_DATABASE!,
    user: env.SAP_SQL_USER!,
    password: env.SAP_SQL_PASSWORD!,
    options: { encrypt: env.SAP_SQL_ENCRYPT === 'true', trustServerCertificate: true, readOnlyIntent: true },
    requestTimeout: 30000,
  }).connect();
}

// ---------------------------------------------------------------- http
interface Resp<T = any> {
  status: number;
  body: T;
  code?: string;
  raw?: Buffer;
  headers: Headers;
}
class Client {
  cookie = '';
  constructor(public name: string) {}
  async call<T = any>(method: string, path: string, body?: unknown): Promise<Resp<T>> {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const pair = c.split(';')[0]!;
      if (/=$/.test(pair) || /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)) this.cookie = '';
      else this.cookie = pair;
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('json')) {
      const b = (await res.json()) as any;
      return { status: res.status, body: b, code: b?.error?.code, headers: res.headers };
    }
    const raw = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: null as T, raw, headers: res.headers };
  }
  get = <T = any>(p: string) => this.call<T>('GET', p);
  post = <T = any>(p: string, b: unknown = {}) => this.call<T>('POST', p, b);
  patch = <T = any>(p: string, b: unknown) => this.call<T>('PATCH', p, b);
  async login(username: string, pin: string) {
    const r = await this.post('/api/auth/login', { username, pin });
    if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status} ${r.code ?? ''}`);
    return r;
  }
}
const ok200 = (r: Resp) => r.status === 200;
const why = (r: Resp) => `${r.status} ${r.code ?? ''} ${r.body?.error?.message ?? ''}`.trim();

// ---------------------------------------------------------------- state
interface PoolItem {
  code: string;
  name: string;
  q: number; // SAP qty at the snapshot
  plan: string; // scenario
  exp: number | null; // qty expected to be sent to SAP; null = not sent (SAP must stay as it was)
}
interface State {
  roundId: number;
  warehouse: string;
  pins: Record<string, string>;
  items: PoolItem[];
  stage1At: string;
  sentDoc?: number;
  postedDoc?: number;
  /** items that moved in SAP during the trial: kept out of the update by the app (Izik 19.12) */
  moved?: string[];
  /** items left for Maly by hand (serial with a variance, or SAP qty in the document differs from the snapshot) */
  handLeft?: string[];
}
const saveState = (s: State) => {
  mkdirSync('logs', { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 1));
};
const loadState = (): State => JSON.parse(readFileSync(STATE, 'utf8'));
const pin = () => String(randomInt(100000, 999999));

// ================================================================ stage 1
async function stageCount() {
  assertTestCompany();
  const adminUser = env.BOOTSTRAP_ADMIN_USERNAME || 'admin';
  const adminPin = env.BOOTSTRAP_ADMIN_PIN;
  if (!adminPin) throw new Error('BOOTSTRAP_ADMIN_PIN missing in .env');

  section('server');
  const health = await new Client('x').get('/api/health');
  check('server is up', ok200(health), why(health));
  if (LIVE) check(`server reads SAP live (${TEST_DB})`, health.body?.sapMode === 'live', JSON.stringify(health.body));

  // ---------------- users
  section('users (admin)');
  const admin = new Client('admin');
  const bad = await new Client('x').post('/api/auth/login', { username: adminUser, pin: '000000' });
  check('wrong PIN is refused', bad.status === 401 || bad.status === 400, why(bad));
  await admin.login(adminUser, adminPin);
  const meta = await admin.get('/api/meta');
  const warehouse: string = arg('warehouse') ?? meta.body.warehouses?.[0]?.code;
  check(`warehouse ${warehouse} is configured`, !!meta.body.warehouses?.some((w: any) => w.code === warehouse));

  await assertServerIsTest(admin);
  check(`the server on port ${env.PORT} is the ${LIVE ? TEST_DB : 'mock'} instance`, true);
  const people = [
    { username: 'maly', displayName: 'מלי (בדיקה)', role: 'manager' },
    { username: 'moti', displayName: 'מוטי (בדיקה)', role: 'manager' },
    { username: 'aviad', displayName: 'אביעד (בדיקה)', role: 'manager' },
    { username: 'counter1', displayName: 'סופר 1', role: 'counter' },
    { username: 'counter2', displayName: 'סופר 2', role: 'counter' },
    { username: 'counter3', displayName: 'סופר 3', role: 'counter' },
  ] as const;
  const { pins, ids } = await setTrialUsers([...people]);
  check('6 trial users set on the server (Maly = SAP poster, Moti = user admin)', Object.keys(ids).length === 6);
  const shortPin = await admin.post('/api/users', { username: 'badpin', displayName: 'x', role: 'counter', pin: '12' });
  check('mistake: user with a 2-digit PIN is refused', shortPin.status === 400, why(shortPin));
  const weakMgr = await admin.post('/api/users', { username: 'weakmgr', displayName: 'x', role: 'manager', pin: '1234' });
  check('mistake: manager with a 4-digit PIN is refused', weakMgr.status === 400, why(weakMgr));
  const dup = await admin.post('/api/users', { username: 'COUNTER1', displayName: 'x', role: 'counter', pin: '123456' });
  check('mistake: duplicate username (other letter case) is refused', dup.status === 409, why(dup));

  const moti = new Client('moti');
  const aviad = new Client('aviad');
  const maly = new Client('maly');
  const c1 = new Client('counter1');
  const c2 = new Client('counter2');
  const c3 = new Client('counter3');
  for (const c of [moti, aviad, maly, c1, c2, c3]) await c.login(c.name, pins[c.name]!);

  const asCounter = await c1.get('/api/users');
  check('counter cannot open user management', asCounter.status === 403, why(asCounter));

  section('who manages users (Izik = admin, Moti)');
  const avAdd = await aviad.post('/api/users', { username: 'x-aviad', displayName: 'x', role: 'counter', pin: '4821' });
  check('Aviad cannot add users', avAdd.status === 403, why(avAdd));
  const avPin = await aviad.patch(`/api/users/${ids.counter1}`, { pin: '4821' });
  check("Aviad cannot reset a counter's PIN", avPin.status === 403, why(avPin));
  const motiPin = await moti.patch(`/api/users/${ids.maly}`, { pin: '904417' });
  check("Moti cannot reset Maly's PIN (SAP poster)", motiPin.status === 403, why(motiPin));
  const fakeMaly = await moti.post('/api/users', { username: 'MALY', displayName: 'x', role: 'manager', pin: '904417' });
  check('nobody can open a second "maly" from the screens', fakeMaly.status === 403 || fakeMaly.status === 409, why(fakeMaly));
  const adminRow = ((await admin.get('/api/users')).body.users as any[]).find((u) => u.username === (env.BOOTSTRAP_ADMIN_USERNAME || 'admin'));
  const motiAdmin = await moti.patch(`/api/users/${adminRow.id}`, { pin: '904417' });
  check("Moti cannot reset Izik's admin PIN", motiAdmin.status === 403, why(motiAdmin));
  const motiOk = await moti.patch(`/api/users/${ids.counter2}`, { pin: pins.counter2 });
  check("Moti can reset a counter's PIN", ok200(motiOk), why(motiOk));
  await c2.login('counter2', pins.counter2!);
  const ownPin = await maly.post('/api/auth/pin', { currentPin: '000000', newPin: '771940' });
  check('own PIN change with a wrong current PIN is refused', ownPin.status === 401, why(ownPin));

  // ---------------- round
  section('opening a round (Moti)');
  const busy = (await moti.get('/api/rounds')).body.rounds.filter((r: any) => r.status !== 'closed' && r.warehouses.includes(warehouse));
  for (const r of busy) {
    // only an earlier trial round is moved out of the way; any other open round stops the trial
    if (!String(r.name).startsWith(TRIAL_PREFIX)) stop(`round ${r.id} "${r.name}" is open in warehouse ${warehouse} and is not a trial round`);
    console.log(`INFO  earlier trial round ${r.id} (${r.status}) is still open in ${warehouse} - closing it out first`);
    if (r.status === 'paused') await moti.post(`/api/rounds/${r.id}/status`, { status: 'open' });
    if (['open', 'paused'].includes(r.status)) await moti.post(`/api/rounds/${r.id}/status`, { status: 'review' });
    const cc = await moti.post(`/api/rounds/${r.id}/close`, { confirmed: true, acknowledgeMovements: true, note: 'e2e: earlier trial' });
    if (!ok200(cc)) stop(`earlier trial round ${r.id} could not be closed (${why(cc)}); close or fix it by hand`);
  }
  const noWh = await moti.post('/api/rounds', { name: 'x', warehouses: ['NO-SUCH-WH'], zones: [] });
  check('mistake: round on a warehouse that is not configured is refused', noWh.status === 400, why(noWh));
  const created = await moti.post('/api/rounds', {
    name: `${TRIAL_PREFIX} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    warehouses: [warehouse],
    zones: [
      { warehouse, name: 'אזור א' },
      { warehouse, name: 'אזור ב' },
    ],
  });
  check('round opened with a SAP snapshot', ok200(created), why(created));
  const roundId: number = created.body.round.id;
  const again = await aviad.post('/api/rounds', { name: 'כפול', warehouses: [warehouse], zones: [] });
  check('mistake: second active round on the same warehouse is refused', again.status === 409, why(again));

  const detail = (await moti.get(`/api/rounds/${roundId}`)).body;
  const zA = detail.zones.find((z: any) => z.name === 'אזור א').id;
  const zB = detail.zones.find((z: any) => z.name === 'אזור ב').id;
  for (const [u, z] of [['counter1', zA], ['counter2', zB], ['counter3', zA]] as const) {
    const r = await moti.post(`/api/rounds/${roundId}/assignments`, { userId: ids[u], zoneId: z });
    check(`${u} assigned to ${z === zA ? 'zone A' : 'zone B'}`, ok200(r), why(r));
  }

  // ---------------- pick the items
  section('choosing the items for the trial');
  const all = (await moti.get(`/api/rounds/${roundId}/items?filter=all&warehouse=${encodeURIComponent(warehouse)}`)).body.items as any[];
  let candidates = all.filter((i) => Number.isInteger(i.sapQty) && i.sapQty > 0 && i.sapQty <= 500);
  let serialItem: string | undefined;
  if (LIVE) {
    // READ-ONLY: only plain stock items (no serials/batches, active), not in another open counting document
    const pool = await sqlPool();
    try {
      const r = await pool
        .request()
        .input('w', sql.NVarChar, warehouse)
        .query(`SELECT I.ItemCode, I.ManSerNum, I.ManBtchNum, I.frozenFor, I.validFor,
                       CASE WHEN EXISTS (SELECT 1 FROM INC1 L WITH (NOLOCK) JOIN OINC H WITH (NOLOCK) ON H.DocEntry=L.DocEntry
                                         WHERE H.Status='O' AND L.ItemCode=I.ItemCode AND L.WhsCode=@w) THEN 1 ELSE 0 END AS InOpenCount,
                       CASE WHEN ISNULL(I.CodeBars,'') <> '' AND NOT EXISTS (SELECT 1 FROM OBCD B WITH (NOLOCK)
                                  WHERE B.ItemCode=I.ItemCode AND B.BcdCode=I.CodeBars AND B.UomEntry=I.IUoMEntry) THEN 1 ELSE 0 END AS BadBarcode
                FROM OITW W WITH (NOLOCK) JOIN OITM I WITH (NOLOCK) ON I.ItemCode=W.ItemCode
                WHERE W.WhsCode=@w AND W.OnHand > 0`);
      const okSet = new Set<string>();
      const serialCodes: string[] = [];
      // 19.12 on TEST_OIG: 309 items carry a default barcode with no barcode record for their stock unit (SAP_OIG has
      // none). SAP fills that barcode into a counting line by itself and then rejects the whole document - so the
      // trial leaves them out. The real company was checked read-only: 0 such items.
      let badBarcode = 0;
      for (const x of r.recordset) {
        if (x.BadBarcode === 1) {
          badBarcode++;
          continue;
        }
        if (x.ManSerNum === 'Y') serialCodes.push(String(x.ItemCode));
        if (x.ManSerNum === 'N' && x.ManBtchNum === 'N' && x.frozenFor !== 'Y' && x.validFor !== 'N' && x.InOpenCount === 0) okSet.add(x.ItemCode);
      }
      candidates = candidates.filter((i) => okSet.has(i.itemCode));
      console.log(`INFO  ${badBarcode} stocked items in ${warehouse} left out: their default barcode is not valid in SAP (SAP would reject the document)`);
      // 19.12 on TEST_OIG: an item can be serial-managed in SAP with NO serial in stock in this warehouse (e.g. serial
      // "on release only"). The app then counts it by quantity and leaves its posting to Maly (manual line) - so the
      // "no serial refused" test needs an item whose serials the app actually holds.
      let byQty = 0;
      for (const code of serialCodes.slice(0, 60)) {
        const l = await moti.get(`/api/rounds/${roundId}/lookup?code=${encodeURIComponent(code)}&warehouse=${encodeURIComponent(warehouse)}`);
        if (l.body.item?.serialManaged) serialItem ??= code;
        else byQty++;
      }
      console.log(`INFO  ${serialCodes.length} serial-managed items in stock in ${warehouse}; ${byQty} of the first ${Math.min(60, serialCodes.length)} have no serial in stock (counted by quantity, posted by Maly by hand)`);
    } finally {
      await pool.close();
    }
  } else {
    // mock: tell serial items apart through the counter's own view
    const plain: any[] = [];
    for (const i of candidates) {
      const l = await moti.get(`/api/rounds/${roundId}/lookup?code=${encodeURIComponent(i.itemCode)}&warehouse=${encodeURIComponent(warehouse)}`);
      if (l.body.item?.serialManaged) serialItem ??= i.itemCode;
      else plain.push(i);
      if (plain.length >= 70) break;
    }
    candidates = plain;
  }
  const NEED = 62;
  check(`at least ${NEED} plain stocked items in warehouse ${warehouse} (found ${candidates.length})`, candidates.length >= NEED);
  if (candidates.length < NEED) {
    console.log('STOP  not enough items in this warehouse. Run again with --warehouse <code> of a bigger one.');
    return finish();
  }
  // spread over the list, not just the first codes
  const step = Math.max(1, Math.floor(candidates.length / NEED));
  const items: PoolItem[] = Array.from({ length: NEED }, (_, k) => {
    const i = candidates[k * step]!;
    return { code: i.itemCode, name: i.itemName, q: i.sapQty, plan: '', exp: null };
  });
  console.log(`INFO  ${items.length} items, from ${items[0]!.code} to ${items[items.length - 1]!.code}`);
  const it = (n: number) => items[n]!;
  const plan = (n: number, p: string, exp: number | null) => {
    it(n).plan = p;
    it(n).exp = exp;
  };

  const count = (c: Client, code: string, qty: number, extra: Record<string, unknown> = {}) =>
    c.post(`/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode: code, qty, ...extra });

  // ---------------- counting
  section('counting (counters 1-3)');
  for (let n = 0; n < 20; n++) {
    const r = await count(n % 2 ? c2 : c1, it(n).code, it(n).q);
    if (!ok200(r)) check(`count item ${n}`, false, why(r));
    plan(n, 'exact count', it(n).q);
  }
  check('20 items counted exactly', items.slice(0, 20).every((x) => x.plan === 'exact count'));
  const first = await count(c1, it(20).code, it(20).q + 1);
  check('blind count: the counter does not see the SAP quantity', first.body.result?.sapQty === null && first.body.result?.comparison === null, JSON.stringify(first.body.result));
  plan(20, 'over count, recount by counter3, approved', it(20).q);
  for (let n = 21; n < 30; n++) {
    const qty = it(n).q + (n % 3) + 1;
    const r = await count(c1, it(n).code, qty);
    if (!ok200(r)) check(`over count item ${n}`, false, why(r));
    plan(n, 'over count', qty);
  }
  for (let n = 30; n < 40; n++) {
    const qty = Math.max(0, it(n).q - 1 - (n % 2));
    const r = await count(c2, it(n).code, qty);
    if (!ok200(r)) check(`under count item ${n}`, false, why(r));
    plan(n, 'under count', qty);
  }
  for (let n = 40; n < 43; n++) {
    const a = Math.floor(it(n).q / 2);
    const r1 = await count(c1, it(n).code, a);
    const r2 = await count(c2, it(n).code, it(n).q - a);
    check(`item ${n}: counted in two zones by two counters`, ok200(r1) && ok200(r2), why(ok200(r1) ? r2 : r1));
    plan(n, 'split over two zones', it(n).q);
  }
  {
    // second review 19.12: counter2 must not be able to wipe counter1's units with a correction
    const n = [40, 41, 42].find((k) => Math.floor(it(k).q / 2) > 0);
    if (n !== undefined) {
      // counter2 counted q - floor(q/2) of it; one more than that would come out of counter1's units
      const wipe = await count(c2, it(n).code, -(it(n).q - Math.floor(it(n).q / 2) + 1), { correction: true, note: 'מחיקת ספירה של אחר' });
      check("mistake: counter2 cannot take counter1's units away with a correction", wipe.status === 400, why(wipe));
    }
    const blindTotal = await count(c2, it(41).code, 0);
    check("counter2's answer shows only his own units, not counter1's", blindTotal.body.result?.totalCounted === it(41).q - Math.floor(it(41).q / 2), why(blindTotal));
  }
  // counter mistakes
  section('counter mistakes');
  {
    const wrong = await count(c1, it(43).code, it(43).q + 50);
    const cancel = await c1.post(`/api/counts/${wrong.body.result.actionId}/cancel`, { reason: 'הקלדתי בטעות 50 יותר' });
    const right = await count(c1, it(43).code, it(43).q);
    check('wrong quantity cancelled with a reason and counted again', ok200(cancel) && right.body.result?.totalCounted === it(43).q, why(cancel));
    const twice = await c1.post(`/api/counts/${wrong.body.result.actionId}/cancel`, { reason: 'שוב' });
    check('cancelling the same action twice is refused', twice.status === 409, why(twice));
    const noReason = await c1.post(`/api/counts/${right.body.result.actionId}/cancel`, { reason: ' ' });
    check('cancel without a reason is refused', noReason.status === 400, why(noReason));
    plan(43, 'wrong qty, cancelled, recounted', it(43).q);

    await count(c2, it(44).code, it(44).q + 5);
    const corr = await count(c2, it(44).code, -5, { correction: true, note: 'ספרתי משטח פעמיים' });
    check('correction of -5 with a reason', corr.body.result?.totalCounted === it(44).q, why(corr));
    plan(44, 'counted +5, corrected -5', it(44).q);

    const corrNoNote = await count(c1, it(45).code, -1, { correction: true });
    check('correction without a reason is refused', corrNoNote.status === 400, why(corrNoNote));
    await count(c1, it(45).code, it(45).q);
    plan(45, 'correction without reason refused, then counted', it(45).q);

    const id = randomUUID();
    const d1 = await c1.post(`/api/rounds/${roundId}/counts`, { id, itemCode: it(46).code, qty: it(46).q });
    const d2 = await c1.post(`/api/rounds/${roundId}/counts`, { id, itemCode: it(46).code, qty: it(46).q });
    check('the same count sent twice (network retry) is saved once', d2.body.result?.duplicate === true && d2.body.result?.totalCounted === it(46).q, why(d2));
    const stolen = await c2.post(`/api/rounds/${roundId}/counts`, { id, itemCode: it(46).code, qty: 1 });
    check("another counter cannot reuse that action's id", stolen.status === 409, why(stolen));
    plan(46, 'sent twice, saved once', it(46).q);

    const zero = await count(c2, it(47).code, 0);
    check('item found empty (counted 0)', ok200(zero), why(zero));
    plan(47, 'counted 0 - SAP goes to 0', 0);

    const note = await c1.post(`/api/rounds/${roundId}/notes`, { id: randomUUID(), itemCode: it(48).code, text: 'קרטון פגום, המוצר שלם' });
    check('counter note saved next to the item', ok200(note), why(note));
    await count(c1, it(48).code, it(48).q);
    plan(48, 'counted with a note', it(48).q);

    const neg = await count(c1, it(49).code, -3);
    check('negative quantity is refused', neg.status === 400, why(neg));
    await count(c1, it(49).code, it(49).q);
    plan(49, 'negative refused, then counted', it(49).q);

    const frac = await count(c2, it(50).code, 1.5);
    check('fractional quantity is refused', frac.status === 400, why(frac));
    const huge = await count(c2, it(50).code, 2_000_000);
    check('absurd quantity (2,000,000) is refused', huge.status === 400, why(huge));
    await count(c2, it(50).code, it(50).q);
    plan(50, 'fraction and huge refused, then counted', it(50).q);

    const unknown = await count(c1, 'E2E-NO-SUCH-ITEM', 1);
    check('item that is not in SAP cannot be counted', unknown.status === 404, why(unknown));
    const ex = await c1.post(`/api/rounds/${roundId}/exceptions`, {
      id: randomUUID(),
      code: 'E2E-NO-SUCH-ITEM',
      description: 'מוצר בלי כרטיס ב-SAP (בדיקה)',
      qty: 2,
      notes: 'נמצא על מדף עליון',
    });
    check('reported as an exception item instead', ok200(ex), why(ex));
    const exZero = await c1.post(`/api/rounds/${roundId}/exceptions`, { id: randomUUID(), code: 'X', description: 'x', qty: 0 });
    check('exception with quantity 0 is refused', exZero.status === 400, why(exZero));

    if (serialItem) {
      const noSerial = await count(c1, serialItem, 1);
      check('serial item without a serial number is refused', noSerial.status === 400 || noSerial.status === 404, why(noSerial));
    }
    const badSerial = await count(c1, it(0).code, 1, { serial: 'E2E-NOSERIAL' });
    check('serial number on an item without serials is refused', badSerial.status === 400, why(badSerial));

    const otherWh = await c1.get(`/api/rounds/${roundId}/lookup?code=${encodeURIComponent(it(0).code)}&warehouse=ZZ-OTHER`);
    check('counter cannot count in a warehouse he is not assigned to', otherWh.status === 403, why(otherWh));
    const mine = (await c2.get(`/api/rounds/${roundId}/my-actions`)).body.actions as any[];
    const notMine = await c1.post(`/api/counts/${mine[0].id}/cancel`, { reason: 'ניסיון' });
    check("counter cannot cancel another counter's count", notMine.status === 403, why(notMine));
    const peek = await c1.get(`/api/rounds/${roundId}/items`);
    check('counter cannot open the review screen (SAP quantities)', peek.status === 403, why(peek));
    const approveAsCounter = await c1.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(0).code, qty: 1 });
    check('counter cannot approve quantities', approveAsCounter.status === 403, why(approveAsCounter));
    const byName = await c1.get(`/api/rounds/${roundId}/search?q=${encodeURIComponent(it(1).name.split(' ')[0] ?? '')}`);
    check('search by description works for a counter', ok200(byName) && Array.isArray(byName.body.items), why(byName));
    const byCode = await c1.get(`/api/rounds/${roundId}/lookup?code=${encodeURIComponent(it(2).code)}`);
    check('scan/lookup by item code works', byCode.body.item?.itemCode === it(2).code, why(byCode));
  }

  const earlyRecount = await moti.post(`/api/rounds/${roundId}/recounts`, { warehouse, itemCode: it(0).code });
  check('recount while counting is still open is refused (only in review)', earlyRecount.status === 400, why(earlyRecount));
  const belowZero = await count(c1, it(52).code, -2, { correction: true, note: 'x' });
  check('correction below zero on an item nobody counted is refused', belowZero.status === 400, why(belowZero));

  // counter3 counts, logs out, logs back in: nothing is lost
  await count(c3, it(51).code, it(51).q);
  plan(51, 'counted by counter3 before logout', it(51).q);
  await c3.post('/api/auth/logout');
  const out = await c3.get(`/api/rounds/${roundId}/my-actions`);
  check('after logout the counter has no access', out.status === 401, why(out));
  await c3.login('counter3', pins.counter3!);
  const back = await c3.get(`/api/rounds/${roundId}/my-actions`);
  check('after logging in again his counts are still there', back.body.actions?.some((a: any) => a.itemCode === it(51).code), why(back));

  // pause
  section('pause and resume (Moti)');
  const paused = await moti.post(`/api/rounds/${roundId}/status`, { status: 'paused' });
  check('round paused', ok200(paused), why(paused));
  const inPause = await count(c2, it(52).code, it(52).q);
  check('counting while paused is refused', inPause.status === 409, why(inPause));
  const resumed = await moti.post(`/api/rounds/${roundId}/status`, { status: 'open' });
  check('round resumed', ok200(resumed), why(resumed));
  // 52-55 stay uncounted on purpose
  for (const n of [52, 53, 54, 55]) plan(n, 'not counted - SAP must stay unchanged', null);

  // finished flags
  for (const c of [c1, c2, c3]) {
    const f = await c.post(`/api/rounds/${roundId}/finished`, { finished: true });
    check(`${c.name} marked "finished"`, ok200(f), why(f));
  }
  const notAssigned = await maly.post(`/api/rounds/${roundId}/finished`, { finished: true });
  check('"finished" by a user with no assignment is refused', notAssigned.status === 400, why(notAssigned));

  // ---------------- review
  section('review (Moti, Aviad)');
  const early = await maly.post(`/api/rounds/${roundId}/send-to-sap`);
  check('mistake: send to SAP while the round is still open is refused', early.status === 400, why(early));
  const toReview = await moti.post(`/api/rounds/${roundId}/status`, { status: 'review' });
  check('round moved to review', ok200(toReview), why(toReview));
  const lateCount = await count(c2, it(52).code, it(52).q);
  check('in review, a normal count is refused', lateCount.status === 409, why(lateCount));

  const dash = await moti.get(`/api/rounds/${roundId}/dashboard`);
  check('dashboard loads', ok200(dash), why(dash));
  const diffs = (await moti.get(`/api/rounds/${roundId}/items?filter=diff&warehouse=${encodeURIComponent(warehouse)}`)).body.items as any[];
  const diffCodes = new Set(diffs.map((d) => d.itemCode));
  check('"differences" filter shows the over/under counts', [21, 25, 30, 35].every((n) => diffCodes.has(it(n).code)));
  check('"differences" filter does not show exact counts', ![0, 5, 10].some((n) => diffCodes.has(it(n).code)));
  const multi = (await moti.get(`/api/rounds/${roundId}/items?filter=multi_zone&warehouse=${encodeURIComponent(warehouse)}`)).body.items as any[];
  check('"two zones" filter shows the split items', [40, 41].every((n) => multi.some((m) => m.itemCode === it(n).code)), `${multi.length} rows`);
  check('item counted 0 shows as a difference', diffCodes.has(it(47).code));
  const withNotes = (await moti.get(`/api/rounds/${roundId}/items?filter=notes&warehouse=${encodeURIComponent(warehouse)}`)).body.items as any[];
  check('"notes" filter shows the item with a counter note', withNotes.some((z) => z.itemCode === it(48).code));

  // recounts
  const rc1 = await moti.post(`/api/rounds/${roundId}/recounts`, { warehouse, itemCode: it(20).code, assignedTo: ids.counter3, note: 'נא לספור שוב' });
  check('recount requested for item 20, assigned to counter3', ok200(rc1), why(rc1));
  const rcDup = await aviad.post(`/api/rounds/${roundId}/recounts`, { warehouse, itemCode: it(20).code });
  check('mistake: a second recount on the same item is refused', rcDup.status === 409, why(rcDup));
  const rc2 = await aviad.post(`/api/rounds/${roundId}/recounts`, { warehouse, itemCode: it(21).code });
  check('recount requested for item 21 (any counter)', ok200(rc2), why(rc2));
  const wrongCounter = await count(c1, it(20).code, it(20).q);
  check('another counter cannot do a recount assigned to counter3', wrongCounter.status === 403, why(wrongCounter));
  const rec20wrong = await count(c3, it(20).code, it(20).q + 40);
  const rec20cancel = await c3.post(`/api/counts/${rec20wrong.body.result?.actionId}/cancel`, { reason: 'הקלדתי 40 יותר' });
  check('counter3 cancels his own recount mistake in review', ok200(rec20cancel), why(rec20cancel));
  const rec20 = await count(c3, it(20).code, it(20).q);
  check('counter3 recounts item 20', rec20.body.result?.type === 'recount', why(rec20));
  const rec21 = await count(c2, it(21).code, it(21).q);
  check('counter2 recounts item 21', rec21.body.result?.type === 'recount', why(rec21));

  const cc1 = await aviad.get(`/api/rounds/${roundId}/close-check`);
  check('close-check blocks while recounts are open', cc1.body.blockers?.some((b: any) => b.code === 'OPEN_RECOUNTS'), JSON.stringify(cc1.body.blockers));
  const tooEarly = await aviad.post(`/api/rounds/${roundId}/close`, { confirmed: true, acknowledgeMovements: true, note: 'x' });
  check('closing with open recounts is refused', tooEarly.status === 409, why(tooEarly));

  // approvals: Aviad's mistakes and fixes
  section("approvals (Aviad's mistakes)");
  const a20 = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(20).code, qty: it(20).q, note: 'לפי ספירה חוזרת' });
  check('item 20 approved by the recount', ok200(a20), why(a20));
  const a21 = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(21).code, qty: it(21).q, note: 'לפי ספירה חוזרת' });
  check('item 21 approved by the recount', ok200(a21), why(a21));
  plan(21, 'over count, recount, approved', it(21).q);
  const undoDecided = await c3.post(`/api/counts/${rec20.body.result?.actionId}/cancel`, { reason: 'רוצה לשנות' });
  check('mistake: counter3 cannot cancel his recount after Aviad approved it', undoDecided.status >= 400, why(undoDecided));

  const silent = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(30).code, qty: 9999 });
  check('mistake: approving a quantity other than the count with no explanation is refused', silent.status === 400, why(silent));
  const typo = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(30).code, qty: 9999, note: 'אישור בטעות' });
  check('mistake: Aviad approves 9999 by mistake, with a note (allowed, it is his decision)', ok200(typo), why(typo));
  const revoke = await aviad.post(`/api/rounds/${roundId}/approvals/revoke`, { warehouse, itemCode: it(30).code });
  check('Aviad revokes the wrong approval', ok200(revoke), why(revoke));
  const afterRevoke = (await moti.get(`/api/rounds/${roundId}/items/${encodeURIComponent(warehouse)}/${encodeURIComponent(it(30).code)}`)).body;
  check('after revoke the item goes back to the counted quantity', JSON.stringify(afterRevoke).includes('"approvedQty":null'), JSON.stringify(afterRevoke).slice(0, 200));
  // item 30 stays with its counted qty (planned above)

  const negA = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(31).code, qty: -1 });
  check('mistake: approving a negative quantity is refused', negA.status === 400, why(negA));
  const sapQtyA = await moti.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(31).code, qty: it(31).q, note: 'הספירה שגויה, נשאר לפי SAP' });
  check('Moti approves the SAP quantity instead of the count (item 31)', ok200(sapQtyA), why(sapQtyA));
  plan(31, 'under count, approved at SAP qty', it(31).q);

  const zeroNoConfirm = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(56).code, qty: 0 });
  check('mistake: approving 0 for an item nobody counted needs explicit confirmation', zeroNoConfirm.status === 400, why(zeroNoConfirm));
  const zeroConfirmed = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(56).code, qty: 0, confirmUncountedZero: true, note: 'בדקתי - אין במלאי' });
  check('approving 0 with explicit confirmation is accepted', ok200(zeroConfirmed), why(zeroConfirmed));
  plan(56, 'not counted, approved 0 with confirmation - SAP goes to 0', 0);

  const notInWh = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: 'E2E-NO-SUCH-ITEM', qty: 1 });
  check('approving an item that is not in the round is refused', notInWh.status === 404 || notInWh.status === 400, why(notInWh));

  // 57-61: approved without changes / uncounted
  for (const n of [57, 58, 59, 60, 61]) {
    await count(moti, it(n).code, it(n).q).then((r) => {
      // in review, a manager count is refused too: they are approved directly
      if (r.status === 200) check(`unexpected: manager counted item ${n} in review`, false);
    });
    const a = await moti.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(n).code, qty: it(n).q + 1, note: 'נספר ידנית ע"י מוטי' });
    if (!ok200(a)) check(`approve item ${n}`, false, why(a));
    plan(n, 'not counted, approved by Moti at SAP+1', it(n).q + 1);
  }

  // exception handling
  const exs = (await moti.get(`/api/rounds/${roundId}/exceptions`)).body.exceptions as any[];
  check('exception item is visible to the managers', exs.length >= 1, `${exs.length}`);
  const create = await moti.post(`/api/rounds/${roundId}/exceptions/${exs[0].id}/create-item`);
  check('the app refuses to create an item master (only Maly, in SAP)', create.status >= 400, why(create));
  const resolve = await moti.post(`/api/rounds/${roundId}/exceptions/${exs[0].id}/resolve`, { note: 'מלי תפתח כרטיס ב-SAP' });
  check('exception marked as handled with a note', ok200(resolve), why(resolve));

  // ---------------- closing
  section('closing (Aviad, Moti)');
  const sendReview = await maly.post(`/api/rounds/${roundId}/send-to-sap`);
  check('mistake: send to SAP while in review is refused', sendReview.status === 400, why(sendReview));
  const cc2 = await aviad.get(`/api/rounds/${roundId}/close-check`);
  check('close-check is clean of blockers', cc2.body.ok === true, JSON.stringify(cc2.body.blockers));
  const expectedLines = items.filter((x) => x.exp !== null).length;
  check(`close-check counts ${expectedLines} lines for SAP from this trial`, cc2.body.lines === expectedLines, `server says ${cc2.body.lines}`);
  check('uncounted items with stock are reported (they stay as they are)', cc2.body.uncountedWithStock >= 4, `${cc2.body.uncountedWithStock}`);
  const viaStatus = await moti.post(`/api/rounds/${roundId}/status`, { status: 'closed' });
  check('closing through the status route (skipping the checks) is refused', viaStatus.status === 400, why(viaStatus));
  const noConfirm = await aviad.post(`/api/rounds/${roundId}/close`, { confirmed: false });
  check('closing without the explicit confirmation is refused', noConfirm.status === 400, why(noConfirm));
  const freezeClean = cc2.body.freeze?.clean === true;
  if (!freezeClean) {
    console.log(`INFO  SAP shows ${cc2.body.freeze.movements.length} stock movements in ${warehouse} since the snapshot`);
    const noAck = await aviad.post(`/api/rounds/${roundId}/close`, { confirmed: true });
    check('closing with SAP movements and no explanation is refused', noAck.status === 409 && noAck.code === 'FREEZE_VIOLATION', why(noAck));
  }
  const closed = await aviad.post(`/api/rounds/${roundId}/close`, {
    confirmed: true,
    acknowledgeMovements: !freezeClean,
    note: freezeClean ? undefined : 'בדיקה: תנועות ב-TEST נבדקו',
  });
  check('Aviad closes the round for review by Maly', ok200(closed), why(closed));
  const lateApprove = await aviad.post(`/api/rounds/${roundId}/approvals`, { warehouse, itemCode: it(0).code, qty: 1 });
  check('after closing, approvals are locked', lateApprove.status === 409, why(lateApprove));
  const reopen = await moti.post(`/api/rounds/${roundId}/status`, { status: 'review' });
  check('Moti reopens the round (closed too early) - allowed before SAP', ok200(reopen), why(reopen));
  const closeBody = { confirmed: true, acknowledgeMovements: true, note: 'סגירה חוזרת בבדיקה' };
  const recloses = await Promise.all([moti.post(`/api/rounds/${roundId}/close`, closeBody), aviad.post(`/api/rounds/${roundId}/close`, closeBody)]);
  check('Moti and Aviad close at the same moment: exactly one close happens', recloses.map((r) => r.status).sort().join() === '200,409', recloses.map(why).join(' | '));

  const x = await moti.get(`/api/rounds/${roundId}/export.xlsx`);
  check('Excel export of the closed round', x.status === 200 && x.raw?.subarray(0, 2).toString() === 'PK', `${x.status} ${x.raw?.length ?? 0} bytes`);
  const rep = await moti.get(`/api/rounds/${roundId}/reports/differences`);
  check('differences report', rep.status === 200, `${rep.status}`);
  const xc = await c1.get(`/api/rounds/${roundId}/export.xlsx`);
  check('counter cannot export', xc.status === 403, `${xc.status}`);

  const notPoster = await aviad.post(`/api/rounds/${roundId}/send-to-sap`);
  check('Aviad (not authorised for SAP) cannot send to SAP', notPoster.status === 403, why(notPoster));
  const notPoster2 = await moti.post(`/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
  check('Moti (not authorised for SAP) cannot update stock', notPoster2.status === 403, why(notPoster2));
  const prev = await maly.get(`/api/rounds/${roundId}/posting-preview`);
  check('posting preview before sending is refused', prev.status === 400, why(prev));
  const sp = await maly.get(`/api/rounds/${roundId}/sap-preview`);
  check(`Maly sees ${expectedLines} lines ready for SAP`, sp.body.lines === expectedLines, JSON.stringify(sp.body));

  // deactivate a counter at the end
  const off = await admin.patch(`/api/users/${ids.counter3}`, { active: false });
  check('admin deactivates counter3', ok200(off), why(off));
  const offLogin = await new Client('x').post('/api/auth/login', { username: 'counter3', pin: pins.counter3 });
  check('a deactivated user cannot log in', offLogin.status === 401 || offLogin.status === 403, why(offLogin));

  saveState({ roundId, warehouse, pins, items, stage1At: new Date().toISOString() });
  console.log(`\nINFO  round ${roundId} is closed and waiting for Maly. Nothing was sent to SAP.`);
  console.log('INFO  plan per item (SAP qty -> qty that will be sent):');
  for (const [n, i] of items.entries()) console.log(`  ${String(n).padStart(2)} ${i.code.padEnd(20)} ${String(i.q).padStart(5)} -> ${i.exp === null ? 'not sent' : String(i.exp).padStart(5)}  ${i.plan}`);
  finish();
}

// ================================================================ stage 2
async function stageSap() {
  assertTestCompany();
  if (!flag('confirm-test-oig')) {
    console.log('STOP  stage "sap" writes to SAP. Run it with --confirm-test-oig. Nothing was done.');
    process.exit(2);
  }
  if (!existsSync(STATE)) throw new Error(`run stage "count" first (${STATE} missing)`);
  const st = loadState();
  const maly = new Client('maly');
  const moti = new Client('moti');
  await maly.login('maly', st.pins.maly!);
  await assertServerIsTest(maly);
  await moti.login('moti', st.pins.moti!);
  const before = await stockNow(st);

  section(`step 1: counting document in ${LIVE ? TEST_DB : 'mock SAP'} (Maly)`);
  const cur = (await moti.get(`/api/rounds/${st.roundId}`)).body.round;
  if (cur?.sapPostedAt) {
    console.log(`INFO  this trial is already posted in SAP (posting ${cur.sapPostingNum}) - nothing sent again`);
    await verifyStock(st);
    return finish();
  }
  if (cur?.sapDocNum && cur.sapDocNum === st.sentDoc) {
    // resume: the counting document of this trial already exists in SAP (an earlier run stopped at the posting)
    console.log(`INFO  resume: counting document ${cur.sapDocNum} of this trial is already in SAP - not created again`);
    const again = await maly.post(`/api/rounds/${st.roundId}/send-to-sap`);
    check('sending again is refused (no second document)', again.status === 409, why(again));
  } else {
  // double click: two requests at once must create ONE document
  const sends = await Promise.all([maly.post(`/api/rounds/${st.roundId}/send-to-sap`), maly.post(`/api/rounds/${st.roundId}/send-to-sap`)]);
  const sent = sends.find(ok200) ?? sends[0]!;
  check('Maly creates the counting document in SAP', ok200(sent), why(sent));
  check('double click on "send to SAP": the second request is refused', sends.filter(ok200).length === 1, sends.map(why).join(' | '));
  if (!ok200(sent)) return finish();
  st.sentDoc = sent.body.docNum;
  saveState(st);
  console.log(`INFO  counting document ${sent.body.docNum} (DocEntry ${sent.body.docEntry}), ${sent.body.lines} lines`);
  const expectedLines = st.items.filter((x) => x.exp !== null).length;
  check(`${expectedLines} lines sent`, sent.body.lines === expectedLines, `${sent.body.lines}`);
  const sentTwice = await maly.post(`/api/rounds/${st.roundId}/send-to-sap`);
  check('sending twice is refused', sentTwice.status === 409, why(sentTwice));
  const reopen = await moti.post(`/api/rounds/${st.roundId}/status`, { status: 'review' });
  check('a round already in SAP cannot be reopened', reopen.status === 409, why(reopen));
  const mid = await stockNow(st);
  check('the counting document alone did not change SAP stock', st.items.every((i) => mid.get(i.code) === before.get(i.code)));
  }

  section('posting preview (Maly)');
  const pv = await maly.get(`/api/rounds/${st.roundId}/posting-preview`);
  check('posting preview reads the document back from SAP', ok200(pv) && pv.body.open === true, why(pv));
  const allLines: any[] = [...(pv.body.post ?? []), ...(pv.body.mismatch ?? []), ...(pv.body.noPrice ?? []), ...(pv.body.manual ?? []), ...(pv.body.moved ?? [])];
  const byCode = new Map<string, any>(allLines.map((l: any) => [l.itemCode, l]));
  const mm: any[] = pv.body.mismatch ?? [];
  check(
    'lines where SAP\'s quantity differs from the snapshot are kept out of the automatic update',
    mm.every((l) => l.inWhsQty !== l.snapshotQty) && !(pv.body.post ?? []).some((l: any) => l.inWhsQty !== l.snapshotQty),
    mm.slice(0, 5).map((l) => `${l.itemCode}: snapshot ${l.snapshotQty} SAP ${l.inWhsQty}`).join('; '),
  );
  const wrong = st.items.filter((i) => i.exp !== null && byCode.get(i.code)?.countedQty !== i.exp);
  check('every line in SAP has the approved quantity', wrong.length === 0, wrong.map((w) => `${w.code}: SAP ${byCode.get(w.code)?.countedQty} expected ${w.exp}`).join('; '));
  const leaked = st.items.filter((i) => i.exp === null && byCode.has(i.code));
  check('uncounted items are not in the SAP document', leaked.length === 0, leaked.map((l) => l.code).join(','));
  console.log(`INFO  units up ${pv.body.unitsUp}, units down ${pv.body.unitsDown}, manual (serial) lines ${pv.body.manual?.length ?? 0}, SAP qty differs from snapshot ${mm.length}, no price in SAP ${pv.body.noPrice?.length ?? 0}, moved in SAP ${pv.body.moved?.length ?? 0}, posted automatically ${pv.body.post?.length ?? 0}`);
  for (const l of mm.slice(0, 15)) console.log(`      ${l.itemCode}: snapshot ${l.snapshotQty}, SAP in document ${l.inWhsQty}, counted ${l.countedQty}`);
  if (failed > 0) {
    console.log('STOP  a check failed above: the stock posting is NOT done. The counting document stays open in SAP (it changes no stock).');
    return finish();
  }

  section(`step 2: stock posting in ${LIVE ? TEST_DB : 'mock SAP'} (Maly)`);
  const badText = await maly.post(`/api/rounds/${st.roundId}/post-to-sap`, { confirmed: true, confirmText: 'כן' });
  check('mistake: posting without typing "עדכון מלאי" is refused', badText.status === 400 || badText.status === 403, why(badText));
  const postBody = { confirmed: true, confirmText: 'עדכון מלאי' };
  const posts = await Promise.all([maly.post(`/api/rounds/${st.roundId}/post-to-sap`, postBody), maly.post(`/api/rounds/${st.roundId}/post-to-sap`, postBody)]);
  const posted = posts.find(ok200) ?? posts[0]!;
  if (posted.status === 403) {
    console.log('INFO  SAP_ALLOW_POSTING is off on this instance: stock posting was not attempted.');
    return finish();
  }
  check('Maly posts the stock update', ok200(posted), why(posted));
  if (!ok200(posted) && LIVE) {
    // the browser never sees SAP's raw error; read it from this instance's own log (READ-ONLY)
    try {
      const D = (await import('better-sqlite3')).default;
      const db = new D('data/inventory.db', { readonly: true });
      const r = db.prepare("SELECT details FROM audit_log WHERE action='round.sap_post_failed' ORDER BY id DESC LIMIT 1").get() as { details?: string } | undefined;
      db.close();
      if (r?.details) console.log('      SAP said: ' + String(r.details).replace(/\\n/g, ' ').replace(/\s+/g, ' ').slice(0, 400));
    } catch {
      /* the log is optional here */
    }
  }
  check('double click on "update stock": exactly one posting', posts.filter(ok200).length === 1, posts.map(why).join(' | '));
  if (!ok200(posted)) return finish();
  st.postedDoc = posted.body.docNum;
  const rd = await moti.get(`/api/rounds/${st.roundId}`);
  st.moved = (rd.body.round?.sapMovedLines ?? []).map((m: any) => m.itemCode);
  st.handLeft = (rd.body.round?.sapManualLines ?? []).map((m: any) => m.itemCode);
  saveState(st);
  console.log(`INFO  posting document ${posted.body.docNum} (DocEntry ${posted.body.docEntry}), ${posted.body.lines} lines`);
  const postedTwice = await maly.post(`/api/rounds/${st.roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
  check('posting twice is refused', postedTwice.status === 409, why(postedTwice));
  await verifyStock(st, before);
  finish();
}

/** READ-ONLY: SAP stock now for the trial's items (mock: from the API's snapshot of a fresh preview is not possible, so null). */
async function stockNow(st: State): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  if (!LIVE) return m;
  const pool = await sqlPool();
  try {
    const req = pool.request().input('w', sql.NVarChar, st.warehouse);
    st.items.forEach((i, n) => req.input(`i${n}`, sql.NVarChar, i.code));
    const r = await req.query(
      `SELECT ItemCode, OnHand FROM OITW WITH (NOLOCK) WHERE WhsCode=@w AND ItemCode IN (${st.items.map((_, n) => `@i${n}`).join(',')})`,
    );
    for (const x of r.recordset) m.set(x.ItemCode, Number(x.OnHand));
  } finally {
    await pool.close();
  }
  return m;
}

async function verifyStock(st: State, before?: Map<string, number>) {
  section('read-only check of SAP stock');
  if (!LIVE) {
    console.log('INFO  mock mode: no SAP stock to check');
    return;
  }
  const now = await stockNow(st);
  const bad: string[] = [];
  const moved = new Set<string>(st.moved ?? []);
  for (const i of st.items) {
    if (moved.has(i.code)) {
      console.log(`INFO  ${i.code} moved in SAP during the trial: not updated automatically (by design), not compared`);
      continue;
    }
    const handLeft = (st.handLeft ?? []).includes(i.code);
    if (handLeft && !before) {
      console.log(`INFO  ${i.code} left for Maly by hand: not compared`);
      continue;
    }
    const want = handLeft ? before!.get(i.code) : (i.exp ?? (before?.get(i.code) ?? i.q));
    if (now.get(i.code) !== want) bad.push(`${i.code}: SAP ${now.get(i.code)} expected ${want} (${i.plan})`);
  }
  check(`SAP stock equals the approved counts for all ${st.items.length} items (uncounted and left-by-hand unchanged)`, bad.length === 0, bad.join('; '));
  for (const b of bad) console.log(`      ${b}`);
}

async function stageVerify() {
  assertTestCompany();
  const st = loadState();
  await verifyStock(st);
  finish();
}

function finish() {
  console.log(`\nRESULT: ${failed === 0 ? 'OK' : 'FAIL'}  ${passed} passed, ${failed} failed`);
  if (failed) console.log('failed: ' + failures.join(' | '));
  process.exitCode = failed ? 1 : 0;
}

const run = { count: stageCount, sap: stageSap, verify: stageVerify }[stage];
if (!run) {
  console.log('usage: node dist/tools/e2e-test.js count | sap --confirm-test-oig | verify');
  process.exit(2);
}
run().catch((e) => {
  console.log(`FAIL  stopped: ${e instanceof Error ? e.message : e}`);
  failed++;
  finish();
});
