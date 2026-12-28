import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type Db } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

let app: FastifyInstance;
let sap: MockSapGateway;
let db: Db;
let cookie: string;
let id: number;
let extra: Awaited<ReturnType<MockSapGateway['loadSnapshot']>>['rows'] = [];
let services: ReturnType<typeof createServices>;
const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: { cookie } })).json();
const find = (q: string) => get(`/api/rounds/${id}/search?q=${q}&warehouse=151`);

beforeEach(async () => {
  extra = [];
  db = openDatabase(':memory:');
  sap = new MockSapGateway();
  const load = sap.loadSnapshot.bind(sap);
  vi.spyOn(sap, 'loadSnapshot').mockImplementation(async (w) => {
    const r = await load(w);
    return { ...r, rows: [...r.rows, ...extra] };
  });
  services = createServices(db, sap, { warehouses: [{ code: '151', name: 'x' }] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const l = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  cookie = String(l.headers['set-cookie']).split(';')[0]!;
  const r = await app.inject({ method: 'POST', url: '/api/rounds', headers: { cookie }, payload: { name: 'r', warehouses: ['151'], zones: [] } });
  id = r.json().round.id;
});
const item = { warehouse: '151', itemCode: 'U600204', itemName: 'new item', barcodes: ['7290000000999'], onHand: 4 };

describe('items opened in SAP after the round was opened (Yinon 28.12)', () => {
  it('are found by code and by barcode, with the quantity of now; existing items keep the snapshot quantity', async () => {
    const before = db.prepare('SELECT item_code, sap_qty FROM snapshot_items WHERE round_id=? ORDER BY item_code').all(id) as { item_code: string }[];
    const old = before[0]!.item_code;
    extra = [item, { ...item, itemCode: old, onHand: 777, barcodes: [] }];
    expect((await find('U600204')).items.map((i: { itemCode: string }) => i.itemCode)).toEqual(['U600204']);
    expect((await get(`/api/rounds/${id}/lookup?code=7290000000999&warehouse=151`)).item.itemCode).toBe('U600204');
    const after = db.prepare("SELECT item_code, sap_qty FROM snapshot_items WHERE round_id=? AND item_code<>'U600204' ORDER BY item_code").all(id);
    expect(after).toEqual(before);
    expect(db.prepare("SELECT sap_qty q FROM snapshot_items WHERE item_code='U600204'").get()).toEqual({ q: 4 });
  });
  it('SAP is read at most once in 30 seconds, also for searches at the same time', async () => {
    const n = vi.mocked(sap.loadSnapshot).mock.calls.length;
    await Promise.all([find('nothing1'), find('nothing2')]);
    await find('nothing3');
    expect(vi.mocked(sap.loadSnapshot).mock.calls.length).toBe(n + 1);
    extra = [item];
    expect(await services.rounds.addNewItems(id, Date.now() + 31_000)).toBeGreaterThan(0);
  });
  it('a failing SAP read leaves the search working', async () => {
    vi.mocked(sap.loadSnapshot).mockRejectedValueOnce(new Error('down'));
    expect(await find('U600204')).toEqual({ items: [] });
  });
  it('a round that is not open is not changed', async () => {
    db.prepare("UPDATE rounds SET status='review' WHERE id=?").run(id);
    extra = [item];
    expect((await find('U600204')).items).toEqual([]);
  });
});
