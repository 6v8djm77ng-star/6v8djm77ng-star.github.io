import { useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import DeleteOutlineRounded from '@mui/icons-material/DeleteOutlineRounded';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, type Round } from '../../api/client';

/**
 * Izik 27.12: delete a round from the app. Hidden for a round that went to SAP or belongs to a consolidation (the
 * server refuses those too). The round's name must be typed, so a slip of the finger deletes nothing.
 */
export function DeleteRoundButton({ round }: { round: Round }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const del = useMutation({
    mutationFn: () => api.post<{ deleted: boolean }>(`/api/rounds/${round.id}/delete`, { confirmText: text }),
    onSuccess: () => {
      qc.removeQueries({ queryKey: ['round', round.id] });
      void qc.invalidateQueries({ queryKey: ['rounds'] });
      void qc.invalidateQueries({ queryKey: ['consolidations'] });
      navigate('/', { replace: true });
    },
  });
  if (round.sapSentAt || round.sapSendAttemptedAt || round.consolidationId) return null;
  const close = () => {
    if (del.isPending) return;
    setOpen(false);
    setText('');
    del.reset();
  };

  return (
    <>
      <Button color="error" variant="text" startIcon={<DeleteOutlineRounded />} onClick={() => setOpen(true)}>
        מחיקת סבב
      </Button>
      <Dialog open={open} onClose={close} fullWidth maxWidth="xs">
        <DialogTitle>מחיקת הסבב "{round.name}"</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 0.5 }}>
            <Typography>
              יימחקו כל הספירות, ההערות, הפריטים החריגים, האישורים והשיבוצים של הסבב. <b>אין דרך לשחזר אותם מהממשק.</b> ב-SAP לא משתנה דבר.
            </Typography>
            {round.status !== 'closed' && <Alert severity="warning">הסבב עדיין פעיל. מי שסופר בו עכשיו יאבד את הספירה שלו.</Alert>}
            <TextField
              label="לאישור, הקלידו את שם הסבב"
              placeholder={round.name}
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoComplete="off"
              fullWidth
              slotProps={{ inputLabel: { shrink: true } }}
            />
            {del.error && <Alert severity="error">{del.error instanceof ApiError ? del.error.message : 'המחיקה נכשלה'}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={del.isPending}>
            ביטול
          </Button>
          <Button color="error" variant="contained" onClick={() => del.mutate()} disabled={text.trim() !== round.name.trim() || del.isPending}>
            {del.isPending ? 'מוחק…' : 'מחיקה סופית'}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
