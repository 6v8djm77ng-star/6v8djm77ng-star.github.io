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
