/**
 * Second review of 19.12 (five bug hunters + a red team): wrong quantities that could reach SAP, a lost SAP answer
 * followed by a retry, blind-count leaks, and ways round the user rules and the login lockout.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import type { InventoryCountingInput } from '../src/sap/types.js';
import { localDate } from '../src/domain/rounds.js';

/** SAP does the work, then the answer is lost (timeout / restart) - once. */
class LostAnswerSap extends MockSapGateway {
  loseCounting = false;
  losePosting = false;
  override async createInventoryCounting(input: InventoryCountingInput) {
    const r = await super.createInventoryCounting(input);
    if (this.loseCounting) {
      this.loseCounting = false;
      throw new Error('socket hang up');
    }
    return r;
  }
  override async createInventoryPosting(input: Parameters<MockSapGateway['createInventoryPosting']>[0]) {
    const r = await super.createInventoryPosting(input);
    if (this.losePosting) {
      this.losePosting = false;
      throw new Error('timeout');
    }
    return r;
  }
}

let app: FastifyInstance;
let sap: LostAnswerSap;
let roundId: number;
let admin: ReturnType<typeof call>;
let moti: ReturnType<typeof call>;
let maly: ReturnType<typeof call>;
let k1: ReturnType<typeof call>;
let k2: ReturnType<typeof call>;
let ids: Record<string, number>;
let services: ReturnType<typeof createServices>;

async function login(username: string, pin: string, remoteAddress?: string, xff?: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, pin },
    ...(remoteAddress ? { remoteAddress } : {}),
    headers: xff ? { 'x-forwarded-for': xff } : {},
  });
  return res;
}
async function session(username: string, pin: string) {
  const res = await login(username, pin);
  expect(res.statusCode, res.body).toBe(200);
  return `ic_session=${res.cookies.find((x) => x.name === 'ic_session')!.value}`;
}
function call(cookie: string) {
  return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object, headers: { cookie } });
    return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : null };
  };
}
const count = (who: ReturnType<typeof call>, itemCode: string, qty: number, extra: object = {}) =>
  who('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode, qty, ...extra });
const item = async (itemCode: string) => (await admin('GET', `/api/rounds/${roundId}/items/151/${itemCode}`)).body;

beforeEach(async () => {
  sap = new LostAnswerSap();
  services = createServices(openDatabase(':memory:'), sap, {
    warehouses: [{ code: '151', name: 'צבר' }],
    sapPosters: ['maly'],
    userAdmins: ['admin', 'moti'],
    allowPosting: true,
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  await services.users.create(null, { username: 'maly', displayName: 'מלי', role: 'manager', pin: '482913' });
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  admin = call(await session('admin', '9999'));
  ids = {};
  for (const [username, role, pin] of [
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
  moti = call(await session('moti', '615290'));
  maly = call(await session('maly', '482913'));
  k1 = call(await session('k1', '1111'));
  k2 = call(await session('k2', '2222'));
});

const toReview = async () => expect((await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' })).status).toBe(200);
async function closeRound() {
  await toReview();
  const r = await moti('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

describe('quantities that could reach SAP wrong', () => {
  it("a counter cannot take another counter's units away with a correction", async () => {
    await count(k1, '1111', 5);
    await count(k2, '1111', 1);
    const wipe = await count(k2, '1111', -6, { correction: true, note: 'x' });
    expect(wipe.status).toBe(400);
    expect((await count(k2, '1111', -1, { correction: true, note: 'טעות' })).status).toBe(200);
    expect((await item('1111')).summary.counted).toBe(5);
  });

  it('a second recount replaces the first instead of being added to it', async () => {
    await count(k1, '1111', 10);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    await count(k1, '1111', 20);
    await admin('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 20 });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    await count(k1, '1111', 21);
    expect((await item('1111')).summary.recounted).toBe(21);
  });

  it("a counter cannot cancel his recount once the manager decided on it", async () => {
    await count(k1, '1111', 15);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k1 });
    const re = await count(k1, '1111', 12);
    await admin('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 12 });
    const undo = await k1('POST', `/api/counts/${re.body.result.actionId}/cancel`, { reason: 'טעות' });
    expect([400, 403, 409]).toContain(undo.status);
    expect((await item('1111')).summary.approvedQty).toBe(12);
  });

  it('review -> open ends open recount requests, so normal counts stay normal counts', async () => {
    await count(k1, '1111', 1);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    await admin('POST', `/api/rounds/${roundId}/status`, { status: 'open' });
    const c = await count(k2, '1111', 3);
    expect(c.body.result.type).toBe('count');
    expect((await item('1111')).summary.counted).toBe(4);
  });

  it('a recount assigned to a counter who was then disabled can be done by another counter', async () => {
    await count(k1, '1111', 1);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k2 });
    await admin('PATCH', `/api/users/${ids.k2}`, { active: false });
    expect((await count(k1, '1111', 2)).status).toBe(200);
  });

  it('a cancel that would leave a negative quantity is refused', async () => {
    const c = await count(k1, '1111', 5);
    await count(k1, '1111', -5, { correction: true, note: 'כפול' });
    expect((await k1('POST', `/api/counts/${c.body.result.actionId}/cancel`, { reason: 'טעות' })).status).toBe(400);
  });

  it('an exception for an item that is in the warehouse is refused: it is counted on the item', async () => {
    const r = await k1('POST', `/api/rounds/${roundId}/exceptions`, { id: randomUUID(), code: '1111', description: 'x', qty: 1 });
    expect(r.status).toBe(409);
  });
});

describe('managers explain what changes a count (red team)', () => {
  it('approving a quantity other than the count needs an explanation', async () => {
    await count(k1, '1111', 30);
    await toReview();
    const silent = await moti('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 35 });
    expect(silent.status).toBe(400);
    const explained = await moti('POST', `/api/rounds/${roundId}/approvals`, {
      warehouse: '151', itemCode: '1111', qty: 35, note: 'נמצאו 5 בקרטון סגור',
    });
    expect(explained.status).toBe(200);
    expect((await moti('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 30 })).status).toBe(200);
  });

  it("a manager cancelling a counter's count writes a reason", async () => {
    const c = await count(k1, '1111', 3);
    expect((await moti('POST', `/api/counts/${c.body.result.actionId}/cancel`, { reason: 'x' })).status).toBe(400);
    expect((await moti('POST', `/api/counts/${c.body.result.actionId}/cancel`, { reason: 'נספר פעמיים' })).status).toBe(200);
  });

  it('the audit log cannot be changed or deleted', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES (NULL,'x','y','1',NULL)").run();
    expect(() => db.exec('DELETE FROM audit_log')).toThrow(/append-only/);
    expect(() => db.exec("UPDATE audit_log SET action='z'")).toThrow(/append-only/);
  });
});

describe('blind count', () => {
  it("a counter's answer shows only his own units; notes are his own", async () => {
    await count(k1, '1111', 5);
    const mine = (await count(k2, '1111', 1)).body.result;
    expect(mine.totalCounted).toBe(1);
    await k1('POST', `/api/rounds/${roundId}/notes`, { id: randomUUID(), itemCode: '1111', text: 'ספרתי 5' });
    const seen = await k2('GET', `/api/rounds/${roundId}/notes?itemCode=1111`);
    expect(seen.body.notes).toHaveLength(0);
    const mgr = await admin('GET', `/api/rounds/${roundId}/notes?itemCode=1111&warehouse=151`);
    expect(mgr.body.notes).toHaveLength(1);
  });
});

describe('SAP: a lost answer is never sent twice', () => {
  it('send: SAP made the document but the answer was lost; the retry takes it over', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    sap.loseCounting = true;
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(502);
    // reopening would allow a second, different document: SAP is asked first
    const reopen = await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect(reopen.status).toBe(409);
    expect(sap.createdDocuments).toHaveLength(1);
    const again = await maly('POST', `/api/rounds/${roundId}/send-to-sap`);
    expect(again.status).toBe(409); // already recorded as sent by the reopen check
    expect(sap.createdDocuments).toHaveLength(1);
    const r = (await admin('GET', `/api/rounds/${roundId}`)).body.round;
    expect(r.sapDocNum).toBe(sap.createdDocuments[0]!.docEntry);
  });

  it('send: the retry right after a lost answer adopts the document', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    sap.loseCounting = true;
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(502);
    const again = await maly('POST', `/api/rounds/${roundId}/send-to-sap`);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(sap.createdDocuments).toHaveLength(1);
  });

  it('posting: a lost answer is recorded as posted, once', async () => {
    await count(k1, '1111', 30);
    await closeRound();
    expect((await maly('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    sap.losePosting = true;
    const body = { confirmed: true, confirmText: 'עדכון מלאי' };
    const p = await maly('POST', `/api/rounds/${roundId}/post-to-sap`, body);
    expect(p.status).toBe(200); // found in SAP right after the failure
    expect(sap.postings).toHaveLength(1);
    expect((await maly('POST', `/api/rounds/${roundId}/post-to-sap`, body)).status).toBe(409);
    expect(sap.postings).toHaveLength(1);
  });

  it('the count date is the date in Israel', () => {
    expect(localDate(new Date('2026-12-19T23:30:00Z'))).toBe('2026-12-20');
  });
});

describe('users and login (second review)', () => {
  it('promoting a counter to manager needs a new manager PIN in the same step', async () => {
    const r = await admin('POST', '/api/users', { username: 'k3', displayName: 'k3', role: 'counter', pin: '3333' });
    const promote = await admin('PATCH', `/api/users/${r.body.user.id}`, { role: 'manager' });
    expect(promote.status).toBe(400); // a new manager PIN is required with the promotion
    expect((await admin('PATCH', `/api/users/${r.body.user.id}`, { role: 'manager', pin: '583920' })).status).toBe(200);
  });

  it('moti cannot rename admin', async () => {
    const adminId = (await admin('GET', '/api/users')).body.users.find((u: { username: string }) => u.username === 'admin').id;
    expect((await moti('PATCH', `/api/users/${adminId}`, { displayName: 'HACKED' })).status).toBe(403);
  });

  it('five wrong current PINs on "change my PIN" end the session', async () => {
    for (let i = 0; i < 4; i++) {
      expect((await k1('POST', '/api/auth/pin', { currentPin: '0000', newPin: '4444' })).status).toBe(401);
    }
    await k1('POST', '/api/auth/pin', { currentPin: '0000', newPin: '4444' });
    expect((await k1('GET', '/api/auth/me')).status).toBe(401);
  });

  it('a forged X-Forwarded-For from a LAN client does not reset the lockout', async () => {
    for (let i = 0; i < 5; i++) await login('k1', '0000', '192.168.0.50', `5.5.5.${i}`);
    const locked = await login('k1', '1111', '192.168.0.50', '9.9.9.9');
    expect(locked.statusCode).toBe(429);
  });

  it('failed logins for made-up names through the local proxy do not lock everyone out', async () => {
    for (let i = 0; i < 40; i++) await login(`ghost${i}`, '0000');
    expect((await login('admin', '9999')).statusCode).toBe(200);
  });
});

describe("Moti's 17.12 items 2 and 3", () => {
  it('in review a counter lists only the recounts he may do, with the manager note', async () => {
    await count(k1, '1111', 10);
    await count(k1, 'OIG-1000', 3);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111', assignedTo: ids.k1, note: 'בדוק מדף עליון' });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: 'OIG-1007', assignedTo: ids.k2 });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: 'OIG-1014' });
    const mine = (await k1('GET', `/api/rounds/${roundId}/search?q=`)).body.items as { itemCode: string; recountNote?: string }[];
    expect(mine.map((i) => i.itemCode).sort()).toEqual(['1111', 'OIG-1014']);
    expect(mine.find((i) => i.itemCode === '1111')!.recountNote).toBe('בדוק מדף עליון');
    // k2 disabled -> his recount becomes anyone's
    await admin('PATCH', `/api/users/${ids.k2}`, { active: false });
    const after = (await k1('GET', `/api/rounds/${roundId}/search?q=`)).body.items as { itemCode: string }[];
    expect(after.map((i) => i.itemCode).sort()).toEqual(['1111', 'OIG-1007', 'OIG-1014']);
    // a manager still sees the full list
    const all = (await moti('GET', `/api/rounds/${roundId}/search?q=&warehouse=151`)).body.items as unknown[];
    expect(all.length).toBeGreaterThan(3);
  });

  it('recount filters split "with the counter" from "back, waiting for approval"', async () => {
    await count(k1, '1111', 10);
    await toReview();
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: '1111' });
    await admin('POST', `/api/rounds/${roundId}/recounts`, { warehouse: '151', itemCode: 'OIG-1007' });
    await count(k1, '1111', 9);
    const codes = async (f: string) =>
      ((await admin('GET', `/api/rounds/${roundId}/items?filter=${f}`)).body.items as { itemCode: string }[]).map((i) => i.itemCode);
    expect(await codes('recount_wait')).toEqual(['OIG-1007']);
    expect(await codes('recount_back')).toEqual(['1111']);
    await admin('POST', `/api/rounds/${roundId}/approvals`, { warehouse: '151', itemCode: '1111', qty: 9 });
    expect(await codes('recount_back')).toEqual([]);
  });
});
