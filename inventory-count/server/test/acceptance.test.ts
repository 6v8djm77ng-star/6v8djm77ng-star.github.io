/**
 * Acceptance scenarios from the spec, §17 (A–H), exercised end-to-end through the HTTP API.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

const WAREHOUSES = [
  { code: '15', name: 'מחסן מעבדה' },
  { code: '151', name: 'מחסן צבר' },
];

let app: FastifyInstance;
let sap: MockSapGateway;

async function login(username: string, pin: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
  expect(res.statusCode, res.body).toBe(200);
  const cookie = res.cookies.find((c) => c.name === 'ic_session')!;
  return { cookie: `ic_session=${cookie.value}`, user: res.json().user };
}

function call(cookie: string) {
  return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object, headers: { cookie } });
    return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : res.rawPayload };
  };
}

let mgr: ReturnType<typeof call>;
let alice: ReturnType<typeof call>;
let bob: ReturnType<typeof call>;
let aliceId: number;
let bobId: number;
let roundId: number;
let zones: { id: number; warehouse: string; name: string }[];

beforeEach(async () => {
  const db = openDatabase(':memory:');
  sap = new MockSapGateway();
  const services = createServices(db, sap, { warehouses: WAREHOUSES, sapPosters: ['admin'], allowPosting: true });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });

  mgr = call((await login('admin', '9999')).cookie);
  aliceId = (await mgr('POST', '/api/users', { username: 'alice', displayName: 'אליס', role: 'counter', pin: '1111' })).body.user.id;
  bobId = (await mgr('POST', '/api/users', { username: 'bob', displayName: 'בוב', role: 'counter', pin: '2222' })).body.user.id;

  const created = await mgr('POST', '/api/rounds', {
    name: 'ספירה שנתית',
    warehouses: ['15', '151'],
    zones: [
      { warehouse: '15', name: 'מדפים A' },
      { warehouse: '151', name: 'משטחים צפון' },
      { warehouse: '151', name: 'משטחים דרום' },
    ],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  roundId = created.body.round.id;
  zones = (await mgr('GET', `/api/rounds/${roundId}`)).body.zones;
  const zone = (wh: string, name: string) => zones.find((z) => z.warehouse === wh && z.name === name)!.id;

  await mgr('POST', `/api/rounds/${roundId}/assignments`, { userId: aliceId, zoneId: zone('151', 'משטחים צפון') });
  await mgr('POST', `/api/rounds/${roundId}/assignments`, { userId: bobId, zoneId: zone('151', 'משטחים דרום') });
  alice = call((await login('alice', '1111')).cookie);
  bob = call((await login('bob', '2222')).cookie);
});

const count = (who: ReturnType<typeof call>, itemCode: string, qty: number, extra: object = {}) =>
  who('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode, qty, ...extra });

describe('spec §17 acceptance scenarios', () => {
  it('A: warehouses are fully separated', async () => {
    // alice counts 12 in 151, manager counts 4 in 15
    // a counter never gets the SAP quantity, also not after saving (Izik 18.12, item 11)
    expect((await count(alice, '1111', 12)).body.result.sapQty).toBeNull();
    const m15 = await mgr('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode: '1111', qty: 4, warehouse: '15' });
    expect(m15.body.result.sapQty).toBe(20);

    const items = (await mgr('GET', `/api/rounds/${roundId}/items?q=1111`)).body.items;
    const w15 = items.find((i: { warehouse: string }) => i.warehouse === '15');
    const w151 = items.find((i: { warehouse: string }) => i.warehouse === '151');
    expect([w15.counted, w15.diff]).toEqual([4, -16]);
    expect([w151.counted, w151.diff]).toEqual([12, -23]);
  });

  it('B: zero-balance item is hidden from the main list, findable, and reported as +8', async () => {
    const main = (await alice('GET', `/api/rounds/${roundId}/search?q=`)).body.items;
    expect(main.some((i: { itemCode: string }) => i.itemCode === '2222')).toBe(false);

    const found = (await alice('GET', `/api/rounds/${roundId}/lookup?code=7290000002222`)).body.item;
    expect(found.itemCode).toBe('2222');

    const r = (await count(alice, '2222', 8)).body.result;
    expect(r.sapQty).toBeNull();
    expect(r.comparison).toBeNull();

    const zero = (await mgr('GET', `/api/rounds/${roundId}/items?filter=zero_found`)).body.items;
    expect(zero).toHaveLength(1);
    expect(zero[0]).toMatchObject({ itemCode: '2222', warehouse: '151', diff: 8 });
  });

  it('C: item missing in SAP can be reported as an exception and reaches the manager', async () => {
    const miss = (await alice('GET', `/api/rounds/${roundId}/lookup?code=999999999`)).body.item;
    expect(miss).toBeNull();
    const notInSap = await count(alice, 'NO-SUCH', 3);
    expect(notInSap.status).toBe(404);

    const ex = await alice('POST', `/api/rounds/${roundId}/exceptions`, {
      id: randomUUID(),
      barcode: '999999999',
      description: 'קרטון מיקסרים ללא מדבקה',
      qty: 6,
    });
    expect(ex.status).toBe(200);
    const list = (await mgr('GET', `/api/rounds/${roundId}/exceptions`)).body.exceptions;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ description: 'קרטון מיקסרים ללא מדבקה', qty: 6, reviewStatus: 'pending', userName: 'אליס' });
  });

  it('D: logout and login again — all actions are there, nothing lost or duplicated', async () => {
    await count(alice, '1111', 5);
    await count(alice, '1111', 7);
    await count(alice, '1111', 3);
    const again = call((await login('alice', '1111')).cookie);
    const mine = (await again('GET', `/api/rounds/${roundId}/my-actions`)).body.actions;
    expect(mine.map((a: { qty: number }) => a.qty).sort()).toEqual([3, 5, 7]);
    const item = (await mgr('GET', `/api/rounds/${roundId}/items?q=1111&warehouse=151`)).body.items[0];
    expect(item.counted).toBe(15);
  });

  it('E: parallel counters accumulate per counter and zone, nothing overwritten, multi-zone flagged', async () => {
    await count(alice, '1111', 5);
    await count(bob, '1111', 7);
    await count(alice, '1111', 3);
    const h = (await mgr('GET', `/api/rounds/${roundId}/items/151/1111`)).body;
    expect(h.summary.counted).toBe(15);
    expect(h.actions.map((a: { userName: string; zoneName: string }) => `${a.userName}:${a.zoneName}`)).toEqual([
      'אליס:משטחים צפון',
      'בוב:משטחים דרום',
      'אליס:משטחים צפון',
    ]);
    const multi = (await mgr('GET', `/api/rounds/${roundId}/items?filter=multi_zone`)).body.items;
    expect(multi.map((i: { itemCode: string }) => i.itemCode)).toEqual(['1111']);
  });

  it('F: counter never receives the SAP quantity before saving', async () => {
    const search = (await alice('GET', `/api/rounds/${roundId}/search?q=1111`)).body.items[0];
    const lookup = (await alice('GET', `/api/rounds/${roundId}/lookup?code=1111`)).body.item;
    for (const blind of [search, lookup]) {
      expect(JSON.stringify(blind)).not.toMatch(/sap|35/i);
    }
    const r = (await count(alice, '1111', 30)).body.result;
    expect(r).toMatchObject({ sapQty: null, totalCounted: 30, comparison: null });
    // the random action id may contain "35": check the reply without it (flaky before 21/12)
    expect(JSON.stringify({ ...r, actionId: undefined, createdAt: undefined })).not.toMatch(/35|lower|higher|match/);
    // counters cannot reach manager endpoints that expose quantities
    expect((await alice('GET', `/api/rounds/${roundId}/items`)).status).toBe(403);
    expect((await alice('GET', `/api/rounds/${roundId}/dashboard`)).status).toBe(403);
  });

  it('G: freeze control blocks closing when SAP stock moved during the round', async () => {
    await count(alice, '1111', 35);
    expect((await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' })).status).toBe(200);
    expect((await mgr('GET', `/api/rounds/${roundId}/freeze-check`)).body.clean).toBe(true);

    sap.simulateMovement('1111', '151', -2);
    // closing goes only through /close (review 19.12): /status refuses 'closed'
    expect((await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'closed' })).status).toBe(400);
    const blocked = await mgr('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('FREEZE_VIOLATION');
    expect(blocked.body.error.details.movements[0]).toMatchObject({ itemCode: '1111', warehouse: '151', qty: -2 });

    const forced = await mgr('POST', `/api/rounds/${roundId}/close`, {
      confirmed: true,
      acknowledgeMovements: true,
      note: 'תנועה נבדקה',
    });
    expect(forced.body.round.status).toBe('closed');
  });

  it('H: double tap / retry with the same action id creates exactly one record', async () => {
    const id = randomUUID();
    const payload = { id, itemCode: '1111', qty: 4 };
    const [a, b] = await Promise.all([
      alice('POST', `/api/rounds/${roundId}/counts`, payload),
      alice('POST', `/api/rounds/${roundId}/counts`, payload),
    ]);
    const c = await alice('POST', `/api/rounds/${roundId}/counts`, payload);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(c.body.result.duplicate).toBe(true);
    expect((await mgr('GET', `/api/rounds/${roundId}/items/151/1111`)).body.actions).toHaveLength(1);
  });
});

describe('review flow and SAP document', () => {
  it('recount is stored separately, manager approves, and the SAP document uses approved quantities', async () => {
    await count(alice, '1111', 12);
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });

    // regular counting is blocked in review…
    expect((await count(bob, 'OIG-1000', 3)).body.error.code).toBe('ROUND_NOT_ACTIVE');
    // …but an item marked for recount can be counted
    await mgr('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: bobId });
    const re = (await count(bob, '1111', 14)).body.result;
    // blind (second review 19.12): the counter sees only his own units, not alice's first count
    expect(re).toMatchObject({ type: 'recount', totalCounted: 0, totalRecounted: 14 });
    // recount assigned to bob: alice cannot do it
    expect((await count(alice, '1111', 1)).status).toBe(403);

    await mgr('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 14, note: 'אומת' });
    const h = (await mgr('GET', `/api/rounds/${roundId}/items/151/1111`)).body;
    expect(h.summary).toMatchObject({ counted: 12, recounted: 14, approvedQty: 14, finalQty: 14, state: 'approved' });
    expect(h.recounts[0].status).toBe('done');

    expect((await mgr('POST', `/api/rounds/${roundId}/close`, { confirmed: true })).status).toBe(200);
    const preview = (await mgr('GET', `/api/rounds/${roundId}/sap-preview`)).body;
    expect(preview.uncountedWithStock).toBeGreaterThan(0);
    expect(preview.lines).toBe(1); // only what was counted; uncounted items are never sent
    const sent = await mgr('POST', `/api/rounds/${roundId}/send-to-sap`);
    expect(sent.status).toBe(200);
    const doc = sap.createdDocuments[0]!.lines;
    expect(doc).toEqual([{ itemCode: '1111', warehouse: '151', countedQty: 14 }]);
    expect((await mgr('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(409);
    expect((await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' })).status).toBe(409);
  });

  it('cancel keeps history and removes the quantity from totals', async () => {
    const r = (await count(alice, '1111', 9)).body.result;
    await count(alice, '1111', 2);
    expect((await bob('POST', `/api/counts/${r.actionId}/cancel`, { reason: 'x' })).status).toBe(403);
    expect((await alice('POST', `/api/counts/${r.actionId}/cancel`, { reason: 'נספר פעמיים' })).status).toBe(200);
    const h = (await mgr('GET', `/api/rounds/${roundId}/items/151/1111`)).body;
    expect(h.summary.counted).toBe(2);
    expect(h.actions).toHaveLength(2);
    expect(h.actions[0]).toMatchObject({ status: 'cancelled', cancelReason: 'נספר פעמיים' });
  });

  it('paused round rejects counts; a second round on the same warehouse opens (27.12, consolidated later)', async () => {
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'paused' });
    expect((await count(alice, '1111', 1)).body.error.code).toBe('ROUND_NOT_ACTIVE');
    const dup = await mgr('POST', '/api/rounds', { name: 'כפול', warehouses: ['151'], zones: [] });
    expect(dup.status).toBe(200);
  });

  it('reports export as xlsx', async () => {
    await count(alice, '1111', 12);
    const res = await app.inject({
      method: 'GET',
      url: `/api/rounds/${roundId}/reports/differences`,
      headers: { cookie: (await login('admin', '9999')).cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });

  it('exports the whole round as one workbook (summary + every report), managers only', async () => {
    const admin = (await login('admin', '9999')).cookie;
    const res = await app.inject({ method: 'GET', url: `/api/rounds/${roundId}/export.xlsx`, headers: { cookie: admin } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toContain(`round-${roundId}-all-`);
    const wb = new (await import('exceljs')).default.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    const names = wb.worksheets.map((w) => w.name);
    expect(names[0]).toBe('סיכום');
    expect(names).toContain('דוח הפרשים');
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(12);
    const counter = (await login('alice', '1111')).cookie;
    expect((await app.inject({ method: 'GET', url: `/api/rounds/${roundId}/export.xlsx`, headers: { cookie: counter } })).statusCode).toBe(403);
  });

  it('auth: wrong PIN rejected, lockout after 5 failures, counters cannot manage users', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', pin: '0000' } });
      expect(r.statusCode).toBe(401);
    }
    const locked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', pin: '2222' } });
    expect(locked.statusCode).toBe(429);
    expect((await alice('POST', '/api/users', { username: 'x', displayName: 'x', role: 'manager', pin: '1234' })).status).toBe(403);
  });
});

describe('phase B: exception photo and printable reports', () => {
  // Smallest valid JPEG header + filler: enough for signature validation.
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1), Buffer.from([0xff, 0xd9])]);
  const exception = (who: ReturnType<typeof call>, extra: object = {}) =>
    who('POST', `/api/rounds/${roundId}/exceptions`, { id: randomUUID(), description: 'קרטון ללא מדבקה', qty: 2, ...extra });

  it('stores a photo with the exception and serves it to managers only', async () => {
    const r = await exception(alice, { photo: `data:image/jpeg;base64,${jpeg.toString('base64')}` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.hasPhoto).toBe(true);

    const list = (await mgr('GET', `/api/rounds/${roundId}/exceptions`)).body.exceptions;
    expect(list[0].hasPhoto).toBe(1);

    const img = await mgr('GET', `/api/rounds/${roundId}/exceptions/${r.body.id}/photo`);
    expect(img.status).toBe(200);
    expect(Buffer.compare(img.body as Buffer, jpeg)).toBe(0);
    expect((await alice('GET', `/api/rounds/${roundId}/exceptions/${r.body.id}/photo`)).status).toBe(403);
  });

  it('rejects files that are not images, and saves nothing', async () => {
    const id = randomUUID();
    const bad = await alice('POST', `/api/rounds/${roundId}/exceptions`, {
      id,
      description: 'x',
      qty: 1,
      photo: Buffer.from('<script>alert(1)</script>').toString('base64'),
    });
    expect(bad.status).toBe(400);
    expect((await mgr('GET', `/api/rounds/${roundId}/exceptions`)).body.exceptions).toHaveLength(0);
  });

  it('exception without photo still works; photo endpoint says there is none', async () => {
    const r = await exception(alice);
    expect(r.body.hasPhoto).toBe(false);
    expect((await mgr('GET', `/api/rounds/${roundId}/exceptions/${r.body.id}/photo`)).status).toBe(404);
  });

  it('report data for the printable page matches the Excel source', async () => {
    await count(alice, '1111', 12);
    const rep = (await mgr('GET', `/api/rounds/${roundId}/report-data/differences`)).body;
    expect(rep.title).toBe('דוח הפרשים');
    expect(rep.round.id).toBe(roundId);
    const row = rep.sections[0].rows.find((r: { itemCode: string; warehouse: string }) => r.itemCode === '1111' && r.warehouse === '151');
    expect(row).toMatchObject({ sapQty: 35, finalQty: 12, diff: -23 });
    expect((await mgr('GET', `/api/rounds/${roundId}/report-data/nope`)).status).toBe(404);
    expect((await alice('GET', `/api/rounds/${roundId}/report-data/differences`)).status).toBe(403);
  });
});

describe('items list: counted filter and sorting (Moti 29/11)', () => {
  it('"counted" shows only items counted at least once; default sort puts the same SKU in both warehouses together', async () => {
    await count(alice, 'OIG-1007', 3);
    await mgr('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode: '1111', qty: 4, warehouse: '15' });
    const counted = (await mgr('GET', `/api/rounds/${roundId}/items?filter=counted`)).body.items;
    expect(counted.map((i: { itemCode: string; warehouse: string }) => `${i.itemCode}/${i.warehouse}`)).toEqual(['1111/15', 'OIG-1007/151']);

    const all = (await mgr('GET', `/api/rounds/${roundId}/items`)).body.items as { itemCode: string; warehouse: string }[];
    const idx = all.findIndex((i) => i.itemCode === '1111');
    expect([all[idx]!.warehouse, all[idx + 1]!.itemCode, all[idx + 1]!.warehouse]).toEqual(['15', '1111', '151']);
  });

  it('"recent" puts the last counted item first', async () => {
    await count(alice, 'OIG-1007', 1);
    await new Promise((r) => setTimeout(r, 5));
    await count(alice, 'OIG-1014', 1);
    const recent = (await mgr('GET', `/api/rounds/${roundId}/items?sort=recent`)).body.items;
    expect(recent.slice(0, 2).map((i: { itemCode: string }) => i.itemCode)).toEqual(['OIG-1014', 'OIG-1007']);
  });
});

describe('close for review, then two SAP steps by the authorised user only (Izik 17/12)', () => {
  const close = (extra: object = {}) => mgr('POST', `/api/rounds/${roundId}/close`, { confirmed: true, ...extra });

  it('closing never sends anything to SAP; uncounted items are never sent (no zeroing)', async () => {
    await count(alice, '1111', 33); // 151: SAP 35 -> 33
    await count(alice, '2222', 8); // 151: SAP 0 -> 8
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect((await mgr('POST', `/api/rounds/${roundId}/close`, { confirmed: false })).status).toBe(400);
    const done = await close();
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.round.status).toBe('closed');
    expect(sap.createdDocuments).toHaveLength(0);

    expect((await mgr('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    expect(sap.createdDocuments[0]!.lines).toEqual([
      { itemCode: '1111', warehouse: '151', countedQty: 33 },
      { itemCode: '2222', warehouse: '151', countedQty: 8 },
    ]);
  });

  it('blocks on open recounts and on SAP movements without acknowledgement; nothing is closed', async () => {
    await count(alice, '1111', 30);
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await mgr('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    const blocked = await close();
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.blockers[0].code).toBe('OPEN_RECOUNTS');

    await mgr('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 30 });
    sap.simulateMovement('1111', '151', -1);
    expect((await close()).body.error.code).toBe('FREEZE_VIOLATION');
    expect((await mgr('GET', `/api/rounds/${roundId}`)).body.round.status).toBe('review');
    expect((await close({ acknowledgeMovements: true, note: 'נבדק' })).status).toBe(200);
    expect(sap.createdDocuments).toHaveLength(0);
  });

  it('only a user listed in SAP_POSTERS can send or post; other managers only review', async () => {
    const motiId = (await mgr('POST', '/api/users', { username: 'moti', displayName: 'מוטי', role: 'manager', pin: '385172' })).body.user.id;
    expect(motiId).toBeGreaterThan(0);
    const moti = call((await login('moti', '385172')).cookie);
    expect((await moti('GET', '/api/auth/me')).body.user.canPostSap).toBe(false);
    expect((await mgr('GET', '/api/auth/me')).body.user.canPostSap).toBe(true);
    await count(alice, '1111', 33);
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect((await moti('POST', `/api/rounds/${roundId}/close`, { confirmed: true })).status).toBe(200);
    expect((await moti('GET', `/api/rounds/${roundId}/sap-preview`)).status).toBe(200);
    expect((await moti('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(403);
    expect(sap.createdDocuments).toHaveLength(0);
    expect((await mgr('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    expect((await moti('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' })).status).toBe(403);
    expect(sap.postings).toHaveLength(0);
  });

  it('final posting needs the typed confirmation, updates stock once, and leaves serial items with a variance for SAP', async () => {
    await count(alice, '1111', 33); // 151: 35 -> 33
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await close();
    await mgr('POST', `/api/rounds/${roundId}/send-to-sap`);
    const preview = (await mgr('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(preview).toMatchObject({ enabled: true, open: true, unitsDown: 2, unitsUp: 0 });
    expect(preview.post).toHaveLength(1);
    expect(sap.postings).toHaveLength(0);

    expect((await mgr('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'כן' })).status).toBe(400);
    expect(sap.postings).toHaveLength(0);
    const posted = await mgr('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(sap.postings[0]!.lines).toEqual([{ lineNum: 0, itemCode: '1111', warehouse: '151', countedQty: 33, uomCode: 'ידני' }]);
    expect((await mgr('GET', `/api/rounds/${roundId}`)).body.round).toMatchObject({ sapPostingNum: posted.body.docNum, sapPostedBy: 'מנהל מערכת' });
    expect((await mgr('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' })).status).toBe(409);
    expect(sap.postings).toHaveLength(1);
  });

  it('a counter marks "finished", can continue later; a recount sends the counter back to work', async () => {
    await count(alice, '1111', 30);
    const fin = await alice('POST', `/api/rounds/${roundId}/finished`, { finished: true });
    expect(fin.status).toBe(200);
    expect(fin.body.assignment.finishedAt).toBeTruthy();
    const team = () => mgr('GET', `/api/rounds/${roundId}`).then((r) => r.body.assignments as { userId: number; finishedAt: string | null }[]);
    expect((await team()).find((a) => a.userId === aliceId)!.finishedAt).toBeTruthy();
    // continuing to count clears it
    await count(alice, '1111', 1);
    expect((await team()).find((a) => a.userId === aliceId)!.finishedAt).toBeNull();
    // finished again, then the manager asks her to recount
    await alice('POST', `/api/rounds/${roundId}/finished`, { finished: true });
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await mgr('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: aliceId });
    expect((await team()).find((a) => a.userId === aliceId)!.finishedAt).toBeNull();
    expect(sap.createdDocuments).toHaveLength(0);
    // a manager without an assignment cannot mark finished
    expect((await mgr('POST', `/api/rounds/${roundId}/finished`, { finished: true })).status).toBe(400);
  });

  it('close-check is read-only: no status change, no audit entry, no SAP document', async () => {
    await count(alice, '1111', 35);
    await mgr('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    const before = (await mgr('GET', `/api/rounds/${roundId}`)).body.round;
    const actionsBefore = (await mgr('GET', `/api/rounds/${roundId}/dashboard`)).body.recent.length;
    for (let i = 0; i < 3; i++) expect((await mgr('GET', `/api/rounds/${roundId}/close-check`)).status).toBe(200);
    expect((await mgr('GET', `/api/rounds/${roundId}`)).body.round).toEqual(before);
    expect((await mgr('GET', `/api/rounds/${roundId}/dashboard`)).body.recent.length).toBe(actionsBefore);
    expect(sap.createdDocuments).toHaveLength(0);
  });
});
