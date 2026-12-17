import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import { roundClosedMessage, smtpNotifier, type Notifier, type RoundClosedInfo } from '../src/notify/mailer.js';

async function closedRound(notifier: Notifier) {
  const services = createServices(openDatabase(':memory:'), new MockSapGateway(), {
    warehouses: [{ code: '151', name: 'מחסן צבר' }],
    notifier,
  });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  const cookie = `ic_session=${login.cookies.find((c) => c.name === 'ic_session')!.value}`;
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    return { status: r.statusCode, body: r.json() };
  };
  const id = (await call('POST', '/api/rounds', { name: 'ספירה 151', warehouses: ['151'], zones: [] })).body.round.id;
  await call('POST', `/api/rounds/${id}/counts`, { id: randomUUID(), itemCode: '1111', qty: 33, warehouse: '151' });
  await call('POST', `/api/rounds/${id}/status`, { status: 'review' });
  return { id, close: () => call('POST', `/api/rounds/${id}/close`, { confirmed: true }) };
}

describe('mail when a round is closed (Izik 17/12)', () => {
  it('closing tells the notifier who closed what', async () => {
    const sent: RoundClosedInfo[] = [];
    const r = await closedRound({ roundClosed: async (i) => void sent.push(i) });
    expect((await r.close()).status).toBe(200);
    await new Promise((res) => setImmediate(res));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ roundId: r.id, roundName: 'ספירה 151', warehouses: ['151'], countedLines: 1, diffs: 1, movements: 0 });
  });

  it('a failing mail never blocks or undoes the close', async () => {
    const r = await closedRound({ roundClosed: async () => { throw new Error('SMTP down'); } });
    const done = await r.close();
    expect(done.status).toBe(200);
    expect(done.body.round.status).toBe('closed');
  });

  it('an unreachable SMTP server is only logged', async () => {
    const logs: string[] = [];
    const srv = createServer((s) => s.destroy()).listen(0);
    const port = (srv.address() as { port: number }).port;
    const n = smtpNotifier({ host: '127.0.0.1', port, from: 'a@oig.co.il', roundClosedTo: ['maly@oig.co.il'] }, (m) => logs.push(m));
    await n.roundClosed({ roundId: 1, roundName: 'x', warehouses: ['15'], closedBy: 'מוטי', closedAt: new Date(), countedLines: 1, diffs: 0, uncountedWithStock: 0, movements: 0 });
    srv.close();
    expect(logs[0]).toMatch(/^mail FAILED/);
  });

  it('message is right-to-left Hebrew with the link to the round', () => {
    const m = roundClosedMessage(
      { appUrl: 'http://LT-Izik-office:8081/', companyName: 'יוניקו' },
      { roundId: 7, roundName: 'מחסן 20', warehouses: ['20'], closedBy: 'מוטי', closedAt: new Date(), countedLines: 4, diffs: 2, uncountedWithStock: 247, movements: 4, note: 'נבדק' },
    );
    expect(m.subject).toBe('ספירת מלאי יוניקו: סבב "מחסן 20" נסגר וממתין להעברה ל-SAP');
    expect(m.text.split('\r\n').every((l) => l.startsWith('\u200F'))).toBe(true);
    expect(m.text).toContain('http://LT-Izik-office:8081/rounds/7/close');
    expect(m.text).toContain('הסבר: נבדק');
    expect(m.text).toContain('247 פריטים עם יתרה לא נספרו');
  });
});
