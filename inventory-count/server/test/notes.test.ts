import { mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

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
  const file = join(mkdtempSync(join(tmpdir(), 'notes-')), 'items.json');
  writeFileSync(
    file,
    JSON.stringify([
      { warehouse: '15', itemCode: 'A1', itemName: 'מקרר', onHand: 3 },
      { warehouse: '15', itemCode: 'Z0', itemName: 'תנור ביתרה אפס', onHand: 0 },
      { warehouse: '16', itemCode: 'B1', itemName: 'מיקרו', onHand: 1 },
    ]),
  );
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(file), {
    warehouses: [{ code: '15', name: 'מעבדה' }, { code: '16', name: 'תצוגה' }],
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  await login('admin', '9999');
  const aliceId = (await call('admin', 'POST', '/api/users', { username: 'alice', displayName: 'אליס', role: 'counter', pin: '1111' })).body.user.id;
  const r = await call('admin', 'POST', '/api/rounds', { name: 'הערות', warehouses: ['15', '16'], zones: [{ warehouse: '15', name: 'A' }] });
  roundId = r.body.round.id;
  const zoneId = (await call('admin', 'GET', `/api/rounds/${roundId}`)).body.zones[0].id;
  await call('admin', 'POST', `/api/rounds/${roundId}/assignments`, { userId: aliceId, zoneId });
  await login('alice', '1111');
});

describe('counter notes next to an item (Izik 18.12: shown to reviewers on screen, no mail)', () => {
  it('a counter writes a note; it never changes a quantity; a retry with the same id is one note', async () => {
    const id = randomUUID();
    const a = await call('alice', 'POST', `/api/rounds/${roundId}/notes`, { id, itemCode: 'A1', text: '  קרטון פגום  ' });
    expect(a.status).toBe(200);
    expect(a.body.note).toMatchObject({ id, text: 'קרטון פגום', userName: 'אליס' });
    expect((await call('alice', 'POST', `/api/rounds/${roundId}/notes`, { id, itemCode: 'A1', text: 'קרטון פגום' })).status).toBe(200);
    expect((await call('alice', 'GET', `/api/rounds/${roundId}/notes?itemCode=A1`)).body.notes).toHaveLength(1);
    const items = (await call('admin', 'GET', `/api/rounds/${roundId}/items?filter=all`)).body.items as { itemCode: string; counted: number | null; notes: number }[];
    expect(items.find((i) => i.itemCode === 'A1')).toMatchObject({ counted: null, notes: 1 });
  });

  it('a note on a zero-stock item makes it visible to the reviewers, under the "notes" filter', async () => {
    await call('alice', 'POST', `/api/rounds/${roundId}/notes`, { id: randomUUID(), itemCode: 'Z0', text: 'נמצא מאחורי המדף' });
    const withNotes = (await call('admin', 'GET', `/api/rounds/${roundId}/items?filter=notes`)).body.items.map((i: { itemCode: string }) => i.itemCode);
    expect(withNotes.sort()).toEqual(['A1', 'Z0']);
    const h = (await call('admin', 'GET', `/api/rounds/${roundId}/items/15/Z0`)).body;
    expect(h.notes.map((n: { text: string }) => n.text)).toEqual(['נמצא מאחורי המדף']);
  });

  it('refuses: empty, too long, an item not in the warehouse, another warehouse for a counter', async () => {
    const post = (b: Record<string, unknown>) => call('alice', 'POST', `/api/rounds/${roundId}/notes`, { id: randomUUID(), ...b });
    expect((await post({ itemCode: 'A1', text: '   ' })).status).toBe(400);
    expect((await post({ itemCode: 'A1', text: 'x'.repeat(301) })).status).toBe(400);
    expect((await post({ itemCode: 'NOPE', text: 'x' })).status).toBe(404);
    expect((await post({ itemCode: 'B1', warehouse: '16', text: 'x' })).status).toBe(403);
  });

  it('the notes report lists every note', async () => {
    const r = await call('admin', 'GET', `/api/rounds/${roundId}/report-data/notes`);
    expect(r.status).toBe(200);
    expect(r.body.sections[0].rows.map((x: { text: string }) => x.text).sort()).toEqual(['נמצא מאחורי המדף', 'קרטון פגום']);
  });
});
