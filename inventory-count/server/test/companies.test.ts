import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import { parseCompanyLinks } from '../src/companies.js';

const RAW = "oig|או.אי.ג'י.|https://lt-izik-office.tailbe99fc.ts.net/, http://LT-Izik-office:8081;uniko|יוניקו|https://lt-izik-office.tailbe99fc.ts.net:10000,http://LT-Izik-office:8082";

describe('company switcher (Izik 18/12)', () => {
  it('parses both companies with all their links', () => {
    expect(parseCompanyLinks(RAW)).toEqual([
      { key: 'oig', label: "או.אי.ג'י.", urls: ['https://lt-izik-office.tailbe99fc.ts.net', 'http://LT-Izik-office:8081'] },
      { key: 'uniko', label: 'יוניקו', urls: ['https://lt-izik-office.tailbe99fc.ts.net:10000', 'http://LT-Izik-office:8082'] },
    ]);
  });

  it('skips broken entries instead of failing the server', () => {
    expect(parseCompanyLinks('')).toEqual([]);
    expect(parseCompanyLinks('oig|x|javascript:alert(1);a b|y|http://h;dup|z|ftp://h;ok|ok|http://h/path')).toEqual([]);
    expect(parseCompanyLinks('a|A|http://h1;a|A2|http://h2')).toHaveLength(1);
  });

  it('health (public, before login) tells the screen which company this is and where the others are', async () => {
    const services = createServices(openDatabase(':memory:'), new MockSapGateway(), { warehouses: [{ code: '15', name: 'x' }] });
    const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false, companyName: 'יוניקו', companyKey: 'uniko', companies: parseCompanyLinks(RAW) });
    const h = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(h.companyKey).toBe('uniko');
    expect(h.companies.map((c: { key: string }) => c.key)).toEqual(['oig', 'uniko']);
  });
});
