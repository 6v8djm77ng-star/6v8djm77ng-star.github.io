import { useState } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, Paper, Stack, TextField, Typography } from '@mui/material';
import LockOutlined from '@mui/icons-material/LockOutlined';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink } from 'react-router-dom';
import { api, ApiError, type FreezeCheck, type Round } from '../../api/client';
import { num } from '../../format';
import { tokens } from '../../theme/theme';

interface CloseCheck {
  ok: boolean;
  blockers: { code: string; message: string }[];
  freeze: FreezeCheck;
  lines: number;
  uncountedWithStock: number;
  unapprovedDiffs: number;
  openRecounts: number;
}

/**
 * Review step: closes the round for review by Moti and Maly (Izik 17/12).
 * Closing sends nothing to SAP and zeroes nothing; the SAP transfer is a separate step for the authorised user.
 */
export function ReviewClosePanel({ round }: { round: Round }) {
  const qc = useQueryClient();
  const [confirmed, setConfirmed] = useState(false);
  const [ack, setAck] = useState(false);
  const [note, setNote] = useState('');
  const inReview = round.status === 'review';

  const check = useQuery({
    queryKey: ['close-check', round.id],
    queryFn: () => api.get<CloseCheck>(`/api/rounds/${round.id}/close-check`),
    enabled: inReview,
    refetchInterval: 30_000,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['round', round.id] });
    void qc.invalidateQueries({ queryKey: ['rounds'] });
    void qc.invalidateQueries({ queryKey: ['close-check', round.id] });
    void qc.invalidateQueries({ queryKey: ['dashboard', round.id] });
  };
  const close = useMutation({
    mutationFn: () =>
      api.post<{ round: Round }>(`/api/rounds/${round.id}/close`, {
        confirmed: true,
        acknowledgeMovements: ack || undefined,
        note: note || undefined,
      }),
    onSuccess: refresh,
    onError: refresh,
  });

  if (round.status === 'closed' && !round.sapSentAt) {
    return (
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderColor: tokens.warning }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
          <Typography sx={{ flex: 1 }}>
            <b>הסבב סגור וממתין לבדיקה.</b> ההעברה ל-SAP נעשית רק ע״י משתמש מורשה, בלשונית "סגירה, SAP ודוחות".
          </Typography>
          <Button variant="outlined" component={RouterLink} to={`/rounds/${round.id}/close`}>
            להעברה ל-SAP
          </Button>
        </Stack>
      </Paper>
    );
  }
  if (!inReview) return null;

  const c = check.data;
  const freezeDirty = c && !c.freeze.clean;
  const canClose = !!c && c.ok && confirmed && (!freezeDirty || (ack && note.trim().length > 0)) && !close.isPending;

  return (
    <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 3, borderColor: tokens.accent }}>
      <Stack spacing={2}>
        <Box>
          <Typography variant="h3" component="h2">
            בקרה: סגירת הסבב
          </Typography>
          <Typography variant="body2">
            בדקו הפרשים, בקשו ספירה חוזרת ואשרו כמויות בלשונית "פריטים והפרשים". הסגירה לא שולחת דבר ל-SAP ולא מאפסת שום פריט.
            אחריה הסבב עובר לבדיקה, וההעברה ל-SAP נעשית בנפרד ע״י המשתמש המורשה.
          </Typography>
        </Box>

        {check.isLoading ? (
          <Stack direction="row" spacing={1} alignItems="center">
            <CircularProgress size={18} />
            <Typography variant="body2">בודק מול SAP…</Typography>
          </Stack>
        ) : check.error ? (
          <Alert severity="error">{check.error instanceof ApiError ? check.error.message : 'הבדיקה נכשלה'}</Alert>
        ) : c ? (
          <Stack spacing={1}>
            {c.blockers.map((b) => (
              <Alert key={b.code} severity="error">
                {b.message}
                {b.code === 'OPEN_RECOUNTS' && (
                  <>
                    {' '}
                    <Button size="small" component={RouterLink} to={`/rounds/${round.id}/items?filter=recount`}>
                      לפריטים
                    </Button>
                  </>
                )}
              </Alert>
            ))}
            {c.freeze.clean ? (
              <Alert severity="success">אין תנועות מלאי ב-SAP מאז פתיחת הסבב.</Alert>
            ) : (
              <Alert severity="warning">
                נמצאו {num(c.freeze.movements.length)} תנועות מלאי ב-SAP בזמן הספירה.{' '}
                <Button size="small" component={RouterLink} to={`/rounds/${round.id}/close`}>
                  לפירוט
                </Button>
              </Alert>
            )}
            {c.unapprovedDiffs > 0 && (
              <Alert severity="info">
                {num(c.unapprovedDiffs)} פריטים עם הפרש לא אושרו ידנית. ייכנסו לפי הכמות שנספרה.{' '}
                <Button size="small" component={RouterLink} to={`/rounds/${round.id}/items?filter=diff`}>
                  לבדיקה
                </Button>
              </Alert>
            )}
            {c.uncountedWithStock > 0 && (
              <Alert severity="info">
                {num(c.uncountedWithStock)} פריטים עם יתרה לא נספרו. הם לא נשלחים ל-SAP והיתרה שלהם לא משתנה.
              </Alert>
            )}
            <Typography sx={{ fontWeight: 600 }}>{num(c.lines)} פריטים נספרו בסבב.</Typography>
          </Stack>
        ) : null}

        {freezeDirty && (
          <Stack spacing={1}>
            <FormControlLabel
              control={<Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)} />}
              label="בדקתי את תנועות המלאי ואני מאשר לסגור בכל זאת"
            />
            <TextField
              size="small"
              required
              label="הסבר (נשמר ביומן)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              error={ack && !note.trim()}
              helperText={!note.trim() ? 'חובה למלא הסבר כדי לסגור את הסבב' : ' '}
            />
          </Stack>
        )}

        <FormControlLabel
          control={<Checkbox checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={!c?.ok} />}
          label="בדקתי את ההפרשים ואני מאשר לסגור את הסבב לבדיקה"
        />
        {close.error && <Alert severity="error">{close.error instanceof ApiError ? close.error.message : 'הסגירה נכשלה'}</Alert>}
        <Box>
          <Button
            variant="contained"
            size="large"
            startIcon={close.isPending ? <CircularProgress size={20} color="inherit" /> : <LockOutlined />}
            onClick={() => close.mutate()}
            disabled={!canClose}
          >
            {close.isPending ? 'סוגר…' : 'סגירת הסבב לבדיקה'}
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
}
