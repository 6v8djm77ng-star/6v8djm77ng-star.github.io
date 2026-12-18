import { useState, type ReactNode } from 'react';
import { Alert, CircularProgress, IconButton } from '@mui/material';
import PrintRounded from '@mui/icons-material/PrintRounded';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { useMeta } from '../hooks';

const SERIAL_RE = /^[TMB]\d{1,9}$/i;

/**
 * Lab-label printing, shared by the counting screen and the review drawer.
 * One tap prints at once: the printer is set once on the server (LABEL_DEFAULT_PRINTER), never chosen per label.
 * The server allows it only for managers, only when the lab engine is configured (meta.labelPrint),
 * and drops a second tap on the same serial within 15 s.
 */
export function useLabelPrint(isManager: boolean): {
  /** The printable serial (T/M/B…) among the candidates, or null. */
  printable: (...candidates: (string | null | undefined)[]) => string | null;
  print: (sn: string) => void;
  /** The serial being sent right now, for a spinner. */
  pendingSn: string | null;
  message: ReactNode;
} {
  const meta = useMeta();
  const enabled = !!meta?.labelPrint && isManager;
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const m = useMutation({
    mutationFn: (sn: string) => api.post<{ printed: boolean; printer?: string }>(`/api/labels/${encodeURIComponent(sn)}/print`, {}),
    onMutate: () => setMsg(null),
    onSuccess: (r, sn) =>
      setMsg({
        ok: true,
        text: !r.printed ? `המדבקה ${sn} נוצרה, אבל ההדפסה כבויה במנוע המעבדה.` : r.printer ? `המדבקה ${sn} נשלחה למדפסת ${r.printer}.` : `המדבקה ${sn} נשלחה להדפסה.`,
      }),
    onError: (e, sn) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : `ההדפסה של ${sn} נכשלה.` }),
  });

  const printable = (...c: (string | null | undefined)[]) => {
    if (!enabled) return null;
    const hit = c.find((v) => !!v && SERIAL_RE.test(v.trim()));
    return hit ? hit.trim().toUpperCase() : null;
  };

  const message = msg ? (
    <Alert severity={msg.ok ? 'success' : 'error'} sx={{ mt: 1 }} onClose={() => setMsg(null)}>
      {msg.text}
    </Alert>
  ) : null;

  return {
    printable,
    print: (sn) => {
      if (!m.isPending) m.mutate(sn);
    },
    pendingSn: m.isPending ? (m.variables ?? null) : null,
    message,
  };
}

/** The printer icon button: prints on tap, spins while sending. */
export function PrintLabelButton({ sn, lp, color }: { sn: string; lp: ReturnType<typeof useLabelPrint>; color?: string }) {
  const busy = lp.pendingSn === sn;
  return (
    <IconButton
      aria-label={`הדפסת מדבקה ${sn}`}
      title="הדפסת מדבקה"
      onClick={() => lp.print(sn)}
      disabled={!!lp.pendingSn}
      sx={{ color, width: 44, height: 44 }}
    >
      {busy ? <CircularProgress size={20} color="inherit" /> : <PrintRounded />}
    </IconButton>
  );
}
