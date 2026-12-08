import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { confirmRestart, watchRestart } from '../src/restart.js';

const log = { info: () => {}, warn: () => {} };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('restart on request, no admin rights (Izik 08/12)', () => {
  it('a request triggers shutdown exactly once; the new process confirms with restart.done', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rs-'));
    let calls = 0;
    const w = watchRestart(dir, () => calls++, log, 20);
    await wait(60);
    expect(calls).toBe(0);
    writeFileSync(join(dir, 'restart.request'), '');
    await wait(80);
    expect(calls).toBe(1);
    expect(existsSync(join(dir, 'restart.request'))).toBe(false);
    expect(existsSync(join(dir, 'restart.pending'))).toBe(true);
    writeFileSync(join(dir, 'restart.request'), '');
    await wait(80);
    expect(calls).toBe(1);
    w.stop();

    confirmRestart(dir, log, 4242);
    expect(readFileSync(join(dir, 'restart.done'), 'utf8')).toMatch(/pid=4242/);
    expect(existsSync(join(dir, 'restart.pending'))).toBe(false);
    expect(existsSync(join(dir, 'restart.request'))).toBe(false);
  });

  it('a normal start without a request writes nothing; a stale request is cleared, not looped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rs-'));
    confirmRestart(dir, log);
    expect(existsSync(join(dir, 'restart.done'))).toBe(false);
    writeFileSync(join(dir, 'restart.request'), '');
    confirmRestart(dir, log);
    expect(existsSync(join(dir, 'restart.request'))).toBe(false);
    expect(existsSync(join(dir, 'restart.done'))).toBe(true);
  });
});
