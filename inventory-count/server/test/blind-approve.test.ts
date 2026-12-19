import { mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

// Izik 18.12: item 11 (blind count) and the no-zeroing rule on the per-item approval (item 1).
let app: FastifyInstance;
let roundId: number;
const cookies: Record<string, string> = {};
const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() };
};
const login = async (username: string, pin: string) => {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
  cookies[username] = String(r.headers['set-cookie']).split(';')[0]!;
};

beforeAll(async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'blind-')), 'items.json');
  writeFileSync(
    file,
    JSON.stringify([
      { warehouse: '15', itemCode: 'A1', itemName: 'מקרר', onHand: 3 },
      { warehouse: '15', itemCode: 'B1', itemName: 'תנור', onHand: 5 },
    ]),
  );
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(file), { warehouses: [{ code: '15', name: 'מעבדה' }] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  await login('admin', '9999');
  const aliceId = (await call('admin', 'POST', '/api/users', { username: 'alice', displayName: 'אליס', role: 'counter', pin: '1111' })).body.user.id;
  roundId = (await call('admin', 'POST', '/api/rounds', { name: 'עיוורת', warehouses: ['15'], zones: [{ warehouse: '15', name: 'A' }] })).body.round.id;
  const zoneId = (await call('admin', 'GET', `/api/rounds/${roundId}`)).body.zones[0].id;
  await call('admin', 'POST', `/api/rounds/${roundId}/assignments`, { userId: aliceId, zoneId });
  await login('alice', '1111');
});

describe('blind count and no accidental zeroing', () => {
  it('a counter gets no SAP quantity or difference after saving; a manager does', async () => {
    const c = await call('alice', 'POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode: 'A1', qty: 2 });
    expect(c.status).toBe(200);
    expect(c.body.result).toMatchObject({ qty: 2, totalCounted: 2, sapQty: null, comparison: null });
    const m = await call('admin', 'POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode: 'A1', qty: 1, warehouse: '15' });
    expect(m.body.result).toMatchObject({ sapQty: 3, comparison: 'match' });
  });

  it('approving 0 for an item nobody counted needs an explicit confirmation', async () => {
    const no = await call('admin', 'POST', `/api/rounds/${roundId}/approvals`, { warehouse: '15', itemCode: 'B1', qty: 0 });
    expect(no.status).toBe(400);
    expect(no.body.error.message).toMatch(/לא נספר/);
    const yes = await call('admin', 'POST', `/api/rounds/${roundId}/approvals`, { warehouse: '15', itemCode: 'B1', qty: 0, confirmUncountedZero: true });
    expect(yes.status).toBe(200);
    expect(yes.body.approval.approvedQty).toBe(0);
  });

  it('0 for a counted item, or any positive quantity, needs no extra confirmation', async () => {
    expect((await call('admin', 'POST', `/api/rounds/${roundId}/approvals`, { warehouse: '15', itemCode: 'A1', qty: 0, note: 'לא נמצא במדף' })).status).toBe(200);
    expect((await call('admin', 'POST', `/api/rounds/${roundId}/approvals`, { warehouse: '15', itemCode: 'A1', qty: 3, note: 'נספר שוב ידנית' })).status).toBe(200);
  });
});
