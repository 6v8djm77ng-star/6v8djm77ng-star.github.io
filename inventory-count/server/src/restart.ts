import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Restart on request, without admin rights (Izik 08/12).
 *
 * The server runs under run-server.cmd, which starts it again 10 s after any exit,
 * but the process itself is elevated (scheduled task), so a deploy script cannot kill it.
 * Instead, a deploy creates `logs/restart.request`; the server notices it, exits cleanly,
 * and the new process writes `logs/restart.done` (time + pid) once it is listening.
 *
 *   del logs\restart.done ; type nul > logs\restart.request ; wait for logs\restart.done
 *
 * Only someone who can write to the server folder can trigger it (same trust as replacing dist/).
 */
export const RESTART_FILES = { request: 'restart.request', pending: 'restart.pending', done: 'restart.done' } as const;

interface Log {
  info(msg: string): void;
  warn(msg: string): void;
}

/** Call once the server is listening: confirms a requested restart (or clears a stale request). */
export function confirmRestart(dir: string, log: Log, pid = process.pid): void {
  const pending = resolve(dir, RESTART_FILES.pending);
  const request = resolve(dir, RESTART_FILES.request);
  // A request left while the server was down is already satisfied by this start.
  const wasRequested = existsSync(pending) || existsSync(request);
  if (!wasRequested) return;
  try {
    mkdirSync(dir, { recursive: true });
    for (const f of [pending, request]) if (existsSync(f)) unlinkSync(f);
    writeFileSync(resolve(dir, RESTART_FILES.done), `${new Date().toISOString()} pid=${pid}\n`);
    log.info(`Restart completed (pid ${pid})`);
  } catch (e) {
    log.warn(`Restart confirmation failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Polls for `restart.request`. On seeing it, renames it to `restart.pending` (so it fires once)
 * and calls `onRequest`, which is expected to shut down and exit.
 */
export function watchRestart(dir: string, onRequest: () => void, log: Log, intervalMs = 3000): { stop(): void } {
  const request = resolve(dir, RESTART_FILES.request);
  let fired = false;
  const timer = setInterval(() => {
    if (fired || !existsSync(request)) return;
    try {
      renameSync(request, resolve(dir, RESTART_FILES.pending));
    } catch (e) {
      log.warn(`Restart request seen but could not be taken: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    fired = true;
    log.info('Restart requested: shutting down, run-server.cmd will start the server again');
    onRequest();
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
