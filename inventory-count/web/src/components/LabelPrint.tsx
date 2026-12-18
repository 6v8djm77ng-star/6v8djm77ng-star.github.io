import { useState, type ReactNode } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Skeleton, Stack, TextField, Typography } from '@mui/material';
import PrintRounded from '@mui/icons-material/PrintRounded';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { useMeta } from '../hooks';

const SERIAL_RE = /^[TMB]\d{1,9}$/i;
const STORE_KEY = 'ic.labelPrinter';

/**
 * Lab-label printing, shared by the counting screen and the review drawer.
 * The server allows it only for managers and only when the lab engine is configured (meta.labelPrint).
 */
export function useLabelPrint(isManager: boolean): {
  /** The printable serial (T/M/B…) among the candidates, or null. */
  printable: (...candidates: (string | null | undefined)[]) => string | null;
  open: (sn: string) => void;
  dialog: ReactNode;
  message: ReactNode;
} {
  const meta = useMeta();
  const enabled = !!meta?.labelPrint && isManager;
  const [printSn, setPrintSn] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const printers = useQuery({
    queryKey: ['labelPrinters'],
    queryFn: () => api.get<{ printers: { key: string; label: string }[] }>('/api/labels/printers').then((r) => r.printers),
    enabled: !!printSn,
    staleTime: 60_000,
  });
  const [printerKey, setPrinterKey] = useState<string>(() => {
    try {
      return localStorage.getItem(STORE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const list = printers.data ?? [];
  const chosen = list.find((p) => p.key === printerKey) ?? list[0];
  const print = useMutation({
    mutationFn: (sn: string) => api.post<{ printed: boolean }>(`/api/labels/${encodeURIComponent(sn)}/print`, chosen ? { printer: chosen.key } : {}),
    onSuccess: (r, sn) => {
      try {
        if (chosen) localStorage.setItem(STORE_KEY, chosen.key);
      } catch {
        /* private mode: the choice is just not remembered */
      }
      setMsg({
        ok: true,
        text: r.printed ? `המדבקה ${sn} נשלחה למדפסת ${chosen?.label ?? 'המעבדה'}.` : `המדבקה ${sn} נוצרה, אבל ההדפסה כבויה במנוע המעבדה.`,
      });
    },
    onError: (e, sn) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : `ההדפסה של ${sn} נכשלה.` }),
    onSettled: () => setPrintSn(null),
  });

  const printable = (...c: (string | null | undefined)[]) => {
    if (!enabled) return null;
    const hit = c.find((v) => !!v && SERIAL_RE.test(v.trim()));
    return hit ? hit.trim().toUpperCase() : null;
  };

  const dialog = (
    <Dialog open={!!printSn} onClose={() => !print.isPending && setPrintSn(null)} dir="rtl">
      <DialogTitle>הדפסת מדבקת מעבדה</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography>
            להדפיס מדבקה ל-<bdi>{printSn}</bdi>? המדבקה זהה למדבקה של הטכנאי, ונבנית מהנתונים ב-SAP.
          </Typography>
          {printers.isLoading ? (
            <Skeleton height={40} />
          ) : list.length > 1 ? (
            <TextField select label="מדפסת" value={chosen?.key ?? ''} onChange={(e) => setPrinterKey(e.target.value)} fullWidth>
              {list.map((p) => (
                <MenuItem key={p.key} value={p.key}>
                  {p.label}
                </MenuItem>
              ))}
            </TextField>
          ) : (
            <Typography variant="body2">המדבקה תצא במדפסת {chosen?.label ?? 'המעבדה'}.</Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setPrintSn(null)} disabled={print.isPending}>
          ביטול
        </Button>
        <Button variant="contained" startIcon={<PrintRounded />} onClick={() => printSn && print.mutate(printSn)} disabled={print.isPending || printers.isLoading}>
          {print.isPending ? 'שולח…' : 'הדפסה'}
        </Button>
      </DialogActions>
    </Dialog>
  );

  const message = msg ? (
    <Alert severity={msg.ok ? 'success' : 'error'} sx={{ mt: 1 }} onClose={() => setMsg(null)}>
      {msg.text}
    </Alert>
  ) : null;

  return { printable, open: (sn) => { setMsg(null); setPrintSn(sn); }, dialog, message };
}
