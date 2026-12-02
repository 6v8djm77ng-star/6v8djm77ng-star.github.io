import { useState } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, Paper, Stack, TextField, Typography } from '@mui/material';
import SendRounded from '@mui/icons-material/SendRounded';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink } from 'react-router-dom';
import { api, ApiError, type FreezeCheck, type Round } from '../../api/client';
import { num } from '../../format';
import { useMeta } from '../../hooks';
import { tokens } from '../../theme/theme';
import { ZeroingConfirm, type ZeroedItem } from '../../components/ZeroingConfirm';

interface CloseCheck {
  ok: boolean;
  blockers: { code: string; message: string }[];
  freeze: FreezeCheck;
  lines: number;
  uncountedWithStock: number;
  zeroedUnits: number;
  zeroedItems: ZeroedItem[];
  unapprovedDiffs: number;
  openRecounts: number;
}

/**
 * Review step: one deliberate "close and send to SAP" action on the round screen itself.
 * Nothing is ever sent automatically; the button re-checks everything on the server.
 */
export function ReviewClosePanel({ round }: { round: Round }) {
  const qc = useQueryClient();
  const meta = useMeta();
  const [confirmed, setConfirmed] = useState(false);
  const [confirmZeroing, setConfirmZeroing] = useState(false);
  const [ack, setAck] = useState(false);
  const [note, setNote] = useState('');
  const inReview = round.status === 'review';
  const closedUnsent = round.status === 'closed' && !round.sapSentAt;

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
  const closeAndSend = useMutation({
    mutationFn: () =>
      api.post<{ closed: boolean; sent: { docNum: number; lines: number } }>(`/api/rounds/${round.id}/close-and-send`, {
        confirmed: true,
        confirmZeroing: confirmZeroing || undefined,
        acknowledgeMovements: ack || undefined,
        note: note || undefined,
      }),
    onSuccess: refresh,
    onError: refresh,
  });
  const retryPreview = useQuery({
    queryKey: ['sap-preview', round.id],
    queryFn: () => api.get<{ lines: number; uncountedWithStock: number; zeroedUnits: number; negative: number }>(`/api/rounds/${round.id}/sap-preview`),
    enabled: closedUnsent,
  });
  const [retryZeroing, setRetryZeroing] = useState(false);
  const retrySend = useMutation({
    mutationFn: () =>
      api.post<{ docNum: number; lines: number }>(`/api/rounds/${round.id}/send-to-sap`, { confirmZeroing: retryZeroing || undefined }),
    onSuccess: refresh,
  });

  if (!inReview && !closedUnsent) return null;

  if (closedUnsent) {
    return (
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 3, borderColor: tokens.warning }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
          <Typography sx={{ flex: 1 }}>
            <b>הסבב סגור אבל עדיין לא נשלח ל-SAP.</b> השליחה תתבצע רק כשתלחץ על הכפתור.
          </Typography>
          <Button
            variant="contained"
            startIcon={<SendRounded />}
            onClick={() => retrySend.mutate()}
            disabled={retrySend.isPending || !retryPreview.data || (retryPreview.data.uncountedWithStock > 0 && !retryZeroing)}
          >
            {retrySend.isPending ? 'שולח…' : 'שליחה ל-SAP'}
          </Button>
        </Stack>
        {retryPreview.data && retryPreview.data.uncountedWithStock > 0 && (
          <Box sx={{ mt: 1.5 }}>
            <ZeroingConfirm
              count={retryPreview.data.uncountedWithStock}
              units={retryPreview.data.zeroedUnits}
              checked={retryZeroing}
              onChange={setRetryZeroing}
            />
          </Box>
        )}
        {retrySend.error && <Alert severity="error" sx={{ mt: 1.5 }}>{retrySend.error instanceof ApiError ? retrySend.error.message : 'השליחה נכשלה'}</Alert>}
      </Paper>
    );
  }

  const c = check.data;
  const freezeDirty = c && !c.freeze.clean;
  const zeroingOk = !c || c.uncountedWithStock === 0 || confirmZeroing;
  const canSend = !!c && c.ok && confirmed && zeroingOk && (!freezeDirty || (ack && note.trim().length > 0)) && !closeAndSend.isPending;

  return (
    <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 3, borderColor: tokens.accent }}>
      <Stack spacing={2}>
        <Box>
          <Typography variant="h3" component="h2">
            בקרה: סגירה ושליחה ל-SAP
          </Typography>
          <Typography variant="body2">
            בדקו הפרשים ואשרו כמויות בלשונית "פריטים והפרשים". כשהכל מוכן, לחיצה אחת סוגרת את הסבב ושולחת ל-SAP. שום דבר לא נשלח בלי הלחיצה הזו.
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
            <Typography sx={{ fontWeight: 600 }}>{num(c.lines)} שורות יישלחו למסמך ספירת המלאי.</Typography>
          </Stack>
        ) : null}

        {freezeDirty && (
          <Stack spacing={1}>
            <FormControlLabel
              control={<Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)} />}
              label="בדקתי את תנועות המלאי ואני מאשר לסגור בכל זאת"
            />
            <TextField size="small" label="הסבר (נשמר ביומן)" value={note} onChange={(e) => setNote(e.target.value)} />
          </Stack>
        )}

        {c && c.ok && (
          <ZeroingConfirm
            count={c.uncountedWithStock}
            units={c.zeroedUnits}
            items={c.zeroedItems}
            checked={confirmZeroing}
            onChange={setConfirmZeroing}
          />
        )}

        {meta?.sapMode === 'mock' && <Alert severity="info">מצב הדגמה: לא ייווצר מסמך ב-SAP אמיתי.</Alert>}

        <FormControlLabel
          control={<Checkbox checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={!c?.ok} />}
          label="בדקתי את ההפרשים ואני מאשר לסגור את הסבב ולשלוח ל-SAP"
        />
        {closeAndSend.error && (
          <Alert severity="error">{closeAndSend.error instanceof ApiError ? closeAndSend.error.message : 'הפעולה נכשלה'}</Alert>
        )}
        {closeAndSend.data && (
          <Alert severity="success">
            הסבב נסגר ונשלח ל-SAP · מסמך {closeAndSend.data.sent.docNum} · {num(closeAndSend.data.sent.lines)} שורות
          </Alert>
        )}
        <Box>
          <Button
            variant="contained"
            size="large"
            startIcon={closeAndSend.isPending ? <CircularProgress size={20} color="inherit" /> : <SendRounded />}
            onClick={() => closeAndSend.mutate()}
            disabled={!canSend}
          >
            {closeAndSend.isPending ? 'סוגר ושולח…' : 'סגירה ושליחה ל-SAP'}
          </Button>
        </Box>
      </Stack>
    </Paper>
  );
}
