import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

async function setup() {
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '3', name: 'עודפים' }] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const r = await app.inject({ method: 'POST', url: '/api/rounds', headers: { cookie }, payload: { name: 'ס', warehouses: ['3'], zones: [{ warehouse: '3', name: 'A' }] } });
  const id = r.json().round?.id ?? r.json().id;
  return { app, cookie, id };
}
const uuid = () => crypto.randomUUID();

describe('unknown T unit: description from the TEST company (Izik 17/12)', () => {
  it('finds the unit by serial in the reference company (read-only)', async () => {
    const { app, cookie, id } = await setup();
    const res = await app.inject({ method: 'GET', url: `/api/rounds/${id}/reference?code=t999001&warehouse=3`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().item).toMatchObject({ itemCode: 'T-DEMO-1', serial: 'T999001', source: 'TEST' });
    const none = await app.inject({ method: 'GET', url: `/api/rounds/${id}/reference?code=T000000&warehouse=3`, headers: { cookie } });
    expect(none.json()).toEqual({ item: null, available: true });
  });

  it('saves the unit as an exception with serial and source, once per round', async () => {
    const { app, cookie, id } = await setup();
    const report = (serial: string, qty = 1) =>
      app.inject({
        method: 'POST',
        url: `/api/rounds/${id}/exceptions`,
        headers: { cookie },
        payload: { id: uuid(), warehouse: '3', code: 'T-DEMO-1', serial, description: 'מקרר', qty, refSource: 'TEST', refItemCode: 'T-DEMO-1' },
      });
    expect((await report('T999001')).statusCode).toBe(200);
    const dup = await report('t999001');
    expect(dup.statusCode).toBe(409);
    expect((await report('T999002', 2)).statusCode).toBe(400);
    const list = await app.inject({ method: 'GET', url: `/api/rounds/${id}/exceptions`, headers: { cookie } });
    expect(list.json().exceptions[0]).toMatchObject({ serial: 'T999001', refSource: 'TEST', refItemCode: 'T-DEMO-1' });
  });
});

describe('create the item in SAP from TEST (manager, Izik 17/12)', () => {
  async function withException(allowItemCreate: boolean, refItemCode?: string) {
    const sap = new MockSapGateway();
    const services = createServices(openDatabase(':memory:'), sap, { warehouses: [{ code: '3', name: 'עודפים' }], allowItemCreate });
    await services.users.ensureBootstrapAdmin('admin', '9999');
    const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const r = await app.inject({ method: 'POST', url: '/api/rounds', headers: { cookie }, payload: { name: 'ס', warehouses: ['3'], zones: [{ warehouse: '3', name: 'A' }] } });
    const id = r.json().round?.id ?? r.json().id;
    const exId = uuid();
    await app.inject({
      method: 'POST',
      url: `/api/rounds/${id}/exceptions`,
      headers: { cookie },
      payload: { id: exId, warehouse: '3', serial: 'T999001', description: 'מקרר', qty: 1, ...(refItemCode ? { refSource: 'TEST', refItemCode } : {}) },
    });
    const create = () => app.inject({ method: 'POST', url: `/api/rounds/${id}/exceptions/${exId}/create-item`, headers: { cookie } });
    return { app, sap, cookie, id, create };
  }

  it('is off unless explicitly enabled', async () => {
    const { create, sap } = await withException(false, 'T-DEMO-1');
    expect((await create()).statusCode).toBe(403);
    expect(sap.createdItems).toEqual([]);
  });

  it('creates once, then refuses a second time', async () => {
    const { create, sap, app, cookie, id } = await withException(true, 'T-DEMO-1');
    const first = await create();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ itemCode: 'T-DEMO-1', created: true });
    expect(sap.createdItems).toEqual(['T-DEMO-1']);
    expect((await create()).statusCode).toBe(409);
    const list = await app.inject({ method: 'GET', url: `/api/rounds/${id}/exceptions`, headers: { cookie } });
    expect(list.json().exceptions[0].sapItemCode).toBe('T-DEMO-1');
  });

  it('needs an item found in TEST', async () => {
    const { create, sap } = await withException(true);
    expect((await create()).statusCode).toBe(400);
    expect(sap.createdItems).toEqual([]);
  });
});
