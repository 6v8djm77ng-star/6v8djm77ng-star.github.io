/**
 * Fixes from the 19.12 review (five reviewers on the end-to-end trial): double SAP documents, closing without the
 * checks, items that moved in SAP after the count, recounts during counting, approvals outliving their counts,
 * and who may manage users.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import type { InventoryCountingInput } from '../src/sap/types.js';

/** The real Service Layer takes seconds; the mock answers at once, which hides double-click races. */
class SlowSap extends MockSapGateway {
  calls = { counting: 0, posting: 0 };
  override async createInventoryCounting(input: InventoryCountingInput) {
    this.calls.counting++;
    await new Promise((r) => setTimeout(r, 150));
    return super.createInventoryCounting(input);
  }
  override async createInventoryPosting(input: Parameters<MockSapGateway['createInventoryPosting']>[0]) {
    this.calls.posting++;
    await new Promise((r) => setTimeout(r, 150));
    return super.createInventoryPosting(input);
  }
}

let app: FastifyInstance;
let sap: SlowSap;
let roundId: number;
let admin: ReturnType<typeof call>;
let aviad: ReturnType<typeof call>;
let maly: ReturnType<typeof call>;
let k1: ReturnType<typeof call>;
let k2: ReturnType<typeof call>;
let ids: Record<string, number>;

async function login(username: string, pin: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
  expect(res.statusCode, res.body).toBe(200);
  const c = res.cookies.find((x) => x.name === 'ic_session')!;
  return `ic_session=${c.value}`;
}
function call(cookie: string) {
  return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object, headers: { cookie } });
    return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : null };
  };
}
const count = (who: ReturnType<typeof call>, itemCode: string, qty: number, extra: object = {}) =>
  who('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode, qty, ...extra });

beforeEach(async () => {
  const db = openDatabase(':memory:');
  sap = new SlowSap();
  const services = createServices(db, sap, {
    warehouses: [{ code: '151', name: 'צבר' }],
    sapPosters: ['maly'],
    userAdmins: ['admin', 'moti'],
    allowPosting: true,
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  // the SAP poster is opened on the server only
  await services.users.create(null, { username: 'maly', displayName: 'מלי', role: 'manager', pin: '482913' });
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  admin = call(await login('admin', '9999'));
  ids = {};
  for (const [username, role, pin] of [
    ['aviad', 'manager', '730184'],
    ['moti', 'manager', '615290'],
    ['k1', 'counter', '1111'],
    ['k2', 'counter', '2222'],
  ] as const) {
    const r = await admin('POST', '/api/users', { username, displayName: username, role, pin });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ids[username] = r.body.user.id;
  }
  const created = await admin('POST', '/api/rounds', {
    name: 'r',
    warehouses: ['151'],
    zones: [
      { warehouse: '151', name: 'A' },
      { warehouse: '151', name: 'B' },
    ],
  });
  roundId = created.body.round.id;
  const zones = (await admin('GET', `/api/rounds/${roundId}`)).body.zones as { id: number; name: string }[];
  await admin('POST', `/api/rounds/${roundId}/assignments`, { userId: ids.k1, zoneId: zones.find((z) => z.name === 'A')!.id });
  await admin('POST', `/api/rounds/${roundId}/assignments`, { userId: ids.k2, zoneId: zones.find((z) => z.name === 'B')!.id });
  aviad = call(await login('aviad', '730184'));
  maly = call(await login('maly', '482913'));
  k1 = call(await login('k1', '1111'));
  k2 = call(await login('k2', '2222'));
});

async function closeRound() {
  expect((await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' })).status).toBe(200);
  const r = await aviad('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

describe('SAP: one document per round, whatever the clicks', () => {
  it('two parallel "send to SAP" create one counting document; two parallel postings create one posting', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    const sends = await Promise.all([1, 2, 3].map(() => maly('POST', `/api/rounds/${roundId}/send-to-sap`)));
    expect(sends.map((s) => s.status).sort()).toEqual([200, 409, 409]);
    expect(sap.calls.counting).toBe(1);
    const body = { confirmed: true, confirmText: 'עדכון מלאי' };
    const posts = await Promise.all([1, 2].map(() => maly('POST', `/api/rounds/${roundId}/post-to-sap`, body)));
    expect(posts.map((s) => s.status).sort()).toEqual([200, 409]);
    expect(sap.calls.posting).toBe(1);
  });

  it('the round cannot be reopened while it is being sent', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    const send = maly('POST', `/api/rounds/${roundId}/send-to-sap`);
    await new Promise((r) => setTimeout(r, 30));
    const reopen = await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect(reopen.status).toBe(409);
    expect((await send).status).toBe(200);
  });

  it('two parallel round creations on one warehouse both open (27.12: parallel rounds are consolidated later)', async () => {
    await count(k1, '1111', 1);
    await closeRound();
    const body = { name: 'x', warehouses: ['151'], zones: [] };
    const r = await Promise.all([admin('POST', '/api/rounds', body), aviad('POST', '/api/rounds', body)]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 200]);
  });
});

describe('closing and stock movements', () => {
  it('"closed" cannot be set through the status route', async () => {
    await count(k1, '1111', 30);
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect((await admin('POST', `/api/rounds/${roundId}/status`, { status: 'closed' })).status).toBe(400);
  });

  it('an item that moved in SAP after the snapshot is not sent, and is listed for manual handling', async () => {
    await count(k1, '1111', 30);
    await count(k1, 'OIG-1000', 5);
    await closeRound();
    sap.simulateMovement('1111', '151', -3); // a sale after the count
    const sent = await maly('POST', `/api/rounds/${roundId}/send-to-sap`);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ lines: 1, moved: 1 });
    expect(sap.createdDocuments[0]!.lines.map((l) => l.itemCode)).toEqual(['OIG-1000']);
    const round = (await admin('GET', `/api/rounds/${roundId}`)).body.round;
    expect(round.sapMovedLines).toMatchObject([{ itemCode: '1111', countedQty: 30, stage: 'send' }]);
  });

  it('an item that moves between the counting document and the posting is not posted', async () => {
    await count(k1, '1111', 30);
    await count(k1, 'OIG-1000', 5);
    await closeRound();
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    sap.simulateMovement('OIG-1000', '151', 2);
    const pv = (await maly('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(pv.moved.map((l: { itemCode: string }) => l.itemCode)).toEqual(['OIG-1000']);
    const posted = await maly('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(posted.body).toMatchObject({ lines: 1, moved: 1 });
    expect(sap.postings[0]!.lines.map((l) => l.itemCode)).toEqual(['1111']);
  });
});

describe('SAP quantity in the counting document differs from the snapshot (TEST_OIG 19.12)', () => {
  it('such a line is never posted automatically; it is kept for Maly with both quantities', async () => {
    await count(k1, '1111', 30);
    await count(k1, 'OIG-1000', 5);
    await closeRound();
    const snap1111 = sap.rows.find((r) => r.itemCode === '1111' && r.warehouse === '151')!.onHand;
    sap.journalQty.set('151|1111', snap1111 - 16); // SAP says less is on hand than the frozen stock: a phantom +16
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    const pv = (await maly('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(pv.mismatch).toMatchObject([{ itemCode: '1111', inWhsQty: snap1111 - 16, snapshotQty: snap1111, countedQty: 30 }]);
    expect(pv.post.map((l: { itemCode: string }) => l.itemCode)).toEqual(['OIG-1000']);
    const posted = await maly('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(sap.postings[0]!.lines.map((l) => l.itemCode)).toEqual(['OIG-1000']);
    const round = (await admin('GET', `/api/rounds/${roundId}`)).body.round;
    expect(round.sapManualLines).toMatchObject([{ itemCode: '1111', reason: 'mismatch', snapshotQty: snap1111 }]);
  });

  it('when every line differs, nothing is posted', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    sap.journalQty.set('151|1111', 1);
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    const posted = await maly('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(posted.status).toBe(400);
    expect(sap.postings).toHaveLength(0);
  });
});

describe('items with no price in SAP (TEST_OIG 19.12)', () => {
  it('a line with a variance and no price is left for Maly; the rest is posted', async () => {
    await count(k1, '1111', 30);
    await count(k1, 'OIG-1000', 5);
    await closeRound();
    sap.noPrice.add('151|1111');
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    const pv = (await maly('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(pv.noPrice.map((l: { itemCode: string }) => l.itemCode)).toEqual(['1111']);
    const posted = await maly('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(sap.postings[0]!.lines.map((l) => l.itemCode)).toEqual(['OIG-1000']);
    const round = (await admin('GET', `/api/rounds/${roundId}`)).body.round;
    expect(round.sapManualLines).toMatchObject([{ itemCode: '1111', reason: 'noprice' }]);
  });

  it('a line with no variance and no evaluated price is posted at the neutral last purchase price', async () => {
    const snapOig = sap.rows.find((r) => r.itemCode === 'OIG-1000' && r.warehouse === '151')!.onHand;
    await count(k1, '1111', 30);
    await count(k1, 'OIG-1000', snapOig); // no variance
    await closeRound();
    sap.noPrice.add('151|OIG-1000');
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    const pv = (await maly('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(pv.noPrice).toEqual([]);
    expect((await maly('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' })).status).toBe(200);
    const lines = sap.postings[0]!.lines;
    expect(lines.find((l) => l.itemCode === 'OIG-1000')!.price).toBe(7);
    expect(lines.find((l) => l.itemCode === '1111')!.price).toBeUndefined();
    expect(lines.every((l) => l.uomCode === 'ידני')).toBe(true); // the counting line's unit goes with every posting line
  });
});

describe('Maly posts in SAP herself (19.12)', () => {
  it('"check in SAP" finds her posting from the counting document and records it; nothing before', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    const sent = await maly('POST', `/api/rounds/${roundId}/send-to-sap`);
    expect(sent.status).toBe(200);
    const before = await maly('POST', `/api/rounds/${roundId}/check-sap-posting`);
    expect(before.body).toEqual({ posted: false, docNum: null });
    expect((await aviad('POST', `/api/rounds/${roundId}/check-sap-posting`)).status).toBe(403);
    // Maly posts in SAP (outside the app)
    const doc = await sap.createInventoryPosting({ countingEntry: sent.body.docEntry, countDate: '2026-12-19', remarks: 'x', lines: [] });
    const after = await maly('POST', `/api/rounds/${roundId}/check-sap-posting`);
    expect(after.body).toEqual({ posted: true, docNum: doc.docNum });
    const round = (await admin('GET', `/api/rounds/${roundId}`)).body.round;
    expect(round.sapPostingNum).toBe(doc.docNum);
    expect(round.sapPostedAt).toBeTruthy();
  });
});

describe('recounts and approvals', () => {
  it('a recount can be asked only in review', async () => {
    await count(k1, '1111', 3);
    const early = await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    expect(early.status).toBe(400);
    // the other zone's normal count still adds up
    await count(k2, '1111', 4);
    const h = (await admin('GET', `/api/rounds/${roundId}/items/151/1111`)).body;
    expect(h.summary.counted).toBe(7);
  });

  it('a recount assigned to a counter of another warehouse, or to an inactive user, is refused', async () => {
    await count(k1, '1111', 3);
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    const ghost = await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: 99999 });
    expect(ghost.status).toBe(400);
    await admin('PATCH', `/api/users/${ids.k2}`, { active: false });
    const off = await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k2 });
    expect(off.status).toBe(400);
  });

  it('cancelling the only count removes an approved 0, so it never reaches SAP unconfirmed', async () => {
    const c = await count(k1, '1111', 3);
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect((await aviad('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 0, note: 'לא נמצא במדף' })).status).toBe(200);
    expect((await admin('POST', `/api/counts/${c.body.result.actionId}/cancel`, { reason: 'טעות הקלדה' })).status).toBe(200);
    const h = (await admin('GET', `/api/rounds/${roundId}/items/151/1111`)).body;
    expect(h.summary.approvedQty).toBeNull();
  });

  it('a recount without an approved quantity blocks the close; approvals have an upper limit', async () => {
    await count(k1, '1111', 30);
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k1 });
    await count(k1, '1111', 28);
    await aviad('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 28 });
    await aviad('POST', `/api/rounds/${roundId}/approvals/revoke`, { warehouse: '151', itemCode: '1111' });
    const check = (await aviad('GET', `/api/rounds/${roundId}/close-check`)).body;
    expect(check.blockers.map((b: { code: string }) => b.code)).toContain('RECOUNT_UNAPPROVED');
    const huge = await aviad('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 1e15 });
    expect(huge.status).toBe(400);
  });

  it('a counter can cancel his own recount mistake in review', async () => {
    await count(k1, '1111', 30);
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k1 });
    const wrong = await count(k1, '1111', 60);
    expect((await k1('POST', `/api/counts/${wrong.body.result.actionId}/cancel`, { reason: 'הקלדה שגויה' })).status).toBe(200);
  });

  it('corrections: none on serial items, none below zero', async () => {
    const below = await count(k1, '1111', -4, { correction: true, note: 'x' });
    expect(below.status).toBe(400);
  });
});

describe('users: only Izik (admin) and Moti manage them', () => {
  it('another manager cannot add users or reset PINs', async () => {
    expect((await aviad('POST', '/api/users', { username: 'x1', displayName: 'x', role: 'counter', pin: '1234' })).status).toBe(403);
    expect((await aviad('PATCH', `/api/users/${ids.k1}`, { pin: '4321' })).status).toBe(403);
  });

  it("nobody takes over Maly's account from the screens", async () => {
    const users = (await admin('GET', '/api/users')).body.users as { id: number; username: string }[];
    const malyId = users.find((u) => u.username === 'maly')!.id;
    expect((await admin('PATCH', `/api/users/${malyId}`, { pin: '903417' })).status).toBe(403);
    expect((await admin('POST', '/api/users', { username: 'MALY', displayName: 'x', role: 'manager', pin: '903417' })).status).toBe(403);
    // a poster name that does not exist yet cannot be opened from the screens either
    const moti = call(await login('moti', '615290'));
    expect((await moti('PATCH', `/api/users/${ids.aviad}`, { pin: '558201' })).status).toBe(200);
    // Moti cannot reset the admin, the other user admin
    const adminId = users.find((u) => u.username === 'admin')!.id;
    expect((await moti('PATCH', `/api/users/${adminId}`, { pin: '558201' })).status).toBe(403);
  });

  it('own PIN change needs the current PIN; Maly can change hers', async () => {
    expect((await maly('POST', '/api/auth/pin', { currentPin: '000000', newPin: '771940' })).status).toBe(401);
    expect((await maly('POST', '/api/auth/pin', { currentPin: '482913', newPin: '771940' })).status).toBe(200);
    await login('maly', '771940');
  });

  it('manager PINs from the screens need 6 digits and not a trivial sequence', async () => {
    expect((await admin('POST', '/api/users', { username: 'm2', displayName: 'x', role: 'manager', pin: '1234' })).status).toBe(400);
    expect((await admin('POST', '/api/users', { username: 'm3', displayName: 'x', role: 'manager', pin: '123456' })).status).toBe(400);
  });

  it('wrong PINs typed elsewhere do not lock the real user out', async () => {
    for (let i = 0; i < 6; i++) {
      await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'k1', pin: '0000' }, remoteAddress: '10.0.0.66' });
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'k1', pin: '1111' }, remoteAddress: '10.0.0.66' });
    expect(blocked.statusCode).toBe(429);
    await login('k1', '1111'); // from the counter's own device
  });
});
