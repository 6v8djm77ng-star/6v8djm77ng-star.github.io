import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

let app: FastifyInstance;
let sap: MockSapGateway;
let cookie: string;
let roundId: number;

async function call(method: 'GET' | 'POST', url: string, payload?: object) {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  return { status: r.statusCode, body: r.json() };
}
const count = (itemCode: string, qty: number, extra: object = {}) =>
  call('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), warehouse: '3', itemCode, qty, ...extra });

beforeEach(async () => {
  sap = new MockSapGateway();
  const services = createServices(openDatabase(':memory:'), sap, {
    warehouses: [
      { code: '15', name: 'מעבדה' },
      { code: '3', name: 'עודפים' },
    ],
    sapPosters: ['admin'],
    allowPosting: true,
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  cookie = String(login.headers['set-cookie']).split(';')[0]!;
  roundId = (await call('POST', '/api/rounds', { name: 'עודפים', warehouses: ['3'], zones: [{ warehouse: '3', name: 'A' }] })).body.round.id;
});

describe('warehouse 3: count by manufacturer serial (Moti 07/12)', () => {
  it('typing a serial (any case) shows its item and which serial it is', async () => {
    const r = (await call('GET', `/api/rounds/${roundId}/lookup?code=t4492&warehouse=3`)).body;
    expect(r.item).toMatchObject({ itemCode: '022205', serialManaged: true, matchedSerial: 'T4492', serialCounted: false });
    const s = (await call('GET', `/api/rounds/${roundId}/search?q=M2041&warehouse=3`)).body.items;
    expect(s[0]).toMatchObject({ itemCode: '20216', matchedSerial: 'M2041' });
    const digits = (await call('GET', `/api/rounds/${roundId}/search?q=804417&warehouse=3`)).body.items;
    expect(digits[0]).toMatchObject({ itemCode: '20230', matchedSerial: '804417' });
  });

  it('search results show the searched serial and whether that unit was found (Moti 07/12 16:19)', async () => {
    const before = (await call('GET', `/api/rounds/${roundId}/search?q=T4489&warehouse=3`)).body.items;
    expect(before[0]).toMatchObject({ itemCode: '022205', serials: [{ serial: 'T4489', found: false }], serialsFound: 0 });
    await count('022205', 1, { serial: 'T4489' });
    const after = (await call('GET', `/api/rounds/${roundId}/search?q=t4489&warehouse=3`)).body.items;
    expect(after[0]).toMatchObject({ serials: [{ serial: 'T4489', found: true }], serialsFound: 1 });
    // Partial: every matching serial of the item, each with its own status.
    const partial = (await call('GET', `/api/rounds/${roundId}/search?q=T44&warehouse=3`)).body.items;
    expect(partial[0].serials).toEqual(
      expect.arrayContaining([
        { serial: 'T4489', found: true },
        { serial: 'T4492', found: false },
      ]),
    );
    // A description search lists no serials; the main list stays as it was.
    const byName = (await call('GET', `/api/rounds/${roundId}/search?q=${encodeURIComponent('כירת')}&warehouse=3`)).body.items;
    expect(byName.every((i: { serials?: unknown }) => !i.serials)).toBe(true);
  });

  it('each serial counts as one unit, once; totals add up per item', async () => {
    const a = await count('20216', 1, { serial: 'M1190' });
    expect(a.status).toBe(200);
    expect(a.body.result).toMatchObject({ serial: 'M1190', totalCounted: 1 });
    expect((await count('20216', 1, { serial: 'm1193' })).body.result.totalCounted).toBe(2);
    const dup = await count('20216', 1, { serial: 'M1190' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toMatch(/כבר נספר/);
    expect((await call('GET', `/api/rounds/${roundId}/lookup?code=M1190&warehouse=3`)).body.item.serialCounted).toBe(true);
  });

  it('rejects: no serial, quantity other than 1, serial of another item, unknown serial', async () => {
    expect((await count('20216', 1)).status).toBe(400);
    expect((await count('20216', 2, { serial: 'M2016' })).status).toBe(400);
    expect((await count('20216', 1, { serial: 'T4492' })).status).toBe(404);
    expect((await count('20216', 1, { serial: 'X999' })).status).toBe(404);
    expect((await call('GET', `/api/rounds/${roundId}/lookup?code=X999&warehouse=3`)).body.item).toBeNull();
  });

  it('a cancelled serial can be counted again', async () => {
    const a = (await count('022206', 1, { serial: 'T4530' })).body.result;
    expect((await call('POST', `/api/counts/${a.actionId}/cancel`, { reason: 'טעות' })).status).toBe(200);
    expect((await count('022206', 1, { serial: 'T4530' })).status).toBe(200);
  });

  it('SAP counting document carries the serials found, per item (Maly 22.12)', async () => {
    await count('022205', 1, { serial: 'T4492' });
    await count('20216', 1, { serial: 'M1190' });
    await count('20216', 1, { serial: 'M2016' });
    await call('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    expect((await call('POST', `/api/rounds/${roundId}/close`, { confirmed: true })).status).toBe(200);
    expect((await call('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    expect(sap.createdDocuments[0]!.lines).toEqual([
      { itemCode: '022205', warehouse: '3', countedQty: 1, serials: [{ serial: 'T4492', mnfSerial: 'T4492' }] },
      {
        itemCode: '20216',
        warehouse: '3',
        countedQty: 2,
        serials: [
          { serial: 'M1190', mnfSerial: 'M1190' },
          { serial: 'M2016', mnfSerial: 'M2016' },
        ],
      },
    ]);
  });

  it('a cancelled serial is not sent to SAP', async () => {
    const a = (await count('20216', 1, { serial: 'M1190' })).body.result;
    await call('POST', `/api/counts/${a.actionId}/cancel`, { reason: 'טעות' });
    await count('20216', 1, { serial: 'M1193' });
    await call('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await call('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
    expect((await call('POST', `/api/rounds/${roundId}/send-to-sap`)).status).toBe(200);
    expect(sap.createdDocuments[0]!.lines.find((l) => l.itemCode === '20216')!.serials).toEqual([{ serial: 'M1193', mnfSerial: 'M1193' }]);
  });

  it('posting leaves a serial item with a variance for manual posting in SAP (serials are chosen there)', async () => {
    await count('022205', 1, { serial: 'T4492' }); // SAP 2 -> counted 1
    await count('022206', 1, { serial: 'T4530' }); // SAP 1 -> counted 1, no variance
    await call('POST', `/api/rounds/${roundId}/status`, { status: 'review' });
    await call('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
    await call('POST', `/api/rounds/${roundId}/send-to-sap`);
    const pv = (await call('GET', `/api/rounds/${roundId}/posting-preview`)).body;
    expect(pv.manual.map((l: { itemCode: string }) => l.itemCode)).toEqual(['022205']);
    expect(pv.post.map((l: { itemCode: string }) => l.itemCode)).toEqual(['022206']);
    const r = await call('POST', `/api/rounds/${roundId}/post-to-sap`, { confirmed: true, confirmText: 'עדכון מלאי' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ lines: 1, manual: 1 });
    expect(sap.postings[0]!.lines.map((l) => l.itemCode)).toEqual(['022206']);
    const round = (await call('GET', `/api/rounds/${roundId}`)).body.round;
    expect(round.sapManualLines).toEqual([{ itemCode: '022205', warehouse: '3', countedQty: 1, inWhsQty: 2, variance: -1, reason: 'serial' }]);
  });

  it('a label whose serial SAP does not know, on an item SAP knows, goes in as an exception (Shay 31.12)', async () => {
    const report = (extra: object) =>
      call('POST', `/api/rounds/${roundId}/exceptions`, { id: randomUUID(), warehouse: '3', code: '20216', description: 'mixer', qty: 1, ...extra });
    expect((await count('20216', 1, { serial: 'T4562' })).status).toBe(404);
    expect((await report({ serial: 'T4562' })).status).toBe(200);
    // still refused: no serial at all, a serial SAP knows, the same unit twice
    expect((await report({})).status).toBe(409);
    expect((await report({ serial: 'M1190' })).status).toBe(409);
    expect((await report({ serial: 't4562' })).status).toBe(409);
  });

  it('manager sees expected serials per item; the serial report lists missing, extra and found', async () => {
    await count('20216', 1, { serial: 'M1190' });
    await call('POST', `/api/rounds/${roundId}/exceptions`, {
      id: randomUUID(), warehouse: '3', code: 'T9999', description: 'כירה עם מס"ד שלא קיים', qty: 1,
    });
    const h = (await call('GET', `/api/rounds/${roundId}/items/3/20216`)).body;
    expect(h.serials).toHaveLength(6);
    expect(h.serials.filter((x: { found: boolean }) => x.found).map((x: { mnfSerial: string }) => x.mnfSerial)).toEqual(['M1190']);
    expect(h.actions[0].serial).toBe('M1190');
    const rep = (await call('GET', `/api/rounds/${roundId}/report-data/serials`)).body;
    const [, missing, extra, found] = rep.sections;
    expect(missing.rows.some((r: { mnf: string }) => r.mnf === 'M1193')).toBe(true);
    expect(missing.rows.some((r: { mnf: string }) => r.mnf === 'M1190')).toBe(false);
    expect(extra.rows.map((r: { code: string }) => r.code)).toEqual(['T9999']);
    expect(found.rows.map((r: { mnf: string }) => r.mnf)).toEqual(['M1190']);
    // one row per serial, counted or not (Moti + Maly 21/12)
    const per = (await call('GET', `/api/rounds/${roundId}/report-data/serials`)).body.sections[0];
    const mine = per.rows.filter((r: { itemCode: string }) => r.itemCode === '20216');
    expect(mine).toHaveLength(6);
    expect(mine.filter((r: { statusHe: string }) => r.statusHe === 'נספר').map((r: { mnf: string; serial: string }) => r.mnf || r.serial)).toEqual(['M1190']);
    expect(mine.filter((r: { sapAction: string }) => r.sapAction === 'להוציא')).toHaveLength(5);
    expect(per.rows.find((r: { mnf: string }) => r.mnf === 'M1190').sapAction).toBe('');
    const dif = (await call('GET', `/api/rounds/${roundId}/report-data/differences`)).body.sections[1];
    expect(dif.rows.filter((r: { itemCode: string }) => r.itemCode === '20216')).toHaveLength(6);
    const xlsx = await app.inject({ method: 'GET', url: `/api/rounds/${roundId}/reports/serials`, headers: { cookie } });
    expect(xlsx.statusCode).toBe(200);
  });
});
