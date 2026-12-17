import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

describe('parallel rounds (Izik 17/12)', () => {
  it('a round on another warehouse opens while the first is still open; the same warehouse is blocked', async () => {
    const services = createServices(openDatabase(':memory:'), new MockSapGateway(), {
      warehouses: [
        { code: '15', name: 'מעבדה' },
        { code: '3', name: 'עודפים' },
      ],
    });
    await services.users.ensureBootstrapAdmin('admin', '9999');
    const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const open = (name: string, wh: string) =>
      app.inject({ method: 'POST', url: '/api/rounds', headers: { cookie }, payload: { name, warehouses: [wh], zones: [{ warehouse: wh, name: 'A' }] } });
    expect((await open('עודפים', '3')).statusCode).toBe(200);
    expect((await open('מעבדה', '15')).statusCode).toBe(200);
    const again = await open('עודפים 2', '3');
    expect(again.statusCode).toBe(409);
    expect(again.json().error.message).toMatch(/כבר יש סבב פעיל/);
  });
});
