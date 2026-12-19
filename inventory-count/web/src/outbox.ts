import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { api, ApiError } from './api/client';

/**
 * 17.12 (Moti, item 10): counts saved while the warehouse has no signal wait on the phone and are sent when the
 * connection returns.
 *
 * - Counts only (notes, exceptions and cancels still need the server: they depend on what it says).
 * - Every entry carries the action id made on the device. The server is idempotent on it, so a send that got
 *   through but whose answer was lost is never counted twice when it is sent again.
 * - Entries belong to one user and one round: a shared phone never sends one counter's units as another's.
 * - A refusal from the server (round closed, item not in the warehouse...) is not retried: it stays listed with the
 *   reason until the counter dismisses it, so nothing disappears silently.
 */
export interface OutboxEntry {
  id: string;
  userId: number;
  roundId: number;
  body: Record<string, unknown>;
  label: string;
  at: string;
  error?: string;
}

const KEY = 'ic-outbox-v1';
const listeners = new Set<() => void>();
let cache: OutboxEntry[] | null = null;

function read(): OutboxEntry[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    cache = Array.isArray(v) ? (v as OutboxEntry[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function write(list: OutboxEntry[]) {
  cache = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage full or blocked: the list still lives in memory for this tab */
  }
  listeners.forEach((l) => l());
}

export function enqueueCount(e: Omit<OutboxEntry, 'at'>) {
  const list = read();
  if (list.some((x) => x.id === e.id)) return;
  write([...list, { ...e, at: new Date().toISOString() }]);
}

let flushing = false;
/** Sends the waiting counts of this user and round, oldest first. Stops at the first network failure. */
export async function flushOutbox(userId: number, roundId: number): Promise<number> {
  if (flushing) return 0;
  flushing = true;
  let sent = 0;
  try {
    for (const e of read().filter((x) => x.userId === userId && x.roundId === roundId && !x.error)) {
      try {
        await api.post(`/api/rounds/${e.roundId}/counts`, { id: e.id, ...e.body });
        write(read().filter((x) => x.id !== e.id));
        sent++;
      } catch (err) {
        if (err instanceof ApiError && !err.isNetwork && err.status !== 401 && err.status < 500) {
          write(read().map((x) => (x.id === e.id ? { ...x, error: err.message } : x)));
          continue;
        }
        break; // no connection / logged out / server trouble: try again later, in the same order
      }
    }
  } finally {
    flushing = false;
  }
  return sent;
}

export function dismissOutbox(id: string) {
  write(read().filter((x) => x.id !== id));
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === KEY) {
      cache = null;
      l();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(l);
    window.removeEventListener('storage', onStorage);
  };
};

/** This user's and round's waiting and refused counts; sends them whenever the connection is back. */
export function useOutbox(userId: number, roundId: number, online: boolean, onSent?: () => void) {
  const all = useSyncExternalStore(subscribe, read);
  const mine = all.filter((x) => x.userId === userId && x.roundId === roundId);
  const pending = mine.filter((x) => !x.error);
  const failed = mine.filter((x) => x.error);
  const flush = useCallback(async () => {
    const n = await flushOutbox(userId, roundId);
    if (n) onSent?.();
  }, [userId, roundId, onSent]);
  useEffect(() => {
    if (!online || !pending.length) return;
    void flush();
    const t = window.setInterval(() => void flush(), 10_000);
    return () => window.clearInterval(t);
  }, [online, pending.length, flush]);
  return { pending, failed, flush };
}
