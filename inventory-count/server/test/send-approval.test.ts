/** Izik 31.12: the SAP poster sends a round or a consolidation only after an approver allowed it. */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

async function setup(sapApprovers = ['admin']) {
  const db = openDatabase(':memory:');
  const sap = new MockSapGateway();
  const services = createServices(db, sap, {
    warehouses: [{ code: '151', name: 'צבר' }],
    sapPosters: ['maly'],
    sapApprovers,
    userAdmins: ['admin', 'moti'],
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  await services.users.create(null, { username: 'maly', displayName: 'מלי', role: 'manager', pin: '482913' });
  await services.users.create(null, { username: 'moti', displayName: 'מוטי', role: 'manager', pin: '482914' });
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const as = async (username: string, pin: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
    const cookie = `ic_session=${r.cookies.find((x) => x.name === 'ic_session')!.value}`;
    return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
      const res = await app.inject({ method, url, payload, headers: { cookie } });
      return { status: res.statusCode, body: res.json() };
    };
  };
  const [admin, maly, moti] = [await as('admin', '9999'), await as('maly', '482913'), await as('moti', '482914')];
  const u = await admin('POST', '/api/users', { username: 'k1', displayName: 'k1', role: 'counter', pin: '1111' });
  const k1 = await as('k1', '1111');
  const closed = async (name: string) => {
    const id = (await admin('POST', '/api/rounds', { name, warehouses: ['151'], zones: [{ warehouse: '151', name: 'A' }] })).body.round.id as number;
    const zone = (await admin('GET', `/api/rounds/${id}`)).body.zones[0].id;
    await admin('POST', `/api/rounds/${id}/assignments`, { userId: u.body.user.id, zoneId: zone });
    expect((await k1('POST', `/api/rounds/${id}/counts`, { id: randomUUID(), itemCode: '1111', qty: 5 })).status).toBe(200);
    await admin('POST', `/api/rounds/${id}/status`, { status: 'review' });
    expect((await admin('POST', `/api/rounds/${id}/close`, { confirmed: true })).status).toBe(200);
    return id;
  };
  const approve = (who: typeof admin, kind: string, id: number, approved = true) => who('POST', `/api/${kind}/${id}/send-approval`, { approved });
  const send = (kind: string, id: number) => maly('POST', `/api/${kind}/${id}/send-to-sap`);
  return { db, sap, admin, maly, moti, closed, approve, send };
}

describe('approval before a send to SAP', () => {
  it('a round is refused, then sent once approved; only the approver can approve', async () => {
    const t = await setup();
    const id = await t.closed('א');
    const no = await t.send('rounds', id);
    expect(no.status).toBe(409);
    expect(no.body.error.message).toContain('עוד לא אושרה');
    expect(t.sap.createdDocuments).toHaveLength(0);
    expect((await t.approve(t.maly, 'rounds', id)).status).toBe(403);
    expect((await t.approve(t.moti, 'rounds', id)).status).toBe(403);
    const ok = await t.approve(t.admin, 'rounds', id);
    expect(ok.body.round.sapApprovedAt).toBeTruthy();
    expect((await t.send('rounds', id)).status).toBe(200);
    expect(t.sap.createdDocuments).toHaveLength(1);
    expect((await t.approve(t.admin, 'rounds', id, false)).status).toBe(409);
  });

  it('taking the approval back, or reopening the round, closes the send again', async () => {
    const t = await setup();
    const id = await t.closed('א');
    await t.approve(t.admin, 'rounds', id);
    await t.approve(t.admin, 'rounds', id, false);
    expect((await t.send('rounds', id)).status).toBe(409);
    await t.approve(t.admin, 'rounds', id);
    expect((await t.admin('POST', `/api/rounds/${id}/status`, { status: 'review' })).status).toBe(200);
    expect((await t.approve(t.admin, 'rounds', id)).status).toBe(400);
    expect((await t.admin('POST', `/api/rounds/${id}/close`, { confirmed: true })).status).toBe(200);
    expect((await t.send('rounds', id)).status).toBe(409);
  });

  it('a consolidation has its own approval, lost when a decision in it changes', async () => {
    const t = await setup();
    const ids = [await t.closed('א'), await t.closed('ב')];
    await t.approve(t.admin, 'rounds', ids[0]!);
    const id = (await t.admin('POST', '/api/consolidations', { name: 'x', roundIds: ids })).body.consolidation.id as number;
    expect((await t.approve(t.admin, 'consolidations', id)).status).toBe(400); // an item counted twice is undecided
    await t.admin('POST', `/api/consolidations/${id}/approve-all-sum`);
    expect((await t.send('consolidations', id)).status).toBe(409);
    expect((await t.approve(t.moti, 'consolidations', id)).status).toBe(403);
    expect((await t.approve(t.admin, 'consolidations', id)).body.consolidation.sapApprovedAt).toBeTruthy();
    await t.moti('POST', `/api/consolidations/${id}/choose`, { warehouse: '151', itemCode: '1111', source: String(ids[0]) });
    expect((await t.send('consolidations', id)).status).toBe(409);
    await t.approve(t.admin, 'consolidations', id);
    expect((await t.send('consolidations', id)).status).toBe(200);
  });

  it('released after a send: a new approval is needed', async () => {
    const t = await setup();
    const id = await t.closed('א');
    await t.approve(t.admin, 'rounds', id);
    const doc = (await t.send('rounds', id)).body.docEntry as number;
    t.sap.closedCountings.add(doc);
    expect((await t.maly('POST', `/api/rounds/${id}/release-from-sap`)).status).toBe(200);
    expect((await t.send('rounds', id)).status).toBe(409);
  });

  it('a lost answer from before is still looked up, but no new document is made without an approval', async () => {
    const t = await setup();
    const id = await t.closed('א');
    t.db.prepare("UPDATE rounds SET sap_send_attempted_at='2026-12-31T10:00:00Z' WHERE id=?").run(id);
    expect((await t.send('rounds', id)).status).toBe(409);
    expect(t.sap.createdDocuments).toHaveLength(0);
  });

  it('nobody becomes the approver by resetting his PIN; the screen knows the step is on; empty list = off', async () => {
    const t = await setup(['izik']);
    expect((await t.moti('POST', '/api/users', { username: 'izik', displayName: 'x', role: 'manager', pin: '583920' })).status).toBe(403);
    expect((await t.admin('GET', '/api/meta')).body.sapApproval).toBe(true);
    const off = await setup([]);
    const id = await off.closed('א');
    expect((await off.admin('GET', '/api/meta')).body.sapApproval).toBe(false);
    expect((await off.send('rounds', id)).status).toBe(200);
  });
});
