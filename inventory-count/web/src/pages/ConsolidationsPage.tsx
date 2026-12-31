import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Paper,
  Select,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import AddRounded from '@mui/icons-material/AddRounded';
import MergeTypeRounded from '@mui/icons-material/MergeTypeRounded';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, type Consolidation, type ConsolidationCandidate, type ConsolidationView } from '../api/client';
import { ConsolidatedItems } from '../components/ConsolidatedItems';
import { SendApproval } from '../components/SendApproval';
import { ReleaseFromSap } from '../components/ReleaseFromSap';
import { EmptyState } from '../components/ui';
import { dateTime, num } from '../format';
import { useMe, useMeta, useOncePerPress } from '../hooks';

type ListData = { consolidations: Consolidation[]; candidates: ConsolidationCandidate[] };

/** Default name, as rounds are named: "ריכוז ספירות 27.12.2026". */
const localDateName = () =>
  `ריכוז ספירות ${new Intl.DateTimeFormat('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Jerusalem' }).format(new Date()).replace(/\//g, '.')}`;

const errText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/**
 * Consolidation (Izik + Maly 27.12, as in EasySale): several closed rounds become one counting document in SAP.
 * SAP allows an item in only one open counting document per warehouse, so parallel rounds of a warehouse go together.
 */
export function ConsolidationsPage() {
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['consolidations'], queryFn: () => api.get<ListData>('/api/consolidations') });
  const [creating, setCreating] = useState(false);

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" alignItems="center" spacing={2}>
        <Box sx={{ flex: 1 }}>
          <Typography variant="h1">ריכוז ספירות</Typography>
          <Typography variant="body2" sx={{ mt: 0.5 }}>
            כמה סבבים סגורים הופכים למסמך ספירה אחד ב-SAP. פריט שנספר ביותר מסבב אחד נסכם, אחרי אישור מנהל.
          </Typography>
        </Box>
        <Button variant="contained" startIcon={<AddRounded />} onClick={() => setCreating(true)} disabled={!q.data}>
          ריכוז חדש
        </Button>
      </Stack>

      {q.error && <Alert severity="error">{errText(q.error, 'הטעינה נכשלה')}</Alert>}

      <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
        {q.isLoading ? (
          <Stack spacing={1} sx={{ p: 2 }}>
            {[0, 1].map((i) => (
              <Skeleton key={i} variant="rounded" height={44} />
            ))}
          </Stack>
        ) : !q.data?.consolidations.length ? (
          <EmptyState title="עדיין אין ריכוזים" icon={<MergeTypeRounded />}>
            סוגרים כל סבב כרגיל, ואז מרכזים כאן את הסבבים הסגורים למסמך ספירה אחד.
            {q.data && q.data.candidates.length < 2 && (
              <Box sx={{ mt: 1 }}>כרגע יש {num(q.data.candidates.length)} סבבים סגורים שעוד לא נשלחו ל-SAP. צריך לפחות שניים.</Box>
            )}
          </EmptyState>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>#</TableCell>
                  <TableCell>שם</TableCell>
                  <TableCell>סבבים</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>נוצר</TableCell>
                  <TableCell>מסמך SAP</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {q.data.consolidations.map((c) => (
                  <TableRow
                    key={c.id}
                    hover
                    sx={{ cursor: 'pointer' }}
                    tabIndex={0}
                    onClick={() => navigate(`/consolidations/${c.id}`)}
                    onKeyDown={(e) => e.key === 'Enter' && navigate(`/consolidations/${c.id}`)}
                  >
                    <TableCell>{c.id}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>
                      {c.name}
                      <Box component="span" sx={{ display: { xs: 'block', md: 'none' }, fontWeight: 400, color: 'text.secondary', fontSize: 13 }}>
                        {dateTime(c.createdAt)} · {c.createdBy}
                      </Box>
                    </TableCell>
                    <TableCell>{c.rounds.map((r) => `#${r.id}`).join(', ')}</TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>
                      {dateTime(c.createdAt)} · {c.createdBy}
                    </TableCell>
                    <TableCell>{c.sapDocNum ? `#${c.sapDocNum}` : <Chip size="small" label="טרם נשלח" />}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Paper>

      {q.data && (
        <CreateDialog
          open={creating}
          candidates={q.data.candidates}
          onClose={() => setCreating(false)}
          onCreated={(id) => navigate(`/consolidations/${id}`)}
        />
      )}
    </Stack>
  );
}

function CreateDialog({
  open,
  candidates,
  onClose,
  onCreated,
}: {
  open: boolean;
  candidates: ConsolidationCandidate[];
  onClose: () => void;
  onCreated: (id: number) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(localDateName());
  const [picked, setPicked] = useState<number[]>([]);
  const create = useMutation({
    mutationFn: () => api.post<{ consolidation: Consolidation }>('/api/consolidations', { name: name.trim(), roundIds: picked }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['consolidations'] });
      void qc.invalidateQueries({ queryKey: ['rounds'] });
      onCreated(r.consolidation.id);
    },
  });
  const toggle = (id: number) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <Dialog open={open} onClose={() => !create.isPending && onClose()} fullWidth maxWidth="sm">
      <DialogTitle>ריכוז ספירות חדש</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          <TextField label="שם הריכוז" value={name} onChange={(e) => setName(e.target.value)} fullWidth />
          {candidates.length === 0 ? (
            <Alert severity="info">אין סבבים סגורים שממתינים ל-SAP. קודם סוגרים את הסבבים, כל אחד במסך הסגירה שלו.</Alert>
          ) : (
            <Stack>
              <Typography variant="body2" sx={{ mb: 0.5 }}>
                בחרו לפחות שני סבבים סגורים שעוד לא נשלחו ל-SAP:
              </Typography>
              {candidates.map((c) => (
                <FormControlLabel
                  key={c.id}
                  control={<Checkbox checked={picked.includes(c.id)} onChange={() => toggle(c.id)} />}
                  label={
                    <span>
                      <b>
                        #{c.id} {c.name}
                      </b>{' '}
                      · מחסנים {c.warehouses.join(', ')} · {num(c.lines)} פריטים שנספרו
                      {c.closedAt ? ` · נסגר ${dateTime(c.closedAt)}` : ''}
                    </span>
                  }
                />
              ))}
            </Stack>
          )}
          <Alert severity="info">
            אחרי הריכוז, הסבבים האלה נשלחים ל-SAP רק דרך הריכוז, ואי אפשר לפתוח אותם מחדש. ביטול הריכוז (לפני השליחה) מחזיר אותם למצב הקודם.
          </Alert>
          {create.error && <Alert severity="error">{errText(create.error, 'יצירת הריכוז נכשלה')}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={create.isPending}>
          ביטול
        </Button>
        <Button variant="contained" onClick={() => create.mutate()} disabled={picked.length < 2 || !name.trim() || create.isPending}>
          {create.isPending ? 'יוצר…' : `ריכוז ${num(picked.length)} סבבים`}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function ConsolidationPage() {
  const id = Number(useParams().id);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const me = useMe();
  const meta = useMeta();
  const poster = !!me?.canPostSap;
  const once = useOncePerPress();
  const [confirm, setConfirm] = useState(false);
  const key = ['consolidation', id];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<ConsolidationView>(`/api/consolidations/${id}`) });
  const setView = (v: ConsolidationView) => qc.setQueryData(key, v);
  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['consolidations'] });
    void qc.invalidateQueries({ queryKey: ['rounds'] });
    void qc.invalidateQueries({ queryKey: ['round'] });
  };
  const choose = useMutation({
    mutationFn: (b: { warehouse: string; itemCode: string; source: string }) => api.post<ConsolidationView>(`/api/consolidations/${id}/choose`, b),
    onSuccess: setView,
  });
  const approveAll = useMutation({
    mutationFn: () => api.post<ConsolidationView>(`/api/consolidations/${id}/approve-all-sum`),
    onSuccess: setView,
  });
  const send = useMutation({
    mutationFn: () => api.post<{ docNum: number; lines: number; moved: number }>(`/api/consolidations/${id}/send-to-sap`),
    onSuccess: refreshAll,
  });
  const remove = useMutation({
    mutationFn: () => api.post(`/api/consolidations/${id}/delete`),
    onSuccess: () => {
      refreshAll();
      navigate('/consolidations', { replace: true });
    },
  });

  if (q.isLoading) return <Skeleton variant="rounded" height={160} />;
  if (q.error || !q.data) return <Alert severity="error">{errText(q.error, 'הריכוז לא נמצא')}</Alert>;
  const { consolidation: c, overlaps, pendingOverlaps, totalLines, negative } = q.data;
  const sent = !!c.sapSentAt;
  const editable = !sent && !c.sapSendAttemptedAt;
  const blocked = !!meta?.sapApproval && !c.sapApprovedAt && !c.sapSendAttemptedAt;

  return (
    <Stack spacing={2.5}>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="h1">{c.name}</Typography>
          <Typography variant="body2" sx={{ mt: 0.5 }}>
            ריכוז #{c.id} · נוצר {dateTime(c.createdAt)} ע״י {c.createdBy} · {num(totalLines)} פריטים
            {c.sapDocNum ? ` · מסמך ספירה ${c.sapDocNum} ב-SAP (טיוטה)` : ''}
          </Typography>
        </Box>
        {editable && (
          <Button color="error" onClick={() => remove.mutate()} disabled={remove.isPending}>
            ביטול הריכוז
          </Button>
        )}
      </Stack>
      {remove.error && <Alert severity="error">{errText(remove.error, 'הביטול נכשל')}</Alert>}

      <Paper variant="outlined" sx={{ borderRadius: 3, p: 2 }}>
        <Typography variant="h4" sx={{ mb: 1 }}>
          הסבבים בריכוז
        </Typography>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {c.rounds.map((r) => (
            <Chip
              key={r.id}
              component={RouterLink}
              to={`/rounds/${r.id}`}
              clickable
              label={`#${r.id} ${r.name} · מחסנים ${r.warehouses.join(', ')}`}
            />
          ))}
        </Stack>
      </Paper>

      <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }} sx={{ p: 2 }}>
          <Box sx={{ flex: 1 }}>
            <Typography variant="h4">פריטים שנספרו ביותר מסבב אחד</Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              ברירת המחדל: סכום הסבבים (כל סבב ספר אזור אחר). אם אותו מקום נספר פעמיים, בחרו את הסבב שהספירה שלו נכונה.
            </Typography>
          </Box>
          {editable && pendingOverlaps > 0 && (
            <Button variant="outlined" onClick={() => approveAll.mutate()} disabled={approveAll.isPending}>
              אישור כל הנותרים כסכום ({num(pendingOverlaps)})
            </Button>
          )}
        </Stack>
        {(choose.error || approveAll.error) && (
          <Alert severity="error" sx={{ mx: 2, mb: 2 }}>
            {errText(choose.error ?? approveAll.error, 'השמירה נכשלה')}
          </Alert>
        )}
        {overlaps.length === 0 ? (
          <Alert severity="success" sx={{ m: 2, mt: 0 }}>
            אין פריטים שנספרו ביותר מסבב אחד. אין מה לאשר.
          </Alert>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>מחסן</TableCell>
                  <TableCell>פריט</TableCell>
                  <TableCell>נספר בסבבים</TableCell>
                  <TableCell>נכנס למסמך</TableCell>
                  <TableCell align="left">כמות</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {overlaps.map((l) => (
                  <TableRow key={`${l.warehouse}|${l.itemCode}`} sx={l.choice === null ? { bgcolor: 'warning.light' } : undefined}>
                    <TableCell>{l.warehouse}</TableCell>
                    <TableCell>
                      <b>{l.itemCode}</b>
                      <Box component="span" sx={{ display: 'block', color: 'text.secondary', fontSize: '0.85rem' }}>
                        {l.itemName}
                      </Box>
                    </TableCell>
                    <TableCell>
                      {l.contributions.map((x) => (
                        <Box key={x.roundId}>
                          #{x.roundId} {x.roundName}: <b>{num(x.qty)}</b>
                        </Box>
                      ))}
                    </TableCell>
                    <TableCell>
                      {editable ? (
                        <Select
                          size="small"
                          value={l.choice ?? ''}
                          displayEmpty
                          onChange={(e) => choose.mutate({ warehouse: l.warehouse, itemCode: l.itemCode, source: String(e.target.value) })}
                          disabled={choose.isPending}
                          sx={{ minWidth: 190 }}
                          inputProps={{ 'aria-label': `מה נכנס למסמך עבור ${l.itemCode}` }}
                        >
                          <MenuItem value="" disabled>
                            לא אושר · יש לבחור
                          </MenuItem>
                          <MenuItem value="sum">סכום הסבבים</MenuItem>
                          {l.contributions.map((x) => (
                            <MenuItem key={x.roundId} value={String(x.roundId)}>
                              רק סבב #{x.roundId}
                            </MenuItem>
                          ))}
                        </Select>
                      ) : l.choice === 'sum' ? (
                        'סכום הסבבים'
                      ) : (
                        `רק סבב #${l.choice}`
                      )}
                    </TableCell>
                    <TableCell align="left" sx={{ fontWeight: 700 }}>
                      {num(l.qty)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Paper>

      <ConsolidatedItems id={id} roundIds={c.rounds.map((r) => r.id)} version={q.dataUpdatedAt} />

      <Paper variant="outlined" sx={{ borderRadius: 3, p: 2 }}>
        <Stack spacing={1.5}>
          <Typography variant="h4">העברה ל-SAP</Typography>
          {meta?.sapMode === 'mock' && <Alert severity="warning">מצב הדגמה: שום דבר לא נכתב ל-SAP אמיתי.</Alert>}
          {sent ? (
            <>
              <Alert severity="success">
                מסמך ספירה {c.sapDocNum} נוצר ב-SAP (פתוח) · {c.sapSentBy ?? ''} · {dateTime(c.sapSentAt)}. את עדכון המלאי עושים ב-SAP: Inventory
                Posting ← "העתק מ" ← מסמך ספירה {c.sapDocNum}.
              </Alert>
              {c.sapMovedLines.length > 0 && (
                <Alert severity="warning">
                  {num(c.sapMovedLines.length)} פריטים זזו ב-SAP אחרי הספירה ולא נשלחו. יש לטפל בהם ידנית:{' '}
                  {c.sapMovedLines.map((l) => `${l.itemCode} (מחסן ${l.warehouse}, נספר ${num(l.countedQty)})`).join(', ')}
                </Alert>
              )}
              <ReleaseFromSap
                url={`/api/consolidations/${id}/release-from-sap`}
                docNum={c.sapDocNum}
                onDone={() => {
                  navigate('/consolidations', { replace: true });
                  qc.removeQueries({ queryKey: key });
                  refreshAll();
                }}
              />
            </>
          ) : (
            <>
              <Typography>
                יישלח מסמך ספירה אחד עם <b>{num(totalLines)}</b> פריטים שנספרו. פריטים שלא נספרו לא נשלחים ולא מתאפסים. פריטים שזזו ב-SAP אחרי הספירה
                לא נשלחים, ויופיעו כאן לטיפול ידני.
              </Typography>
              {pendingOverlaps > 0 && <Alert severity="warning">{num(pendingOverlaps)} פריטים עדיין לא אושרו. יש לאשר אותם לפני השליחה.</Alert>}
              {negative > 0 && <Alert severity="error">{num(negative)} פריטים עם כמות שלילית. יש לתקן אותם בסבב.</Alert>}
              {c.sapSendAttemptedAt && (
                <Alert severity="warning">
                  שליחה קודמת לא הסתיימה בבירור. בלחיצה, המערכת תבדוק קודם ב-SAP אם המסמך כבר נוצר, ולא תיצור מסמך שני.
                </Alert>
              )}
              {meta?.sapApproval && (
                <SendApproval
                  url={`/api/consolidations/${id}/send-approval`}
                  approvedAt={c.sapApprovedAt}
                  approvedBy={c.sapApprovedBy}
                  ready={pendingOverlaps === 0 && negative === 0 && totalLines > 0}
                  onDone={refreshAll}
                />
              )}
              {!poster ? (
                <Alert severity="info">את ההעברה ל-SAP עושה המשתמש המורשה. אפשר כבר לאשר את הפריטים שנספרו ביותר מסבב אחד.</Alert>
              ) : (
                <>
                  <FormControlLabel
                    control={<Checkbox checked={confirm} disabled={blocked} onChange={(e) => setConfirm(e.target.checked)} />}
                    label="בדקתי את הריכוז ואני מאשרת ליצור מסמך ספירה פתוח אחד ב-SAP"
                  />
                  {send.error && <Alert severity="error">{errText(send.error, 'ההעברה נכשלה')}</Alert>}
                  <Box>
                    <Button
                      variant="contained"
                      onClick={() => once(send.mutate)}
                      disabled={!confirm || blocked || send.isPending || pendingOverlaps > 0 || negative > 0}
                    >
                      {send.isPending ? 'יוצר מסמך ב-SAP…' : 'העברה ל-SAP כטיוטה'}
                    </Button>
                  </Box>
                </>
              )}
            </>
          )}
        </Stack>
      </Paper>
    </Stack>
  );
}
