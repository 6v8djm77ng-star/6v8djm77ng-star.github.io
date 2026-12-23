import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { buildApp, createServices } from '../src/http/app.js';
import { MockSapGateway } from '../src/sap/mock.js';
import { httpLabelPrinter, type LabelPrinter } from '../src/labels/printer.js';
import { COUNTER_PRINT_LIMIT } from '../src/domain/labels.js';

async function appWith(labelPrinter?: LabelPrinter, labelDefaultPrinter?: string) {
  const db = openDatabase(':memory:');
  const services = createServices(db, new MockSapGateway(), { warehouses: [{ code: '151', name: 'מחסן' }], labelPrinter, labelDefaultPrinter });
  await services.users.ensureBootstrapAdmin('admin', '9999');
  const app = await buildApp({ services, sapMode: 'mock', cookieSecure: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } });
  const cookie = `ic_session=${login.cookies.find((c) => c.name === 'ic_session')!.value}`;
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    return { status: r.statusCode, body: r.json() };
  };
  return { db, app, call };
}

function fakeEngine(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: { url?: string; token?: string | string[] }[] = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url, token: req.headers['x-reprint-token'] });
    handler(req, res);
  }).listen(0);
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { url, seen, close: () => srv.close() };
}

describe('print the lab label for a T/M serial (Izik 18/12)', () => {
  it('no printer configured: meta says off and printing is refused', async () => {
    const { call } = await appWith();
    expect((await call('GET', '/api/meta')).body.labelPrint).toBe(false);
    expect((await call('POST', '/api/labels/T4489/print')).status).toBe(403);
  });

  it('sends the T number with the print-only token and audits it', async () => {
    const eng = fakeEngine((_q, s) => { s.setHeader('content-type', 'application/json'); s.end('{"printed":true}'); });
    const { call, db } = await appWith(httpLabelPrinter(eng.url, 'print-only-token'));
    expect((await call('GET', '/api/meta')).body.labelPrint).toBe(true);
    const r = await call('POST', '/api/labels/t4489/print');
    eng.close();
    expect(r).toEqual({ status: 200, body: { printed: true, printer: 'מעבדה' } });
    expect(eng.seen).toEqual([{ url: '/api/reprint/T4489?copies=1', token: 'print-only-token' }]);
    const a = db.prepare("SELECT action, entity_id FROM audit_log WHERE action LIKE 'label.%'").all();
    expect(a).toEqual([{ action: 'label.print', entity_id: 'T4489' }]);
  });

  it('only T / M / B numbers can be printed', async () => {
    const eng = fakeEngine((_q, s) => s.end('{}'));
    const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
    expect((await call('POST', '/api/labels/E2ERVTMX37BNLI/print')).status).toBe(400);
    expect((await call('POST', '/api/labels/T12a/print')).status).toBe(400);
    eng.close();
    expect(eng.seen).toHaveLength(0);
  });

  it('a serial the engine does not find in SAP is reported and nothing prints', async () => {
    const eng = fakeEngine((_q, s) => { s.statusCode = 404; s.end('{"error":"סריאל לא נמצא"}'); });
    const { call, db } = await appWith(httpLabelPrinter(eng.url, 'x'));
    const r = await call('POST', '/api/labels/T99999/print');
    eng.close();
    expect(r.status).toBe(404);
    expect(r.body.error.message).toMatch(/לא נמצא ב-SAP/);
    expect(db.prepare("SELECT action FROM audit_log WHERE action LIKE 'label.%'").all()).toEqual([{ action: 'label.print_failed' }]);
  });

  it('a double tap prints once', async () => {
    const eng = fakeEngine((_q, s) => s.end('{"printed":true}'));
    const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
    expect((await call('POST', '/api/labels/M4513/print')).status).toBe(200);
    expect((await call('POST', '/api/labels/M4513/print')).status).toBe(429);
    eng.close();
    expect(eng.seen).toHaveLength(1);
  });

  it('engine down: a clear message, nothing thrown', async () => {
    const eng = fakeEngine(() => {});
    eng.close();
    const { call } = await appWith(httpLabelPrinter(eng.url, 'x', 2000));
    const r = await call('POST', '/api/labels/T4489/print');
    expect(r.status).toBe(502);
    expect(r.body.error.message).toMatch(/לא זמין/);
  });

  it('counters cannot print', async () => {
    const eng = fakeEngine((_q, s) => s.end('{}'));
    const { app, call } = await appWith(httpLabelPrinter(eng.url, 'x'));
    const mk = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', pin: '9999' } })).headers['set-cookie'] as string }, payload: { username: 'c1', displayName: 'סופר', role: 'counter', pin: '1357' } });
    expect(mk.statusCode).toBeLessThan(300);
    const lc = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'c1', pin: '1357' } });
    const r = await app.inject({ method: 'POST', url: '/api/labels/T4489/print', headers: { cookie: `ic_session=${lc.cookies.find((c) => c.name === 'ic_session')!.value}` } });
    eng.close();
    expect(r.statusCode).toBe(403);
    expect(eng.seen).toHaveLength(0);
  });

  it('a counter assigned to an active round prints, always to the default printer (Izik 22.12: Yakir, Lorenzo)', async () => {
    const eng = fakeEngine((_q, s) => {
      s.setHeader('content-type', 'application/json');
      s.end(JSON.stringify({ printed: true }));
    });
    const { db, app, call } = await appWith(httpLabelPrinter(eng.url, 'x'), 'warehouse');
    const uid = (await call('POST', '/api/users', { username: 'c2', displayName: 'יקיר', role: 'counter', pin: '2468' })).body.user.id as number;
    const lc = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'c2', pin: '2468' } });
    const cc = `ic_session=${lc.cookies.find((c) => c.name === 'ic_session')!.value}`;
    const asCounter = (url: string, payload?: object) => app.inject({ method: 'POST', url, payload, headers: { cookie: cc } });
    // not assigned: refused, the engine never called
    expect((await asCounter('/api/labels/T4489/print-async')).statusCode).toBe(403);
    expect(eng.seen).toHaveLength(0);
    const round = (await call('POST', '/api/rounds', { name: 'ספירה', warehouses: ['151'], zones: [{ warehouse: '151', name: 'A' }] })).body;
    const zoneId = round.zones?.[0]?.id ?? (await call('GET', `/api/rounds/${round.round.id}`)).body.zones[0].id;
    expect((await call('POST', `/api/rounds/${round.round.id}/assignments`, { userId: uid, zoneId })).status).toBe(200);
    // assigned, but the unit is not in his warehouse in this round: refused, the engine never called
    expect((await asCounter('/api/labels/T4489/print-async')).statusCode).toBe(403);
    expect(eng.seen).toHaveLength(0);
    db.prepare('INSERT INTO snapshot_serials (round_id, warehouse, item_code, serial, mnf_serial) VALUES (?,?,?,?,?)').run(round.round.id, '151', 'X1', '575001451221', 'T4489');
    // assigned and the unit is his (matched by the T number): prints; a printer the counter names is ignored, the default is used
    const r = await asCounter('/api/labels/T4489/print-async', { printer: 'lab' });
    expect(r.statusCode).toBe(202);
    const id = r.json().jobId as string;
    let j = { state: 'pending' } as { state: string };
    for (let i = 0; i < 40 && j.state === 'pending'; i++) {
      await new Promise((res) => setTimeout(res, 25));
      j = (await app.inject({ method: 'GET', url: `/api/labels/jobs/${id}`, headers: { cookie: cc } })).json();
    }
    eng.close();
    expect(j.state).toBe('done');
    expect(eng.seen.some((x) => x.url?.includes('warehouse'))).toBe(true);
    expect(eng.seen.some((x) => /printer=lab|\/lab\b/.test(x.url ?? ''))).toBe(false);
  });

  it('a counter prints at most COUNTER_PRINT_LIMIT labels in 10 minutes; a manager is not limited (red team 22.12)', async () => {
    const eng = fakeEngine((_q, s) => {
      s.setHeader('content-type', 'application/json');
      s.end(JSON.stringify({ printed: true }));
    });
    const { db, app, call } = await appWith(httpLabelPrinter(eng.url, 'x'), 'warehouse');
    const uid = (await call('POST', '/api/users', { username: 'c3', displayName: 'לורנזו', role: 'counter', pin: '1357' })).body.user.id as number;
    const lc = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'c3', pin: '1357' } });
    const cc = `ic_session=${lc.cookies.find((c) => c.name === 'ic_session')!.value}`;
    const round = (await call('POST', '/api/rounds', { name: 'ספירה', warehouses: ['151'], zones: [{ warehouse: '151', name: 'A' }] })).body;
    const zoneId = round.zones?.[0]?.id ?? (await call('GET', `/api/rounds/${round.round.id}`)).body.zones[0].id;
    await call('POST', `/api/rounds/${round.round.id}/assignments`, { userId: uid, zoneId });
    const ins = db.prepare('INSERT INTO snapshot_serials (round_id, warehouse, item_code, serial, mnf_serial) VALUES (?,?,?,?,?)');
    for (let i = 1; i <= COUNTER_PRINT_LIMIT + 2; i++) ins.run(round.round.id, '151', 'X1', `S${i}`, `T${9000 + i}`);
    const codes: number[] = [];
    for (let i = 1; i <= COUNTER_PRINT_LIMIT + 1; i++) codes.push((await app.inject({ method: 'POST', url: `/api/labels/T${9000 + i}/print-async`, headers: { cookie: cc } })).statusCode);
    expect(codes.slice(0, COUNTER_PRINT_LIMIT).every((c) => c === 202)).toBe(true);
    expect(codes[COUNTER_PRINT_LIMIT]).toBe(429);
    // the refused one was not held as a "double tap": a manager can print it right away
    expect((await call('POST', `/api/labels/T${9000 + COUNTER_PRINT_LIMIT + 1}/print-async`)).status).toBe(202);
    await new Promise((res) => setTimeout(res, 100));
    eng.close();
  });

  describe('choose the printer (Izik 18/12: print in the warehouse)', () => {
    const engine = () =>
      fakeEngine((q, s) => {
        s.setHeader('content-type', 'application/json');
        if (q.url === '/api/reprint-printers') return s.end(JSON.stringify({ printers: [{ key: 'lab', label: 'מעבדה' }, { key: 'warehouse', label: 'מחסן' }] }));
        s.end('{"printed":true}');
      });

    it('one tap: no choice on the screen, the label goes to the default printer (warehouse)', async () => {
      const eng = engine();
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'), 'warehouse');
      const r = await call('POST', '/api/labels/B3478/print');
      eng.close();
      expect(r).toEqual({ status: 200, body: { printed: true, printer: 'מחסן' } });
      expect(eng.seen.map((x) => x.url)).toContain('/api/reprint/B3478?copies=1&printer=warehouse');
    });

    it('a default the engine does not know is refused by the engine, with a clear message', async () => {
      const eng = fakeEngine((q, s) => {
        s.setHeader('content-type', 'application/json');
        if (q.url?.includes('printer=office')) { s.statusCode = 400; return s.end('{"error":"unknown printer"}'); }
        s.end('{"printed":true}');
      });
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'), 'office');
      const r = await call('POST', '/api/labels/B3478/print');
      eng.close();
      expect(r.status).toBe(400);
    });

    it('lists the printers the engine allows', async () => {
      const eng = engine();
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      const r = await call('GET', '/api/labels/printers');
      eng.close();
      expect(r.body.printers).toEqual([{ key: 'lab', label: 'מעבדה' }, { key: 'warehouse', label: 'מחסן' }]);
    });

    it('sends the chosen printer key to the engine and audits it', async () => {
      const eng = engine();
      const { call, db } = await appWith(httpLabelPrinter(eng.url, 'x'));
      expect((await call('POST', '/api/labels/T4489/print', { printer: 'warehouse' })).status).toBe(200);
      eng.close();
      expect(eng.seen.map((x) => x.url)).toEqual(['/api/reprint-printers', '/api/reprint/T4489?copies=1&printer=warehouse']);
      const d = JSON.parse((db.prepare("SELECT details FROM audit_log WHERE action='label.print'").get() as { details: string }).details);
      expect(d.printer).toBe('warehouse');
    });

    it('a printer that is not on the list never reaches the engine', async () => {
      const eng = engine();
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      expect((await call('POST', '/api/labels/T4489/print', { printer: 'office' })).status).toBe(400);
      expect((await call('POST', '/api/labels/T4489/print', { printer: 'Chita Labels' })).status).toBe(400);
      eng.close();
      expect(eng.seen.filter((x) => x.url?.startsWith('/api/reprint/'))).toHaveLength(0);
    });

    it('an engine without the printers route offers only the lab printer', async () => {
      const eng = fakeEngine((_q, s) => { s.statusCode = 404; s.end('{}'); });
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      const r = await call('GET', '/api/labels/printers');
      eng.close();
      expect(r.body.printers).toEqual([{ key: 'lab', label: 'מעבדה' }]);
    });
  });
  describe('a slow printer never holds the phone (Izik 18/12: 502 on prints that took 19-27 s)', () => {
    it('answers at once, then the job reports done with the printer name', async () => {
      let release: () => void = () => {};
      const eng = fakeEngine((q, s) => {
        s.setHeader('content-type', 'application/json');
        if (q.url === '/api/reprint-printers') return s.end(JSON.stringify({ printers: [{ key: 'lab', label: 'מעבדה' }, { key: 'warehouse', label: 'מחסן' }] }));
        release = () => s.end('{"printed":true}');
      });
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'), 'warehouse');
      const t0 = Date.now();
      const r = await call('POST', '/api/labels/T4169/print-async');
      expect(r.status).toBe(202);
      expect(Date.now() - t0).toBeLessThan(2000);
      const id = r.body.jobId as string;
      for (let i = 0; i < 50 && eng.seen.length === 0; i++) await new Promise((x) => setTimeout(x, 20));
      expect((await call('GET', `/api/labels/jobs/${id}`)).body.state).toBe('pending');
      release();
      let st: Record<string, unknown> = {};
      for (let i = 0; i < 50; i++) { st = (await call('GET', `/api/labels/jobs/${id}`)).body; if (st.state !== 'pending') break; await new Promise((x) => setTimeout(x, 20)); }
      eng.close();
      expect(st).toMatchObject({ serial: 'T4169', state: 'done', printed: true, printer: 'מחסן' });
    });

    it('an engine failure ends the job as failed with the message', async () => {
      const eng = fakeEngine((_q, s) => { s.statusCode = 404; s.end('{}'); });
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      const id = (await call('POST', '/api/labels/T4169/print-async')).body.jobId as string;
      let st: Record<string, unknown> = {};
      for (let i = 0; i < 50; i++) { st = (await call('GET', `/api/labels/jobs/${id}`)).body; if (st.state !== 'pending') break; await new Promise((x) => setTimeout(x, 20)); }
      eng.close();
      expect(st.state).toBe('failed');
      expect(String(st.message)).toMatch(/לא נמצא/);
    });

    it('checks that can answer at once still answer at once (bad serial, double tap)', async () => {
      const eng = fakeEngine((_q, s) => { s.setHeader('content-type', 'application/json'); s.end('{"printed":true}'); });
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      expect((await call('POST', '/api/labels/12345/print-async')).status).toBe(400);
      expect((await call('POST', '/api/labels/T1/print-async')).status).toBe(202);
      expect((await call('POST', '/api/labels/T1/print-async')).status).toBe(429);
      eng.close();
    });

    it('an unknown job (server restarted) is a clear 404', async () => {
      const eng = fakeEngine((_q, s) => s.end('{}'));
      const { call } = await appWith(httpLabelPrinter(eng.url, 'x'));
      const r = await call('GET', '/api/labels/jobs/00000000-0000-4000-8000-000000000000');
      eng.close();
      expect(r.status).toBe(404);
    });
  });
});
