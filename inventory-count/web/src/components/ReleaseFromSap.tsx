import { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';

/**
 * Maly 30.12: the counting document was sent to SAP too early. It is closed by hand in SAP; then the app checks that
 * (read-only) and gives the rounds back as closed rounds, with all their counts.
 */
export function ReleaseFromSap({ url, docNum, onDone }: { url: string; docNum: number | null; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const release = useMutation({
    mutationFn: () => api.post<{ released: boolean }>(url),
    onSuccess: () => {
      setOpen(false);
      onDone();
    },
  });
  const close = () => {
    if (release.isPending) return;
    setOpen(false);
    release.reset();
  };
  return (
    <Box>
      <Button variant="outlined" onClick={() => setOpen(true)}>
        ביטול המסמך ושחרור הספירות
      </Button>
      <Dialog open={open} onClose={close} fullWidth maxWidth="xs">
        <DialogTitle>שחרור הספירות ממסמך ספירה {docNum}</DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            <Typography>
              <b>1.</b> ב-SAP: פותחים את מסמך הספירה {docNum} וסוגרים אותו (קליק ימני ← סגירה). לא עושים ממנו עדכון מלאי.
            </Typography>
            <Typography>
              <b>2.</b> כאן: לוחצים "בדיקה ושחרור". המערכת בודקת ב-SAP שהמסמך סגור ושלא נעשה ממנו עדכון מלאי.
            </Typography>
            <Alert severity="info">הספירות לא נמחקות. הסבבים חוזרים להיות סגורים, ואפשר לרכז אותם מחדש. המערכת לא כותבת כלום ל-SAP.</Alert>
            {release.error && <Alert severity="error">{release.error instanceof ApiError ? release.error.message : 'השחרור נכשל'}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={release.isPending}>
            חזרה
          </Button>
          <Button variant="contained" onClick={() => release.mutate()} disabled={release.isPending}>
            {release.isPending ? 'בודק ב-SAP…' : 'בדיקה ושחרור'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
