/** Izik 31.12: when SAP says why it refused a counting document, the screen says it too (the old text hid the reason). */
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import { openDocumentConflict, SapRefusedError, sapErrorText } from '../src/sap/refused.js';

const CONFLICT = '1470000497 - Item 1111 in warehouse 151 has already been added to another open document [INC1.ItemCode][line: 34]';

async function setup() {
  const db = openDatabase(':memory:');
  const sap = new MockSapGateway();
  const services = createServices(db, sap, { warehouses: [{ code: '151', name: 'צבר' }], sapPosters: ['maly'], userAdmins: ['admin'] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  await services.users.create(null, { username: 'maly', displayName: 'מלי', role: 'manager', pin: '482913' });
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const as = async (username: string, pin: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
    const cookie = `ic_session=${r.cookies.find((x) => x.name === 'ic_session')!.value}`;
    return async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const res = await app.inject({ method, url, payload, headers: { cookie } });
      return { status: res.statusCode, body: res.json() };
    };
  };
  const admin = await as('admin', '9999');
  const maly = await as('maly', '482913');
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
  const attempted = (table: string, id: number) =>
    (db.prepare(`SELECT sap_send_attempted_at a FROM ${table} WHERE id=?`).get(id) as { a: string | null }).a;
  return { sap, admin, maly, closed, attempted };
}

describe('reading the answer of SAP', () => {
  it('takes the text out of a Service Layer error, and nothing out of anything else', () => {
    expect(sapErrorText(JSON.stringify({ error: { code: -5002, message: { lang: 'en-us', value: CONFLICT } } }))).toBe(CONFLICT);
    expect(sapErrorText(JSON.stringify({ error: { message: 'plain' } }))).toBe('plain');
    expect(sapErrorText('<html>Bad gateway</html>')).toBeNull();
    expect(openDocumentConflict(CONFLICT)).toEqual({ itemCode: '1111', warehouse: '151' });
    expect(openDocumentConflict('10001 - other')).toBeNull();
  });
});

describe('a refused send', () => {
  it('names the item and the open document, and is not left as an unclear send', async () => {
    const t = await setup();
    const id = await t.closed('א');
    const spy = vi.spyOn(t.sap, 'createInventoryCounting').mockRejectedValue(new SapRefusedError('x', CONFLICT));
    vi.spyOn(t.sap, 'findOpenCountings').mockResolvedValue([174]);
    const r = await t.maly('POST', `/api/rounds/${id}/send-to-sap`);
    expect(r.body.error.message).toContain('לא נוצר מסמך ב-SAP. פריט 1111 במחסן 151 כבר נמצא במסמך ספירה 174');
    expect(t.attempted('rounds', id)).toBeNull();
    spy.mockRestore();
    expect((await t.maly('POST', `/api/rounds/${id}/send-to-sap`)).status).toBe(200);
  });

  it('works the same for a consolidation, also when the document number cannot be read', async () => {
    const t = await setup();
    const ids = [await t.closed('א'), await t.closed('ב')];
    const id = (await t.admin('POST', '/api/consolidations', { name: 'x', roundIds: ids })).body.consolidation.id;
    await t.admin('POST', `/api/consolidations/${id}/approve-all-sum`);
    vi.spyOn(t.sap, 'createInventoryCounting').mockRejectedValue(new SapRefusedError('x', CONFLICT));
    vi.spyOn(t.sap, 'findOpenCountings').mockRejectedValue(new Error('sql down'));
    const r = await t.maly('POST', `/api/consolidations/${id}/send-to-sap`);
    expect(r.body.error.message).toContain('כבר נמצא במסמך ספירה אחר, שעדיין פתוח ב-SAP');
    expect(t.attempted('consolidations', id)).toBeNull();
  });

  it('shows any other reason of SAP, and keeps checking SAP before the next send', async () => {
    const t = await setup();
    const id = await t.closed('א');
    vi.spyOn(t.sap, 'createInventoryCounting').mockRejectedValue(new SapRefusedError('x', '234000011 - Invalid value'));
    const r = await t.maly('POST', `/api/rounds/${id}/send-to-sap`);
    expect(r.body.error.message).toContain('234000011 - Invalid value');
    expect(t.attempted('rounds', id)).not.toBeNull();
  });

  it('a lost answer keeps the old text and stays unclear; driver details do not reach the screen', async () => {
    const t = await setup();
    const id = await t.closed('א');
    vi.spyOn(t.sap, 'createInventoryCounting').mockRejectedValue(new Error('Service Layer timeout 192.168.0.220'));
    const r = await t.maly('POST', `/api/rounds/${id}/send-to-sap`);
    expect(r.body.error.message).toContain('נכשלה או שהתשובה לא הגיעה');
    expect(JSON.stringify(r.body)).not.toContain('192.168');
    expect(t.attempted('rounds', id)).not.toBeNull();
  });
});
