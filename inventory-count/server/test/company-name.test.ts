import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

async function makeApp(companyName?: string) {
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '15', name: 'מעבדה' }] });
  return buildApp({ services, sapMode: 'mock', companyName, cookieSecure: false });
}

describe('company name per instance', () => {
  it('health shows the company before login', async () => {
    const app = await makeApp('OIG');
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.json().companyName).toBe('OIG');
    await app.close();
  });
  it('is null when not configured', async () => {
    const app = await makeApp();
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json().companyName).toBeNull();
    await app.close();
  });
});

describe('session cookie per instance', () => {
  it('uses the configured cookie name, so two instances on one host do not log each other out', async () => {
    const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '15', name: 'מעבדה' }] });
    await services.users.ensureBootstrapAdmin('admin', '9999');
    const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false, cookieName: 'ic_session_oig' });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
    const set = String(login.headers['set-cookie']);
    expect(set).toMatch(/^ic_session_oig=/);
    const token = set.split(';')[0]!.split('=')[1]!;
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { ic_session_oig: token } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { ic_session: token } })).statusCode).toBe(401);
    await app.close();
  });
});
