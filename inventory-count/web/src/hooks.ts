import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type Health, type Meta, type User } from './api/client';

export const MetaContext = createContext<Meta | null>(null);
export const useMeta = () => useContext(MetaContext);

/** Public instance info: company name and the company switcher links. */
export const useHealth = () =>
  useQuery({ queryKey: ['health'], queryFn: () => api.get<Health>('/api/health'), staleTime: Infinity }).data;

/** The signed-in user (same cache entry the app shell loads). */
export const useMe = () =>
  useQuery({ queryKey: ['me'], queryFn: () => api.get<{ user: User }>('/api/auth/me').then((r) => r.user), staleTime: 60_000 }).data;

export function useWarehouseName() {
  const meta = useMeta();
  return (code: string) => meta?.warehouses.find((w) => w.code === code)?.name ?? `מחסן ${code}`;
}

/** Browser connectivity + periodic server reachability check. */
export function useOnline(pingMs = 15000) {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    let alive = true;
    const ping = async () => {
      if (!navigator.onLine) return alive && setOnline(false);
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (alive) setOnline(res.ok);
      } catch {
        if (alive) setOnline(false);
      }
    };
    const up = () => void ping();
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    const t = window.setInterval(ping, pingMs);
    void ping();
    return () => {
      alive = false;
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
      window.clearInterval(t);
    };
  }, [pingMs]);
  return online;
}

export function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * One request per press, even on a fast double click: `disabled={isPending}` takes effect only after React
 * re-renders, and the second click got through before that (screens review 19.12).
 */
export function useOncePerPress() {
  const busy = useRef(false);
  return useCallback(<T,>(mutate: (vars: undefined, opts: { onSettled: () => void }) => T) => {
    if (busy.current) return;
    busy.current = true;
    mutate(undefined, { onSettled: () => (busy.current = false) });
  }, []);
}
