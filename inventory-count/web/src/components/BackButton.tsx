import { useEffect, useRef } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import ArrowForwardRounded from '@mui/icons-material/ArrowForwardRounded';
import { useNavigate } from 'react-router-dom';

/**
 * Back arrow in the top bar (Izik 27.12, tablets). A screen that has its own "inner" step (the counter's open item card)
 * registers it, and the arrow closes that step first. Otherwise it goes to the previous screen of the app, and on the
 * first screen it scrolls back to the top.
 */
const handlers: Array<{ current: () => void }> = [];

export function useBackHandler(active: boolean, onBack: () => void) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    handlers.push(ref);
    return () => {
      const i = handlers.lastIndexOf(ref);
      if (i >= 0) handlers.splice(i, 1);
    };
  }, [active]);
}

export function BackButton() {
  const navigate = useNavigate();
  const back = () => {
    const h = handlers[handlers.length - 1];
    if (h) return h.current();
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) return navigate(-1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  return (
    <Tooltip title="חזרה">
      <IconButton onClick={back} aria-label="חזרה" edge="start" sx={{ color: 'text.primary' }}>
        <ArrowForwardRounded />
      </IconButton>
    </Tooltip>
  );
}
