import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { startHttps } from '../src/https.js';
import { MockSapGateway } from '../src/sap/mock.js';

const dir = mkdtempSync(join(tmpdir(), 'tls-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt')], { stdio: 'ignore' });

let app: FastifyInstance;
async function makeApp() {
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '15', name: 'מעבדה' }] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  return buildApp({ services, sapMode: 'mock', cookieSecure: false });
}
afterEach(async () => app?.close());

const post = (port: number, path: string, body: object) =>
  new Promise<{ status: number; cookie: string }>((ok, fail) => {
    const data = JSON.stringify(body);
    const r = request(
      { host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        res.resume();
        res.on('end', () => ok({ status: res.statusCode ?? 0, cookie: String(res.headers['set-cookie'] ?? '') }));
      },
    );
    r.on('error', fail);
    r.end(data);
  });

describe('optional HTTPS listener', () => {
  it('serves the same routes over https; session cookie is not Secure-only (works on http too)', async () => {
    app = await makeApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const server = await startHttps(app, { port: 18443, host: '127.0.0.1', certFile: 'tls.crt', keyFile: 'tls.key', baseDir: dir });
    expect(server).not.toBeNull();
    const r = await post(18443, '/api/auth/login', { username: 'admin', pin: '9999' });
    expect(r.status).toBe(200);
    expect(r.cookie).not.toMatch(/;\s*Secure/i);
  });

  it('missing cert files: warns and stays HTTP-only, never throws', async () => {
    app = await makeApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    expect(await startHttps(app, { port: 18444, host: '127.0.0.1', certFile: 'nope.crt', keyFile: 'nope.key', baseDir: dir })).toBeNull();
    expect(await startHttps(app, { port: undefined, host: '127.0.0.1', certFile: 'tls.crt', keyFile: 'tls.key', baseDir: dir })).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/meta' })).statusCode).toBeLessThan(500);
  });
});
