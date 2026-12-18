import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { LiveSapGateway } from '../src/sap/live.js';

// 18.12: SQL (192.168.0.220:1433) did not answer for 15s right after a restart; the unhandled
// rejection of the warm-up connect killed both servers. A dead SQL must fail requests, not the process.
describe('SAP SQL unreachable', () => {
  it('does not crash the process and retries on the next request', async () => {
    const closed = createServer().listen(0);
    const port = (closed.address() as { port: number }).port;
    closed.close();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const cfg = loadConfig({
        SAP_MODE: 'live', WAREHOUSES: '15', SAP_SQL_SERVER: '127.0.0.1', SAP_SQL_DATABASE: 'X', SAP_SQL_USER: 'u', SAP_SQL_PASSWORD: 'p',
        SL_URL: 'https://127.0.0.1:1/b1s/v1', SL_COMPANY_DB: 'X', SL_USER: 'u', SL_PASSWORD: 'p',
      } as NodeJS.ProcessEnv);
      const gw = new LiveSapGateway({ ...cfg, SAP_SQL_SERVER: `127.0.0.1,${port}` } as typeof cfg);
      await new Promise((r) => setTimeout(r, 1500));
      expect(unhandled).toEqual([]);
      await expect(gw.loadSnapshot(['15'])).rejects.toThrow();
      await expect(gw.loadSnapshot(['15'])).rejects.toThrow(); // a new attempt, not a cached rejection
      await gw.close();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60000);
});
