import { useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField } from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';

/**
 * Own PIN change, with the current PIN (19.12). The only way the SAP-authorised user's PIN changes from the app:
 * no manager can reset it for her. All sessions end, so the user logs in again with the new PIN.
 */
export function ChangePinDialog({ open, onClose, onChanged, manager }: { open: boolean; onClose: () => void; onChanged: () => void; manager: boolean }) {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const min = manager ? 6 : 4;
  const change = useMutation({
    mutationFn: () => api.post('/api/auth/pin', { currentPin: cur, newPin: next }),
    onSuccess: () => {
      setCur('');
      setNext('');
      setAgain('');
      onChanged();
    },
  });
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 8);
  const mismatch = again.length > 0 && again !== next;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change.mutate();
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs" component="form" onSubmit={submit} dir="rtl">
      <DialogTitle>החלפת הקוד שלי</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField label="הקוד הנוכחי" type="password" required value={cur} onChange={(e) => setCur(digits(e.target.value))} inputProps={{ inputMode: 'numeric', dir: 'ltr' }} />
          <TextField
            label={`קוד חדש (${min}–8 ספרות)`}
            type="password"
            required
            value={next}
            onChange={(e) => setNext(digits(e.target.value))}
            inputProps={{ inputMode: 'numeric', dir: 'ltr' }}
          />
          <TextField
            label="שוב את הקוד החדש"
            type="password"
            required
            value={again}
            error={mismatch}
            helperText={mismatch ? 'הקודים לא זהים' : 'אחרי ההחלפה מתחברים מחדש עם הקוד החדש'}
            onChange={(e) => setAgain(digits(e.target.value))}
            inputProps={{ inputMode: 'numeric', dir: 'ltr' }}
          />
          {change.error && <Alert severity="error">{change.error instanceof ApiError ? change.error.message : 'ההחלפה נכשלה'}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>ביטול</Button>
        <Button type="submit" variant="contained" disabled={change.isPending || !cur || next.length < min || next !== again}>
          החלפת קוד
        </Button>
      </DialogActions>
    </Dialog>
  );
}
