import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import { parseCompanyLinks } from '../src/companies.js';
import { signPass } from '../src/auth/sso.js';

const SECRET = 'x'.repeat(40);
const companies = parseCompanyLinks('oig|OIG|http://h:8081;uniko|UNIKO|http://h:8082');

async function instance(key: string, secret = SECRET) {
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '3', name: 'x' }], sapPosters: ['maly'] });
  await services.users.ensureBootstrapAdmin('admin', '123456');
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false, companyKey: key, companies, ssoSecret: secret, cookieName: `ic_${key}` });
  return { app, services };
}
const cookieOf = (res: { cookies: { name: string; value: string }[] }, name: string) => `${name}=${res.cookies.find((c) => c.name === name)!.value}`;

describe('one login for both companies (Izik 21/12)', () => {
  it('a user logged in to OIG enters Uniko without a PIN, even with no user there yet; the pass works once', async () => {
    const oig = await instance('oig');
    const uniko = await instance('uniko');
    const admin = await oig.services.users.login('admin', '123456');
    await oig.services.users.create(null, { username: 'shay', displayName: 'שי', role: 'manager', pin: '246810' });
    const login = await oig.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'shay', pin: '246810' } });
    const ho = await oig.app.inject({ method: 'POST', url: '/api/auth/handoff', payload: { to: 'uniko' }, headers: { cookie: cookieOf(login, 'ic_oig') } });
    const token = ho.json().token as string;
    expect(token).toBeTruthy();
    const r = await uniko.app.inject({ method: 'POST', url: '/api/auth/sso', payload: { token } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().user).toMatchObject({ username: 'shay', role: 'manager', displayName: 'שי' });
    const me = await uniko.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(r, 'ic_uniko') } });
    expect(me.json().user.username).toBe('shay');
    // replay of the same pass is refused
    expect((await uniko.app.inject({ method: 'POST', url: '/api/auth/sso', payload: { token } })).statusCode).toBe(401);
    // the user created by the switch has no PIN: a PIN login is refused
    await expect(uniko.services.users.login('shay', '246810')).rejects.toThrow();
    expect(admin.user.username).toBe('admin');
  });

  it('an existing user keeps his own role in the other company', async () => {
    const oig = await instance('oig');
    const uniko = await instance('uniko');
    await oig.services.users.create(null, { username: 'dana', displayName: 'דנה', role: 'manager', pin: '246810' });
    await uniko.services.users.create(null, { username: 'dana', displayName: 'דנה', role: 'counter', pin: '1357' });
    const token = signPass(SECRET, { u: 'dana', d: 'דנה', r: 'manager', f: 'oig', t: 'uniko' });
    const r = await uniko.app.inject({ method: 'POST', url: '/api/auth/sso', payload: { token } });
    expect(r.json().user.role).toBe('counter');
  });

  it('refuses a forged, foreign, expired or wrong-company pass, an inactive user and the SAP poster', async () => {
    const uniko = await instance('uniko');
    const sso = (token: string) => uniko.app.inject({ method: 'POST', url: '/api/auth/sso', payload: { token } });
    expect((await sso(signPass('y'.repeat(40), { u: 'eve', d: 'e', r: 'manager', f: 'oig', t: 'uniko' }))).statusCode).toBe(401);
    expect((await sso(signPass(SECRET, { u: 'eve', d: 'e', r: 'manager', f: 'oig', t: 'oig' }))).statusCode).toBe(401);
    expect((await sso(signPass(SECRET, { u: 'eve', d: 'e', r: 'manager', f: 'oig', t: 'uniko' }, Date.now() - 120_000))).statusCode).toBe(401);
    expect((await sso(signPass(SECRET, { u: 'maly', d: 'm', r: 'manager', f: 'oig', t: 'uniko' }))).statusCode).toBe(403);
    await uniko.services.users.create(null, { username: 'gone', displayName: 'g', role: 'counter', pin: '1357' });
    uniko.services.users['db'].prepare("UPDATE users SET active=0 WHERE username='gone'").run();
    expect((await sso(signPass(SECRET, { u: 'gone', d: 'g', r: 'counter', f: 'oig', t: 'uniko' }))).statusCode).toBe(403);
  });

  it('without SSO_SECRET the switch gives no pass and the sso route refuses', async () => {
    const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '3', name: 'x' }] });
    await services.users.ensureBootstrapAdmin('admin', '123456');
    const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false, companyKey: 'oig', companies });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '123456' } });
    const ho = await app.inject({ method: 'POST', url: '/api/auth/handoff', payload: { to: 'uniko' }, headers: { cookie: cookieOf(login, 'ic_session') } });
    expect(ho.json().token).toBeNull();
    expect((await app.inject({ method: 'POST', url: '/api/auth/sso', payload: { token: 'aaaaaaaaaaaa.bbbb' } })).statusCode).toBe(401);
  });
});
