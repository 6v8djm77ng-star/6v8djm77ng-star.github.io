import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';

export interface HttpsOptions {
  port?: number;
  host: string;
  certFile?: string;
  keyFile?: string;
  /** Base for relative cert paths (the server folder). */
  baseDir: string;
}

/**
 * Optional second listener: same Fastify app and routes over HTTPS.
 * Certs are read once at start. Any problem logs a warning and returns null: HTTP keeps running.
 */
export async function startHttps(app: FastifyInstance, o: HttpsOptions): Promise<Server | null> {
  if (!o.port || !o.certFile?.trim() || !o.keyFile?.trim()) return null;
  let cert: Buffer, key: Buffer;
  try {
    cert = readFileSync(resolve(o.baseDir, o.certFile.trim()));
    key = readFileSync(resolve(o.baseDir, o.keyFile.trim()));
  } catch (e) {
    app.log.warn(`HTTPS disabled: cannot read certificate files (${e instanceof Error ? e.message : String(e)}). HTTP only.`);
    return null;
  }
  try {
    await app.ready();
    const server = createServer({ cert, key }, (req, res) => app.routing(req, res));
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(o.port, o.host, () => {
        server.off('error', fail);
        ok();
      });
    });
    server.on('error', (e) => app.log.error(e, 'HTTPS listener error'));
    // Hooks can't be added after listen; close together with the main HTTP server instead.
    app.server.once('close', () => server.close());
    app.log.info(`HTTPS listening on ${o.host}:${o.port}`);
    return server;
  } catch (e) {
    app.log.warn(`HTTPS disabled: ${e instanceof Error ? e.message : String(e)}. HTTP only.`);
    return null;
  }
}
