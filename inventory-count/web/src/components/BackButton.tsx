import { useEffect, useRef, useSyncExternalStore } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import ArrowForwardRounded from '@mui/icons-material/ArrowForwardRounded';
import { useLocation, useNavigate } from 'react-router-dom';

/**
 * Back arrow in the top bar (Izik 27.12, tablets).
 * 1. A screen with an inner step (the counter's open item card or search) registers it: the arrow closes that step.
 * 2. Otherwise, on an inner screen, it goes to the previous screen, or to the main screen when there is no history
 *    (a screen opened directly, as the tablet app does after a restart).
 * The arrow shows only when one of these applies, so it never looks like a button that does nothing.
 */
const handlers: Array<{ current: () => void }> = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const count = () => handlers.length;

export function useBackHandler(active: boolean, onBack: () => void) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    handlers.push(ref);
    emit();
    return () => {
      const i = handlers.lastIndexOf(ref);
      if (i >= 0) handlers.splice(i, 1);
      emit();
    };
  }, [active]);
}

declare global {
  interface Window {
    /** Called by the tablet app (1.3+) on the Android back button. true = handled here. */
    __oigBack?: () => boolean;
  }
}

export function BackButton() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const inner = useSyncExternalStore(subscribe, count) > 0;
  /** One back step. false = nothing left to go back to in the app (the Android button then leaves the app). */
  const step = (): boolean => {
    const h = handlers[handlers.length - 1];
    if (h) {
      h.current();
      return true;
    }
    if (window.location.pathname === '/') return false;
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate('/', { replace: true });
    return true;
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    window.__oigBack = () => stepRef.current();
    return () => {
      delete window.__oigBack;
    };
  }, []);
  if (!inner && pathname === '/') return null;
  const back = () => void step();
  return (
    <Tooltip title="חזרה">
      <IconButton onClick={back} aria-label="חזרה" edge="start" sx={{ color: 'text.primary' }}>
        <ArrowForwardRounded />
      </IconButton>
    </Tooltip>
  );
}
