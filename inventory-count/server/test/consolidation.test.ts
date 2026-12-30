/**
 * Izik + Maly 27.12: several rounds of the same warehouse -> one SAP counting document (EasySale-style
 * consolidation), with a manager's approval for items counted in more than one round. And deleting a round.
 */
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type Db } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import type { InventoryCountingInput } from '../src/sap/types.js';

class SlowSap extends MockSapGateway {
  calls = 0;
  override async createInventoryCounting(input: InventoryCountingInput) {
    this.calls++;
    await new Promise((r) => setTimeout(r, 120));
    return super.createInventoryCounting(input);
  }
}

let app: FastifyInstance;
let db: Db;
let sap: SlowSap;
let services: ReturnType<typeof createServices>;
let admin: ReturnType<typeof call>;
let maly: ReturnType<typeof call>;
let k1: ReturnType<typeof call>;
let k2: ReturnType<typeof call>;
let ids: Record<string, number>;

async function login(username: string, pin: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, pin } });
  expect(res.statusCode, res.body).toBe(200);
  const c = res.cookies.find((x) => x.name === 'ic_session')!;
  return `ic_session=${c.value}`;
}
function call(cookie: string) {
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object, headers: { cookie } });
    return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : null };
  };
}

async function openRound(name: string, counter: number) {
  const created = await admin('POST', '/api/rounds', { name, warehouses: ['151'], zones: [{ warehouse: '151', name: 'A' }] });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const id = created.body.round.id as number;
  const zones = (await admin('GET', `/api/rounds/${id}`)).body.zones as { id: number }[];
  expect((await admin('POST', `/api/rounds/${id}/assignments`, { userId: counter, zoneId: zones[0]!.id })).status).toBe(200);
  return id;
}
const count = (who: ReturnType<typeof call>, roundId: number, itemCode: string, qty: number) =>
  who('POST', `/api/rounds/${roundId}/counts`, { id: randomUUID(), itemCode, qty });
async function close(roundId: number) {
  expect((await admin('POST', `/api/rounds/${roundId}/status`, { status: 'review' })).status).toBe(200);
  const r = await admin('POST', `/api/rounds/${roundId}/close`, { confirmed: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

beforeEach(async () => {
  db = openDatabase(':memory:');
  sap = new SlowSap();
  services = createServices(db, sap, { warehouses: [{ code: '151', name: 'צבר' }], sapPosters: ['maly'], userAdmins: ['admin'] });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  await services.users.create(null, { username: 'maly', displayName: 'מלי', role: 'manager', pin: '482913' });
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  admin = call(await login('admin', '9999'));
  ids = {};
  for (const [username, pin] of [
    ['k1', '1111'],
    ['k2', '2222'],
  ] as const) {
    const r = await admin('POST', '/api/users', { username, displayName: username, role: 'counter', pin });
    ids[username] = r.body.user.id;
  }
  maly = call(await login('maly', '482913'));
  k1 = call(await login('k1', '1111'));
  k2 = call(await login('k2', '2222'));
});

/** Two closed rounds on warehouse 151: item 1111 counted in both (20 + 15), 2222 only in the first. */
async function twoClosedRounds() {
  const a = await openRound('צבר - צד ימין', ids.k1!);
  const b = await openRound('צבר - צד שמאל', ids.k2!);
  expect((await count(k1, a, '1111', 20)).status).toBe(200);
  expect((await count(k1, a, '2222', 1)).status).toBe(200);
  expect((await count(k2, b, '1111', 15)).status).toBe(200);
  await close(a);
  await close(b);
  return { a, b };
}

describe('several rounds in one warehouse', () => {
  it('a second round opens in a warehouse that already has an active round', async () => {
    await openRound('ראשון', ids.k1!);
    const second = await admin('POST', '/api/rounds', { name: 'שני', warehouses: ['151'], zones: [] });
    expect(second.status).toBe(200);
  });

  it('a round of a consolidation cannot be sent on its own or reopened', async () => {
    const { a, b } = await twoClosedRounds();
    const c = await admin('POST', '/api/consolidations', { name: 'צבר 27.12', roundIds: [a, b] });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect((await maly('POST', `/api/rounds/${a}/send-to-sap`)).status).toBe(409);
    expect((await admin('POST', `/api/rounds/${a}/status`, { status: 'review' })).status).toBe(409);
    // the same round cannot be in two consolidations
    const again = await admin('POST', '/api/consolidations', { name: 'שוב', roundIds: [a, b] });
    expect(again.status).toBe(409);
  });
});

describe('consolidation -> one SAP counting document', () => {
  it('sums an item counted in two rounds, but only after a manager approved it', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'צבר 27.12', roundIds: [a, b] })).body.consolidation.id;
    const view = (await admin('GET', `/api/consolidations/${id}`)).body;
    expect(view.totalLines).toBe(2);
    expect(view.pendingOverlaps).toBe(1);
    expect(view.overlaps[0]).toMatchObject({ itemCode: '1111', qty: 35, choice: null });

    const blocked = await maly('POST', `/api/consolidations/${id}/send-to-sap`);
    expect(blocked.status).toBe(400);
    expect(sap.calls).toBe(0);

    expect((await admin('POST', `/api/consolidations/${id}/approve-all-sum`)).body.pendingOverlaps).toBe(0);
    const sent = await maly('POST', `/api/consolidations/${id}/send-to-sap`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sap.createdDocuments).toHaveLength(1);
    const doc = sap.createdDocuments[0]!;
    expect(doc.ref2).toBe(`IC#C${id}`);
    expect(doc.lines.map((l) => [l.itemCode, l.countedQty])).toEqual([
      ['1111', 35],
      ['2222', 1],
    ]);
    // each round now shows the document and is locked
    const ra = (await admin('GET', `/api/rounds/${a}`)).body.round;
    expect(ra).toMatchObject({ sapDocNum: sent.body.docNum, consolidationId: id });
    expect((await admin('POST', `/api/consolidations/${id}/delete`)).status).toBe(409);
    expect((await admin('POST', `/api/rounds/${a}/delete`, { confirmText: 'צבר - צד ימין' })).status).toBe(409);
  });

  it('takes only the chosen round for an item recounted in the same place', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'x', roundIds: [a, b] })).body.consolidation.id;
    const v = await admin('POST', `/api/consolidations/${id}/choose`, { warehouse: '151', itemCode: '1111', source: String(b) });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.overlaps[0]).toMatchObject({ qty: 15, choice: String(b) });
    // a round that did not count the item cannot be chosen
    expect((await admin('POST', `/api/consolidations/${id}/choose`, { warehouse: '151', itemCode: '2222', source: String(b) })).status).toBe(400);
    expect((await maly('POST', `/api/consolidations/${id}/send-to-sap`)).status).toBe(200);
    expect(sap.createdDocuments[0]!.lines.find((l) => l.itemCode === '1111')!.countedQty).toBe(15);
  });

  it('three parallel sends create one document; only the SAP poster may send', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'x', roundIds: [a, b] })).body.consolidation.id;
    await admin('POST', `/api/consolidations/${id}/approve-all-sum`);
    expect((await admin('POST', `/api/consolidations/${id}/send-to-sap`)).status).toBe(403);
    const r = await Promise.all([1, 2, 3].map(() => maly('POST', `/api/consolidations/${id}/send-to-sap`)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    expect(sap.calls).toBe(1);
  });

  it('a send whose answer was lost is found in SAP, never repeated', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'x', roundIds: [a, b] })).body.consolidation.id;
    await admin('POST', `/api/consolidations/${id}/approve-all-sum`);
    // the document was created in SAP but the answer never arrived
    await sap.createInventoryCounting({ reference: 'x', ref2: `IC#C${id}`, countDate: '2026-12-27', lines: [] });
    db.prepare("UPDATE consolidations SET sap_send_attempted_at='2026-12-27T08:00:00Z' WHERE id=?").run(id);
    const before = sap.calls;
    const r = await maly('POST', `/api/consolidations/${id}/send-to-sap`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.adopted).toBe(true);
    expect(sap.calls).toBe(before);
  });

  it('cancelling a consolidation frees its rounds', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'x', roundIds: [a, b] })).body.consolidation.id;
    expect((await admin('POST', `/api/consolidations/${id}/delete`)).status).toBe(200);
    expect((await admin('GET', `/api/rounds/${a}`)).body.round.consolidationId).toBeNull();
    const list = (await admin('GET', '/api/consolidations')).body;
    expect(list.consolidations).toHaveLength(0);
    expect(list.candidates.map((c: { id: number }) => c.id).sort()).toEqual([a, b].sort());
  });

  it('only closed rounds can be consolidated', async () => {
    const a = await openRound('פתוח', ids.k1!);
    const { b } = await twoClosedRounds();
    expect((await admin('POST', '/api/consolidations', { name: 'x', roundIds: [a, b] })).status).toBe(400);
  });
});

describe('deleting a round from the app', () => {
  it('needs the round name typed, deletes its counts, and keeps an audit record', async () => {
    const a = await openRound('למחיקה', ids.k1!);
    await count(k1, a, '1111', 3);
    expect((await admin('POST', `/api/rounds/${a}/delete`, { confirmText: 'משהו אחר' })).status).toBe(400);
    expect((await k1('POST', `/api/rounds/${a}/delete`, { confirmText: 'למחיקה' })).status).toBe(403);
    const r = await admin('POST', `/api/rounds/${a}/delete`, { confirmText: 'למחיקה' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await admin('GET', `/api/rounds/${a}`)).status).toBe(404);
    expect((db.prepare('SELECT COUNT(*) n FROM count_actions WHERE round_id=?').get(a) as { n: number }).n).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const log = db.prepare("SELECT details FROM audit_log WHERE action='round.deleted' AND entity_id=?").get(String(a)) as { details: string };
    expect(JSON.parse(log.details)).toMatchObject({ name: 'למחיקה', savedCounts: 1 });
  });

  it('a round sent to SAP is never deleted', async () => {
    const a = await openRound('נשלח', ids.k1!);
    await count(k1, a, '1111', 3);
    await close(a);
    expect((await maly('POST', `/api/rounds/${a}/send-to-sap`)).status).toBe(200);
    expect((await admin('POST', `/api/rounds/${a}/delete`, { confirmText: 'נשלח' })).status).toBe(409);
  });
});

describe('the full consolidated list (Shay 29.12)', () => {
  it('shows what each round counted, the total against SAP, items nobody counted, and exports to Excel', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'צבר', roundIds: [a, b] })).body.consolidation.id as number;
    const r = await admin('GET', `/api/consolidations/${id}/items`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    type Item = { itemCode: string; qty: number | null; sapQty: number; diff: number | null; contributions: { roundId: number; qty: number }[] };
    const items = r.body.items as Item[];
    const by = (code: string) => items.find((i) => i.itemCode === code)!;
    const sapQty = (code: string) =>
      (db.prepare("SELECT sap_qty q FROM snapshot_items WHERE round_id=? AND warehouse='151' AND item_code=?").get(b, code) as { q: number }).q;
    expect(by('1111').contributions.map((c) => [c.roundId, c.qty])).toEqual([
      [a, 20],
      [b, 15],
    ]);
    expect(by('1111')).toMatchObject({ qty: 35, sapQty: sapQty('1111'), diff: 35 - sapQty('1111') });
    expect(by('2222')).toMatchObject({ qty: 1, diff: 1 - sapQty('2222') });
    const inSap = (
      db
        .prepare("SELECT COUNT(*) n FROM snapshot_items WHERE round_id=? AND warehouse='151' AND sap_qty<>0 AND item_code NOT IN ('1111','2222')")
        .get(b) as { n: number }
    ).n;
    const missing = items.filter((i) => i.qty === null);
    expect(missing.length).toBe(inSap);
    expect(missing.every((i) => i.sapQty !== 0 && i.diff === null && i.contributions.length === 0)).toBe(true);
    // choosing one round changes the total
    await admin('POST', `/api/consolidations/${id}/choose`, { warehouse: '151', itemCode: '1111', source: String(a) });
    const after = (await admin('GET', `/api/consolidations/${id}/items`)).body.items as Item[];
    expect(after.find((i) => i.itemCode === '1111')!.qty).toBe(20);
    // reading changes nothing in SAP, and a counter has no access
    expect(sap.calls).toBe(0);
    expect((await k1('GET', `/api/consolidations/${id}/items`)).status).toBe(403);
    const x = await admin('GET', `/api/consolidations/${id}/export.xlsx`);
    expect(x.status).toBe(200);
    expect((await k1('GET', `/api/consolidations/${id}/export.xlsx`)).status).toBe(403);
  });

  it('shows the exception items of all the rounds, without cancelled ones, and never as counted lines (Shay 30.12)', async () => {
    const a = await openRound('צד ימין', ids.k1!);
    const b = await openRound('צד שמאל', ids.k2!);
    await count(k1, a, '1111', 20);
    await count(k2, b, '1111', 15);
    const report = async (who: typeof k1, round: number, description: string, extra = {}) => {
      const id = randomUUID();
      const r = await who('POST', `/api/rounds/${round}/exceptions`, { id, description, qty: 1, ...extra });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return id;
    };
    await report(k1, a, 'מיקסר ללא מדבקה', { serial: 'X100' });
    await report(k2, b, 'קומקום לא מוכר', { notes: 'מדף עליון' });
    const wrong = await report(k2, b, 'דיווח שגוי');
    expect((await admin('POST', `/api/rounds/${b}/exceptions/${wrong}/cancel`, { reason: 'טעות' })).status).toBe(200);
    await close(a);
    await close(b);
    const id = (await admin('POST', '/api/consolidations', { name: 'צבר', roundIds: [a, b] })).body.consolidation.id as number;
    const { items, exceptions } = (await admin('GET', `/api/consolidations/${id}/items`)).body;
    expect(exceptions.map((e: { roundId: number; description: string; serial: string | null }) => [e.roundId, e.description, e.serial])).toEqual([
      [a, 'מיקסר ללא מדבקה', 'X100'],
      [b, 'קומקום לא מוכר', null],
    ]);
    expect(items.filter((i: { qty: number | null }) => i.qty !== null)).toHaveLength(1);
    const { buffer } = await services.consolidations.excel(id);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    const text = JSON.stringify(wb.getWorksheet('פריטים חריגים')!.getSheetValues());
    expect(text).toContain('X100');
    expect(text).toContain('קומקום לא מוכר');
    expect(text).not.toContain('דיווח שגוי');
  });
});

describe('giving up a document that was closed by hand in SAP (Maly 30.12)', () => {
  it('a consolidation: refused while the document is open or posted, then its rounds are free with all their counts', async () => {
    const { a, b } = await twoClosedRounds();
    const id = (await admin('POST', '/api/consolidations', { name: 'מוקדם מדי', roundIds: [a, b] })).body.consolidation.id as number;
    const url = `/api/consolidations/${id}/release-from-sap`;
    expect((await admin('POST', url)).status).toBe(409); // not sent yet
    await admin('POST', `/api/consolidations/${id}/approve-all-sum`);
    const doc = (await maly('POST', `/api/consolidations/${id}/send-to-sap`)).body.docEntry as number;
    expect((await k1('POST', url)).status).toBe(403);
    expect((await admin('POST', url)).status).toBe(409); // still open in SAP
    expect((await admin('POST', `/api/rounds/${a}/release-from-sap`)).status).toBe(409); // only as a whole
    expect((await admin('GET', `/api/rounds/${a}`)).body.round.sapDocEntry).toBe(doc);

    sap.closedCountings.add(doc);
    sap.postings.push({ countingEntry: doc, docEntry: 900 } as never);
    expect((await admin('POST', url)).status).toBe(409); // stock was already updated from it
    sap.postings.pop();

    const r = await admin('POST', url);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(sap.calls).toBe(1);
    for (const rid of [a, b]) {
      expect((await admin('GET', `/api/rounds/${rid}`)).body.round).toMatchObject({ status: 'closed', sapSentAt: null, sapDocNum: null, consolidationId: null });
    }
    // again, together: a new document with the same counts
    const id2 = (await admin('POST', '/api/consolidations', { name: 'חדש', roundIds: [a, b] })).body.consolidation.id as number;
    await admin('POST', `/api/consolidations/${id2}/approve-all-sum`);
    // the answer of the new send is lost before it reached SAP: the old closed document must not be taken for it
    db.prepare("UPDATE consolidations SET sap_send_attempted_at='2026-12-30' WHERE id=?").run(id2);
    const again = await maly('POST', `/api/consolidations/${id2}/send-to-sap`);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.docEntry).not.toBe(doc);
    expect(sap.calls).toBe(2);
    expect(sap.createdDocuments.at(-1)!.lines.map((l) => [l.itemCode, l.countedQty])).toEqual([
      ['1111', 35],
      ['2222', 1],
    ]);
  });

  it('a single round: after the release it can join a consolidation', async () => {
    const { a, b } = await twoClosedRounds();
    const doc = (await maly('POST', `/api/rounds/${a}/send-to-sap`)).body.docEntry as number;
    expect((await admin('POST', `/api/rounds/${a}/release-from-sap`)).status).toBe(409);
    sap.closedCountings.add(doc);
    expect((await admin('POST', `/api/rounds/${a}/release-from-sap`)).status).toBe(200);
    expect((await admin('POST', '/api/consolidations', { name: 'יחד', roundIds: [a, b] })).status).toBe(200);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
