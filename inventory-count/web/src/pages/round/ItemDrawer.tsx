import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Divider,
  Drawer,
  IconButton,
  MenuItem,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
  Chip,
  Checkbox,
  CircularProgress,
  FormControlLabel,
} from '@mui/material';
import CloseRounded from '@mui/icons-material/CloseRounded';
import CheckRounded from '@mui/icons-material/CheckRounded';
import PrintRounded from '@mui/icons-material/PrintRounded';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type ItemHistory } from '../../api/client';
import { ComparisonChip, Field, ItemStateChip } from '../../components/ui';
import { dateTime, num, signed, TYPE_HE } from '../../format';
import { useLabelPrint } from '../../components/LabelPrint';
import { useMeta, useOncePerPress } from '../../hooks';
import { tokens } from '../../theme/theme';
import type { RoundData } from '../RoundPage';

type Target = { warehouse: string; itemCode: string };

export function ItemDrawer({
  data,
  target,
  onClose,
  next,
  onOpen,
}: {
  data: RoundData;
  target: Target | null;
  onClose: () => void;
  /** the next item in the list as it is shown now (item 4: "approve and next"); null = this is the last one */
  next?: Target | null;
  onOpen?: (t: Target) => void;
}) {
  return (
    <Drawer anchor="right" open={!!target} onClose={onClose} PaperProps={{ sx: { width: { xs: '100%', sm: 560 }, maxWidth: '100%' } }}>
      {target && (
        <ItemDetail
          key={`${target.warehouse}-${target.itemCode}`}
          data={data}
          target={target}
          onClose={onClose}
          next={next ?? null}
          onOpen={onOpen}
        />
      )}
    </Drawer>
  );
}

function ItemDetail({
  data,
  target,
  onClose,
  next,
  onOpen,
}: {
  data: RoundData;
  target: Target;
  onClose: () => void;
  next: Target | null;
  onOpen?: (t: Target) => void;
}) {
  const id = data.round.id;
  const qc = useQueryClient();
  const key = ['item', id, target.warehouse, target.itemCode];
  const h = useQuery({
    queryKey: key,
    queryFn: () => api.get<ItemHistory>(`/api/rounds/${id}/items/${encodeURIComponent(target.warehouse)}/${encodeURIComponent(target.itemCode)}`),
  });
  const meta = useMeta();
  const label = useLabelPrint(true);
  const refresh = (next: ItemHistory) => {
    qc.setQueryData(key, next);
    void qc.invalidateQueries({ queryKey: ['items', id] });
    void qc.invalidateQueries({ queryKey: ['dashboard', id] });
  };

  const [recountNote, setRecountNote] = useState('');
  const [assignee, setAssignee] = useState<number | ''>('');
  const [approveQty, setApproveQty] = useState('');
  const [approveNote, setApproveNote] = useState('');
  const [zeroOk, setZeroOk] = useState(false);
  // Prefilled once, and only from a real figure: an item nobody counted starts EMPTY, never 0 (Izik: no zeroing).
  const prefilled = useRef(false);
  useEffect(() => {
    const s = h.data?.summary;
    if (!h.data || prefilled.current) return;
    prefilled.current = true;
    const v = h.data.approval?.approvedQty ?? s?.approvedQty ?? s?.recounted ?? s?.counted ?? null;
    if (v !== null) setApproveQty(String(v));
  }, [h.data]);
  const uncounted = !!h.data && h.data.actions.every((a) => a.status !== 'saved');
  const zeroUncounted = uncounted && approveQty !== '' && Number(approveQty) === 0;
  // "approve and next" (item 4): the next item is taken when the button is pressed, before the list refreshes
  const goNext = useRef<Target | null>(null);

  const once = useOncePerPress();
  const recount = useMutation({
    mutationFn: () =>
      api.post<ItemHistory>(`/api/rounds/${id}/recounts`, {
        ...target,
        assignedTo: assignee === '' ? null : assignee,
        note: recountNote || undefined,
      }),
    onSuccess: (r) => (refresh(r), setRecountNote('')),
  });
  const approve = useMutation({
    mutationFn: () =>
      api.post<ItemHistory>(`/api/rounds/${id}/approvals`, {
        ...target,
        qty: Number(approveQty),
        note: approveNote || undefined,
        ...(zeroUncounted ? { confirmUncountedZero: true } : {}),
      }),
    onSuccess: (r) => {
      refresh(r);
      setApproveNote('');
      const n = goNext.current;
      goNext.current = null;
      if (n && onOpen) onOpen(n);
    },
    onError: () => {
      goNext.current = null;
    },
  });
  // the server's rule (red team 19.12): a quantity other than the count needs an explanation of 5+ characters
  const countedQty = h.data?.summary?.recounted ?? h.data?.summary?.counted ?? null;
  const needsNote = approveQty !== '' && countedQty !== null && Number(approveQty) !== countedQty;
  const noteMissing = needsNote && approveNote.trim().length < 5;
  const canApprove = approveQty !== '' && !approve.isPending && (!zeroUncounted || zeroOk) && !noteMissing;
  const doApprove = (andNext: boolean) => {
    goNext.current = andNext ? next : null;
    approve.mutate();
  };
  const revoke = useMutation({
    mutationFn: () => api.post<ItemHistory>(`/api/rounds/${id}/approvals/revoke`, target),
    onSuccess: refresh,
  });

  const closed = data.round.status === 'closed';
  const s = h.data?.summary;

  return (
    <Stack sx={{ height: '100%' }}>
      <Stack direction="row" alignItems="flex-start" spacing={1} sx={{ p: 2.5, pb: 2, borderBottom: `1px solid ${tokens.line}` }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="h3" component="h2">
            {h.data?.itemName ?? '…'}
          </Typography>
          <Typography variant="body2">
            מק״ט <span dir="ltr">{target.itemCode}</span> · מחסן {target.warehouse}
            {h.data?.barcodes[0] ? (
              <>
                {' '}
                · ברקוד <span dir="ltr">{h.data.barcodes[0]}</span>
              </>
            ) : null}
          </Typography>
        </Box>
        <IconButton aria-label="סגירה" onClick={onClose}>
          <CloseRounded />
        </IconButton>
      </Stack>

      <Box sx={{ flex: 1, overflowY: 'auto', p: 2.5 }}>
        {h.isLoading || !h.data ? (
          <Skeleton variant="rounded" height={240} />
        ) : (
          <Stack spacing={3}>
            <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 2 }}>
              <Field label="יתרת SAP (צילום מצב)" strong>
                {num(h.data.sapQty)}
              </Field>
              <Field label="נספר" strong>
                {num(s?.counted)}
              </Field>
              <Field label="ספירה חוזרת" strong>
                {num(s?.recounted)}
              </Field>
              <Field label="כמות סופית" strong>
                {num(s?.finalQty)}
              </Field>
              <Field label="הפרש" strong>
                {signed(s?.diff)}
              </Field>
              <Box>
                <Typography variant="body2" sx={{ fontSize: '0.8rem', mb: 0.5 }}>
                  מצב
                </Typography>
                <Stack spacing={0.5} alignItems="flex-start">
                  {s && <ItemStateChip state={s.state} />}
                  {s?.comparison && <ComparisonChip value={s.comparison} />}
                </Stack>
              </Box>
            </Box>

            {h.data.serials.length > 0 && (
              <Box>
                <Typography variant="h4" sx={{ mb: 1 }}>
                  מספרים סידוריים · נמצאו {num(h.data.serials.filter((x) => x.found).length)} מתוך {num(h.data.serials.length)}
                </Typography>
                <Stack direction="row" flexWrap="wrap" useFlexGap gap={1}>
                  {h.data.serials.map((x) => (
                    <Chip
                      key={x.serial}
                      label={<bdi>{x.mnfSerial}</bdi>}
                      title={x.serial !== x.mnfSerial ? `מס״ד מערכת: ${x.serial}` : undefined}
                      sx={x.found ? { bgcolor: tokens.successTint, color: tokens.success } : { bgcolor: tokens.dangerTint, color: tokens.danger }}
                      icon={x.found ? <CheckRounded /> : undefined}
                      {...(() => {
                        const sn = label.printable(x.mnfSerial, x.serial);
                        return sn
                          ? {
                              onDelete: () => label.print(sn),
                              deleteIcon: label.pendingSn === sn ? <CircularProgress size={16} /> : <PrintRounded aria-label={`הדפסת מדבקה ${sn}`} />,
                            }
                          : {};
                      })()}
                    />
                  ))}
                </Stack>
                {meta?.labelPrint && h.data.serials.some((x) => label.printable(x.mnfSerial, x.serial)) && (
                  <Typography variant="body2" sx={{ mt: 1, fontSize: '0.8rem' }}>
                    לחיצה על סמל המדפסת מדפיסה מיד מדבקה למס״ד.
                  </Typography>
                )}
                {label.message}
              </Box>
            )}

            <Box>
              <Typography variant="h4" sx={{ mb: 1 }}>
                היסטוריית ספירות
              </Typography>
              {h.data.actions.length === 0 ? (
                <Typography variant="body2">הפריט עוד לא נספר.</Typography>
              ) : (
                <Box sx={{ overflowX: 'auto', border: `1px solid ${tokens.line}`, borderRadius: 2 }}>
                  {/* quantity first, so a phone never cuts it off; zone folds under the counter's name on a phone (Izik 27.12) */}
                  <Table size="small" sx={{ '& td, & th': { px: { xs: 1, sm: 2 } } }}>
                    <TableHead>
                      <TableRow>
                        <TableCell>כמות</TableCell>
                        <TableCell>סופר</TableCell>
                        <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>אזור</TableCell>
                        <TableCell>סוג</TableCell>
                        <TableCell>זמן</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {h.data.actions.map((a) => (
                        <TableRow key={a.id} sx={{ opacity: a.status === 'cancelled' ? 0.55 : 1 }}>
                          <TableCell sx={{ fontWeight: 700, textDecoration: a.status === 'cancelled' ? 'line-through' : 'none' }}>
                            {num(a.qty)}
                          </TableCell>
                          <TableCell>
                            {a.userName}
                            <Typography variant="body2" sx={{ fontSize: '0.75rem', display: { xs: 'block', sm: 'none' } }}>
                              אזור {a.zoneName ?? '—'}
                            </Typography>
                          </TableCell>
                          <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>{a.zoneName ?? '—'}</TableCell>
                          <TableCell>
                            {TYPE_HE[a.type]}
                            {a.serial && (
                              <Typography variant="body2" sx={{ fontSize: '0.75rem' }}>
                                מס״ד <bdi>{a.serial}</bdi>
                              </Typography>
                            )}
                            {a.status === 'cancelled' && (
                              <Typography variant="body2" sx={{ fontSize: '0.75rem' }}>
                                בוטל ע״י {a.cancelledBy}: {a.cancelReason}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell sx={{ whiteSpace: { sm: 'nowrap' }, fontSize: { xs: '0.75rem', sm: 'inherit' } }}>
                            {dateTime(a.createdAt)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </Box>
              )}
            </Box>

            {h.data.notes.length > 0 && (
              <Box sx={{ p: 1.5, borderRadius: 2, bgcolor: tokens.accentTint }}>
                <Typography variant="h4" sx={{ mb: 1 }}>
                  הערות סופרים
                </Typography>
                <Stack spacing={1}>
                  {h.data.notes.map((n) => (
                    <Box key={n.id}>
                      <Typography sx={{ color: 'text.primary', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{n.text}</Typography>
                      <Typography variant="body2" sx={{ fontSize: '0.75rem' }}>
                        {n.userName} · {dateTime(n.createdAt)}
                      </Typography>
                    </Box>
                  ))}
                </Stack>
              </Box>
            )}

            {h.data.recounts.length > 0 && (
              <Box>
                <Typography variant="h4" sx={{ mb: 1 }}>
                  בקשות לספירה חוזרת
                </Typography>
                {h.data.recounts.map((r) => (
                  <Typography key={r.id} variant="body2" sx={{ color: 'text.primary' }}>
                    {dateTime(r.createdAt)} · {r.createdBy}
                    {r.assignedTo ? ` → ${r.assignedTo}` : ' → כל סופר'} · {r.status === 'open' ? 'פתוחה' : 'הסתיימה'}
                    {r.note ? ` · ${r.note}` : ''}
                  </Typography>
                ))}
              </Box>
            )}

            <Divider />

            {data.round.status === 'review' && !s?.openRecount && (
              <Stack spacing={1.5}>
                <Typography variant="h4">הוראה לספירה חוזרת</Typography>
                <Typography variant="body2">הספירה החוזרת נשמרת בנפרד ולא דורסת את המקורית.</Typography>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                  <TextField
                    select
                    size="small"
                    label="סופר"
                    value={assignee}
                    onChange={(e) => setAssignee(e.target.value === '' ? '' : Number(e.target.value))}
                    sx={{ minWidth: 180 }}
                  >
                    <MenuItem value="">כל סופר במחסן</MenuItem>
                    {data.assignments
                      .filter((a) => a.warehouse === target.warehouse)
                      .map((a) => (
                        <MenuItem key={a.userId} value={a.userId}>
                          {a.displayName} · {a.zoneName}
                        </MenuItem>
                      ))}
                  </TextField>
                  <TextField size="small" label="הערה לסופר" value={recountNote} onChange={(e) => setRecountNote(e.target.value)} fullWidth />
                </Stack>
                {recount.error && <Alert severity="error">{recount.error instanceof ApiError ? recount.error.message : 'נכשל'}</Alert>}
                <Box>
                  <Button variant="outlined" onClick={() => once(recount.mutate)} disabled={recount.isPending}>
                    שליחה לספירה חוזרת
                  </Button>
                </Box>
              </Stack>
            )}

            {!closed && (
              <Stack spacing={1.5}>
                <Typography variant="h4">אישור כמות סופית</Typography>
                {h.data.approval && (
                  <Alert severity="success">
                    אושר {num(h.data.approval.approvedQty)} ע״י {h.data.approval.approvedBy} · {dateTime(h.data.approval.approvedAt)}
                    {h.data.approval.note ? ` · ${h.data.approval.note}` : ''}
                  </Alert>
                )}
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                  <TextField
                    size="small"
                    label="כמות מאושרת"
                    value={approveQty}
                    onChange={(e) => {
                      setApproveQty(e.target.value.replace(/\D/g, '').slice(0, 7));
                      setZeroOk(false);
                    }}
                    placeholder={uncounted ? 'לא נספר' : undefined}
                    inputProps={{ inputMode: 'numeric' }}
                    sx={{ maxWidth: { sm: 150 } }}
                  />
                  <TextField
                    size="small"
                    label={needsNote ? 'הסבר (חובה: הכמות שונה ממה שנספר)' : 'הערה'}
                    required={needsNote}
                    error={noteMissing && approveNote !== ''}
                    helperText={needsNote ? `נספרו ${num(countedQty)}. הסבר של 5 תווים לפחות נשמר ביומן.` : undefined}
                    value={approveNote}
                    onChange={(e) => setApproveNote(e.target.value)}
                    fullWidth
                  />
                </Stack>
                {uncounted && approveQty === '' && <Typography variant="body2">הפריט לא נספר. כדי לאשר, הקלידו כמות.</Typography>}
                {zeroUncounted && (
                  <Alert severity="warning">
                    הפריט לא נספר, ואישור 0 יאפס את המלאי שלו ב-SAP (יתרה היום: {num(h.data.sapQty)}).
                    <FormControlLabel
                      sx={{ display: 'flex', mt: 0.5 }}
                      control={<Checkbox size="small" checked={zeroOk} onChange={(e) => setZeroOk(e.target.checked)} />}
                      label="בדקתי – הפריט לא נמצא, לאפס"
                    />
                  </Alert>
                )}
                {(approve.error || revoke.error) && <Alert severity="error">{((approve.error ?? revoke.error) as ApiError).message}</Alert>}
                <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                  {next && onOpen && (
                    <Button variant="contained" onClick={() => doApprove(true)} disabled={!canApprove}>
                      אשר והבא
                    </Button>
                  )}
                  <Button variant={next && onOpen ? 'outlined' : 'contained'} onClick={() => doApprove(false)} disabled={!canApprove}>
                    אישור כמות
                  </Button>
                  {next && onOpen && (
                    <Button onClick={() => onOpen(next)} disabled={approve.isPending}>
                      דלג לבא
                    </Button>
                  )}
                  {h.data.approval && (
                    <Button onClick={() => revoke.mutate()} disabled={revoke.isPending}>
                      ביטול האישור
                    </Button>
                  )}
                </Stack>
                <Typography variant="body2">הכמות המאושרת היא זו שתישלח למסמך ספירת המלאי ב-SAP.</Typography>
              </Stack>
            )}
          </Stack>
        )}
      </Box>
    </Stack>
  );
}
