import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';

const NAME = 'אביזר מטחנת בשר ללא מתאם למיקסר DSM 5800';
let app: FastifyInstance;
let cookie: string;
let roundId: number;

beforeAll(async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'search-')), 'items.json');
  writeFileSync(
    file,
    JSON.stringify([
      { warehouse: '15', itemCode: '51524', itemName: NAME, barcodes: ['7290000051524'], onHand: 3 },
      { warehouse: '15', itemCode: '5800', itemName: 'מיקסר DSM', onHand: 2 },
      { warehouse: '15', itemCode: 'ACC-1', itemName: 'מתאם חשמל', onHand: 5 },
      { warehouse: '15', itemCode: 'A_1%', itemName: 'פריט עם תווים מיוחדים', onHand: 1 },
    ]),
  );
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(file), {
    warehouses: [{ code: '15', name: 'מעבדה' }],
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const r = await app.inject({
    method: 'POST',
    url: '/api/rounds',
    headers: { cookie },
    payload: { name: 'חיפוש', warehouses: ['15'], zones: [{ warehouse: '15', name: 'A' }] },
  });
  roundId = r.json().round.id;
});

const search = async (q: string) =>
  (await app.inject({ method: 'GET', url: `/api/rounds/${roundId}/search?q=${encodeURIComponent(q)}`, headers: { cookie } }))
    .json()
    .items.map((i: { itemCode: string }) => i.itemCode) as string[];

describe('free-text search matches every word, in any order (Moti 07/12)', () => {
  it('finds non-adjacent words in the description', async () => {
    expect(await search('מתאם 5800')).toEqual(['51524']);
    expect(await search('5800 מתאם')).toEqual(['51524']);
    expect(await search('  מטחנת   DSM  ')).toEqual(['51524']);
  });

  it('a single word behaves as before: exact code first, then code prefix, then description', async () => {
    expect(await search('5800')).toEqual(['5800', '51524']);
    expect(await search('מתאם')).toEqual(['51524', 'ACC-1']);
    expect(await search('7290000051524')).toEqual(['51524']);
  });

  it('every word must match; LIKE wildcards are literal', async () => {
    expect(await search('מתאם 9999')).toEqual([]);
    expect(await search('%')).toEqual(['A_1%']);
    expect(await search('_')).toEqual(['A_1%']);
  });
});
