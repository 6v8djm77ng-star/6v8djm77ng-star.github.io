import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import FileDownloadOutlined from '@mui/icons-material/FileDownloadOutlined';
import PictureAsPdfOutlined from '@mui/icons-material/PictureAsPdfOutlined';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink } from 'react-router-dom';
import { api, ApiError, type FreezeCheck, type Round } from '../../api/client';
import { dateTime, num, signed } from '../../format';
import { tokens } from '../../theme/theme';
import type { RoundData } from '../RoundPage';
import { Section } from './OverviewTab';
import { SendApproval } from '../../components/SendApproval';
import { ReleaseFromSap } from '../../components/ReleaseFromSap';
import { useMe, useMeta, useOncePerPress } from '../../hooks';

export function CloseTab({ data }: { data: RoundData }) {
  const { round } = data;
  return (
    <Box sx={{ display: 'grid', gap: 2.5, gridTemplateColumns: { xs: '1fr', lg: 'minmax(0,1.3fr) minmax(0,1fr)' }, alignItems: 'start' }}>
      <Stack spacing={2.5} sx={{ minWidth: 0 }}>
        <FreezeAndClose round={round} />
        <SapTransfer round={round} />
      </Stack>
      <Reports roundId={round.id} />
    </Box>
  );
}

function FreezeAndClose({ round }: { round: Round }) {
  const qc = useQueryClient();
  const [ack, setAck] = useState(false);
  // the same sign-off as the panel at the top (screens review 19.12: this button skipped it)
  const [reviewed, setReviewed] = useState(false);
  const [note, setNote] = useState('');
  const check = useQuery({
    queryKey: ['freeze', round.id],
    queryFn: () => api.get<FreezeCheck>(`/api/rounds/${round.id}/freeze-check`),
    enabled: false,
  });
  const once = useOncePerPress();
  const close = useMutation({
    mutationFn: () =>
      api.post<{ round: Round }>(`/api/rounds/${round.id}/close`, { confirmed: true, acknowledgeMovements: ack, note: note || undefined }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['round', round.id] });
      void qc.invalidateQueries({ queryKey: ['rounds'] });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'FREEZE_VIOLATION') qc.setQueryData(['freeze', round.id], e.details as FreezeCheck);
      else void qc.invalidateQueries({ queryKey: ['round', round.id] });
    },
  });
  const reopen = useMutation({
    mutationFn: () => api.post(`/api/rounds/${round.id}/status`, { status: 'review' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['round', round.id] }),
  });
  const fc = check.data;

  return (
    <Section title="בקרת הקפאה וסגירת הסבב">
      <Stack spacing={2} sx={{ p: 2 }}>
        <Typography variant="body2">
          המערכת בודקת ב-SAP אם נרשמה תנועת מלאי כלשהי במחסנים {round.warehouses.join(', ')} מאז צילום המצב ({dateTime(round.snapshotAt)}). תנועה כזו
          אומרת שההשוואה ליתרת SAP כבר לא מדויקת.
        </Typography>
        <Box>
          <Button variant="outlined" onClick={() => void check.refetch()} disabled={check.isFetching}>
            {check.isFetching ? 'בודק מול SAP…' : 'בדיקת הקפאה עכשיו'}
          </Button>
        </Box>
        {check.error && <Alert severity="error">{check.error instanceof ApiError ? check.error.message : 'הבדיקה נכשלה'}</Alert>}
        {fc && fc.clean && <Alert severity="success">ההקפאה נשמרה: אין תנועות מלאי מאז פתיחת הסבב. (נבדק {dateTime(fc.checkedAt)})</Alert>}
        {fc && !fc.clean && (
          <>
            <Alert severity="error">נמצאו {fc.movements.length} תנועות מלאי בזמן הסבב. ההפרשים בפריטים האלה לא אמינים.</Alert>
            <Box sx={{ overflowX: 'auto', border: `1px solid ${tokens.line}`, borderRadius: 2 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>מחסן</TableCell>
                    <TableCell>מק״ט</TableCell>
                    <TableCell>תיאור</TableCell>
                    <TableCell align="left">כמות</TableCell>
                    <TableCell>סוג מסמך / אסמכתא</TableCell>
                    <TableCell>תאריך</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {fc.movements.map((m) => (
                    <TableRow key={m.transNum}>
                      <TableCell>{m.warehouse}</TableCell>
                      <TableCell>{m.itemCode}</TableCell>
                      <TableCell>{m.itemName}</TableCell>
                      <TableCell align="left" sx={{ fontWeight: 700 }}>
                        {signed(m.qty)}
                      </TableCell>
                      <TableCell>
                        {m.transType} / {m.baseRef ?? '—'}
                      </TableCell>
                      <TableCell>{dateTime(m.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
          </>
        )}

        {round.status === 'review' && (
          <Stack spacing={1.5} sx={{ pt: 1 }}>
            <Typography variant="h4">סגירת הסבב</Typography>
            <Typography variant="body2">
              אחרי הסגירה אי אפשר לספור או לשנות אישורים. הסגירה לא שולחת דבר ל-SAP. אפשר להחזיר לבקרה כל עוד הסבב לא הועבר ל-SAP.
            </Typography>
            {fc && !fc.clean && (
              <>
                <FormControlLabel
                  control={<Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)} />}
                  label="בדקתי את התנועות ואני מאשר לסגור בכל זאת"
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
              </>
            )}
            {close.error && !(close.error instanceof ApiError && close.error.code === 'FREEZE_VIOLATION') && (
              <Alert severity="error">{close.error instanceof ApiError ? close.error.message : 'הסגירה נכשלה'}</Alert>
            )}
            <FormControlLabel
              control={<Checkbox checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />}
              label="בדקתי את ההפרשים ואני מאשר לסגור את הסבב לבדיקה"
            />
            <Box>
              <Button
                variant="contained"
                onClick={() => once(close.mutate)}
                disabled={!reviewed || close.isPending || (fc && !fc.clean && (!ack || !note.trim())) || false}
              >
                {close.isPending ? 'סוגר…' : 'סגירת הסבב'}
              </Button>
            </Box>
          </Stack>
        )}
        {round.status === 'open' || round.status === 'paused' ? (
          <Alert severity="info">כדי לסגור, לוחצים "סיום ספירה" למעלה. במסך הבקרה יופיע כפתור "סגירת הסבב לבדיקה".</Alert>
        ) : null}
        {round.status === 'closed' && !round.sapSentAt && (
          <Box>
            <Button onClick={() => reopen.mutate()} disabled={reopen.isPending}>
              החזרת הסבב לבקרה
            </Button>
          </Box>
        )}
      </Stack>
    </Section>
  );
}

interface PostingPreview {
  enabled: boolean;
  docNum: number;
  open: boolean;
  post: PostLine[];
  manual: PostLine[];
  /** SAP's in-warehouse qty in the counting document differs from the frozen snapshot: not posted automatically */
  mismatch: PostLine[];
  /** variance with no price in SAP: not posted automatically */
  noPrice: PostLine[];
  moved: PostLine[];
  unitsUp: number;
  unitsDown: number;
}
interface PostLine {
  lineNum: number;
  itemCode: string;
  itemName: string;
  warehouse: string;
  countedQty: number;
  inWhsQty: number;
  variance: number;
  snapshotQty?: number;
}

/**
 * Two SAP steps, only for the user set on the server (SAP_POSTERS), Izik 17/12:
 * 1. Inventory Counting document, left open (a draft: no stock change).
 * 2. After her final confirmation: Inventory Posting from that document, which updates stock.
 */
function SapTransfer({ round }: { round: Round }) {
  const qc = useQueryClient();
  const meta = useMeta();
  const me = useMe();
  const poster = !!me?.canPostSap;
  const [confirm, setConfirm] = useState(false);
  const [finalChecked, setFinalChecked] = useState(false);
  const [finalText, setFinalText] = useState('');
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['round', round.id] });
    void qc.invalidateQueries({ queryKey: ['rounds'] });
    void qc.invalidateQueries({ queryKey: ['posting-preview', round.id] });
  };
  const preview = useQuery({
    queryKey: ['sap-preview', round.id],
    queryFn: () => api.get<{ lines: number; uncountedWithStock: number; negative: number; diffs: number }>(`/api/rounds/${round.id}/sap-preview`),
    enabled: round.status === 'closed' && !round.sapSentAt,
  });
  const once = useOncePerPress();
  const send = useMutation({
    mutationFn: () => api.post<{ docEntry: number; docNum: number; lines: number }>(`/api/rounds/${round.id}/send-to-sap`),
    onSuccess: refresh,
  });
  const posting = useQuery({
    queryKey: ['posting-preview', round.id],
    queryFn: () => api.get<PostingPreview>(`/api/rounds/${round.id}/posting-preview`),
    enabled: poster && !!round.sapSentAt && !round.sapPostedAt && !round.consolidationId,
  });
  const post = useMutation({
    mutationFn: () =>
      api.post<{ docNum: number; lines: number; manual: number }>(`/api/rounds/${round.id}/post-to-sap`, {
        confirmed: finalChecked,
        confirmText: finalText,
      }),
    onSuccess: refresh,
  });
  const check = useMutation({
    mutationFn: () => api.post<{ posted: boolean; docNum: number | null }>(`/api/rounds/${round.id}/check-sap-posting`),
    onSuccess: (r) => {
      if (r.posted) refresh();
    },
  });
  const p = posting.data;
  // a send whose answer was lost may still be looked up in SAP without an approval
  const blocked = !!meta?.sapApproval && !round.sapApprovedAt && !round.sapSendAttemptedAt;

  return (
    <Section title="העברה ל-SAP">
      <Stack spacing={2} sx={{ p: 2 }}>
        <Typography variant="body2">
          שני שלבים, רק למשתמש המורשה. <b>שלב 1</b>: מסמך ספירת מלאי ב-SAP, פתוח כטיוטה. הוא לא משנה מלאי. <b>שלב 2</b>: אחרי אישור סופי, עדכון ספירה
          (רישום ספירת מלאי) שמעדכן את המלאי במחסנים שנספרו. פריטים שלא נספרו לא נשלחים ולא מתאפסים.
        </Typography>
        {meta?.sapMode === 'mock' && <Alert severity="warning">מצב הדגמה: שום דבר לא נכתב ל-SAP אמיתי.</Alert>}

        {/* ---------- step 1 ---------- */}
        <Typography variant="h4">שלב 1 · מסמך ספירה בטיוטה</Typography>
        {round.sapSentAt ? (
          <Stack spacing={1}>
            <Alert severity="success">
              מסמך ספירה {round.sapDocNum} נוצר ב-SAP (פתוח) · {round.sapSentBy ?? ''} · {dateTime(round.sapSentAt)}
            </Alert>
            {round.sapMovedLines.length > 0 && <MovedLines lines={round.sapMovedLines} />}
            {!round.sapPostedAt && !round.consolidationId && (
              <ReleaseFromSap url={`/api/rounds/${round.id}/release-from-sap`} docNum={round.sapDocNum} onDone={refresh} />
            )}
          </Stack>
        ) : round.consolidationId ? (
          <Alert
            severity="info"
            action={
              <Button color="inherit" size="small" component={RouterLink} to={`/consolidations/${round.consolidationId}`}>
                לריכוז
              </Button>
            }
          >
            הסבב שייך לריכוז ספירות #{round.consolidationId}. ההעברה ל-SAP נעשית ממסך הריכוז, כמסמך ספירה אחד לכל הסבבים.
          </Alert>
        ) : round.status !== 'closed' ? (
          <Alert severity="info">אפשר להעביר ל-SAP רק אחרי סגירת הסבב.</Alert>
        ) : (
          <>
            {preview.data && (
              <Typography>
                <b>{num(preview.data.lines)}</b> פריטים שנספרו יישלחו, מתוכם <b>{num(preview.data.diffs)}</b> עם הפרש.{' '}
                {preview.data.uncountedWithStock > 0 && <>{num(preview.data.uncountedWithStock)} פריטים עם יתרה שלא נספרו לא נשלחים.</>}
              </Typography>
            )}
            {preview.data && preview.data.negative > 0 && (
              <Alert severity="error">{num(preview.data.negative)} פריטים עם כמות שלילית. יש לאשר להם כמות לפני ההעברה.</Alert>
            )}
            {meta?.sapApproval && (
              <SendApproval
                url={`/api/rounds/${round.id}/send-approval`}
                approvedAt={round.sapApprovedAt}
                approvedBy={round.sapApprovedBy}
                ready={!!preview.data && preview.data.negative === 0 && preview.data.lines > 0}
                onDone={refresh}
              />
            )}
            {!poster ? (
              <Alert severity="info">את ההעברה ל-SAP עושה המשתמש המורשה. אפשר לבדוק את ההפרשים והדוחות.</Alert>
            ) : (
              <>
                <FormControlLabel
                  control={<Checkbox checked={confirm} disabled={blocked} onChange={(e) => setConfirm(e.target.checked)} />}
                  label="בדקתי את דוח ההפרשים ואני מאשרת ליצור מסמך ספירה פתוח ב-SAP"
                />
                {send.error && <Alert severity="error">{send.error instanceof ApiError ? send.error.message : 'ההעברה נכשלה'}</Alert>}
                <Box>
                  <Button
                    variant="contained"
                    onClick={() => once(send.mutate)}
                    disabled={!confirm || blocked || send.isPending || !preview.data || preview.data.negative > 0 || preview.data.lines === 0}
                  >
                    {send.isPending ? 'יוצר מסמך ב-SAP…' : 'העברה ל-SAP כטיוטה'}
                  </Button>
                </Box>
              </>
            )}
          </>
        )}

        {/* ---------- step 2 ---------- */}
        <Typography variant="h4" sx={{ pt: 1 }}>
          שלב 2 · אישור סופי ועדכון מלאי
        </Typography>
        {round.sapPostedAt ? (
          <Stack spacing={1}>
            <Alert severity="success">
              המלאי עודכן ב-SAP · מסמך עדכון ספירה {round.sapPostingNum} · {round.sapPostedBy ?? ''} · {dateTime(round.sapPostedAt)}
            </Alert>
            {round.sapManualLines.some((l) => !l.reason || l.reason === 'serial') && (
              <ManualLines lines={round.sapManualLines.filter((l) => !l.reason || l.reason === 'serial')} docNum={round.sapDocNum} />
            )}
            {round.sapManualLines.some((l) => l.reason === 'noprice') && (
              <ManualLines lines={round.sapManualLines.filter((l) => l.reason === 'noprice')} docNum={round.sapDocNum} noPrice />
            )}
            {round.sapManualLines.some((l) => l.reason === 'mismatch') && (
              <MismatchLines lines={round.sapManualLines.filter((l) => l.reason === 'mismatch')} docNum={round.sapDocNum} />
            )}
            {round.sapMovedLines.some((l) => l.stage === 'post') && <MovedLines lines={round.sapMovedLines.filter((l) => l.stage === 'post')} />}
          </Stack>
        ) : !round.sapSentAt ? (
          <Alert severity="info">אחרי שלב 1.</Alert>
        ) : round.consolidationId ? (
          <Alert severity="info">
            מסמך הספירה {round.sapDocNum} מרכז כמה סבבים (ריכוז #{round.consolidationId}). את עדכון המלאי עושים ב-SAP: Inventory Posting ← "העתק מ" ←
            מסמך ספירה {round.sapDocNum}.
          </Alert>
        ) : !poster ? (
          <Alert severity="info">ממתין לאישור סופי של המשתמש המורשה.</Alert>
        ) : posting.isLoading ? (
          <Typography variant="body2">קורא את מסמך הספירה מ-SAP…</Typography>
        ) : posting.error ? (
          <Alert severity="error">{posting.error instanceof ApiError ? posting.error.message : 'הקריאה נכשלה'}</Alert>
        ) : p ? (
          <Stack spacing={1.5}>
            {!p.open && <Alert severity="warning">מסמך הספירה {p.docNum} כבר סגור ב-SAP.</Alert>}
            <Typography>
              יעודכנו <b>{num(p.post.length)}</b> שורות לפי המלאי ב-SAP עכשיו: תוספת <b>{num(p.unitsUp)}</b> יחידות, הורדה <b>{num(p.unitsDown)}</b>{' '}
              יחידות.
            </Typography>
            {p.mismatch.length > 0 && <MismatchLines lines={p.mismatch} docNum={p.docNum} pending />}
            {p.manual.length > 0 && <ManualLines lines={p.manual} docNum={p.docNum} pending />}
            {p.noPrice.length > 0 && <ManualLines lines={p.noPrice} docNum={p.docNum} pending noPrice />}
            {p.moved.length > 0 && (
              <Alert severity="warning">
                {num(p.moved.length)} פריטים זזו ב-SAP אחרי שמסמך הספירה נוצר (מכירה, קליטה או העברה). הם לא יעודכנו אוטומטית, כדי לא לבטל את התנועה.
                יש לבדוק ולעדכן אותם ידנית במסמך הספירה {p.docNum}: {p.moved.map((l) => l.itemCode).join(', ')}
              </Alert>
            )}
            {!p.enabled ? (
              <Stack spacing={1.5}>
                <Alert severity="info">
                  <b>את עדכון המלאי עושים ב-SAP:</b>
                  <Box component="ol" sx={{ m: 0, mt: 0.5, pr: 2.5 }}>
                    <li>Inventory ← Inventory Transactions ← Inventory Counting Transactions ← Inventory Posting.</li>
                    <li>"העתק מ" ← מסמך ספירה {p.docNum}.</li>
                    <li>
                      לפני "הוסף": למחוק מהמסמך את השורות שברשימות{' '}
                      {p.mismatch.length + p.noPrice.length + p.moved.length > 0 ? 'שלמטה' : 'החריגות (אין כרגע)'}. בפריטים עם מס״ד – לבחור את
                      המס״דים.
                    </li>
                    <li>להוסיף, ולחזור לכאן ללחוץ "בדיקה ב-SAP".</li>
                  </Box>
                </Alert>
                <Box>
                  <Button variant="contained" disabled={check.isPending} onClick={() => check.mutate()}>
                    {check.isPending ? 'בודק ב-SAP…' : 'בדיקה ב-SAP: האם המלאי עודכן'}
                  </Button>
                </Box>
                {check.data && !check.data.posted && <Alert severity="warning">ב-SAP עדיין אין עדכון מלאי ממסמך הספירה {p.docNum}.</Alert>}
                {check.error && <Alert severity="error">{check.error instanceof ApiError ? check.error.message : 'הבדיקה נכשלה'}</Alert>}
              </Stack>
            ) : (
              <>
                <FormControlLabel
                  control={<Checkbox checked={finalChecked} onChange={(e) => setFinalChecked(e.target.checked)} />}
                  label="אני מאשרת סופית לעדכן את המלאי ב-SAP במחסנים שנספרו"
                />
                <TextField
                  size="small"
                  label='להקליד "עדכון מלאי" לאישור'
                  value={finalText}
                  onChange={(e) => setFinalText(e.target.value)}
                  sx={{ maxWidth: 280 }}
                />
                {post.error && <Alert severity="error">{post.error instanceof ApiError ? post.error.message : 'העדכון נכשל'}</Alert>}
                <Box>
                  <Button
                    variant="contained"
                    color="error"
                    onClick={() => once(post.mutate)}
                    disabled={!finalChecked || finalText.trim() !== 'עדכון מלאי' || post.isPending || !p.open || p.post.length === 0}
                  >
                    {post.isPending ? 'מעדכן מלאי ב-SAP…' : 'עדכון מלאי ב-SAP'}
                  </Button>
                </Box>
              </>
            )}
          </Stack>
        ) : null}
      </Stack>
    </Section>
  );
}

/** Izik 19.12: an item that moved in SAP after the count is never updated automatically - its count is out of date. */
function MovedLines({ lines }: { lines: Round['sapMovedLines'] }) {
  const atSend = lines.filter((l) => l.stage === 'send');
  return (
    <Stack spacing={1}>
      <Alert severity="warning">
        {num(lines.length)} פריטים שנספרו זזו ב-SAP אחרי הספירה (מכירה, קליטה או העברה), ולכן לא עודכנו אוטומטית.{' '}
        {atSend.length > 0 && <>{num(atSend.length)} מהם לא נכנסו למסמך הספירה בכלל. </>}
        יש לבדוק כל אחד ולעדכן ידנית ב-SAP אם צריך.
      </Alert>
      <Box sx={{ overflowX: 'auto', border: `1px solid ${tokens.line}`, borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>מחסן</TableCell>
              <TableCell>מק״ט</TableCell>
              <TableCell>תיאור</TableCell>
              <TableCell align="left">SAP בספירה</TableCell>
              <TableCell align="left">נספר</TableCell>
              <TableCell>מתי זז</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {lines.map((l) => (
              <TableRow key={`${l.warehouse}-${l.itemCode}`}>
                <TableCell>{l.warehouse}</TableCell>
                <TableCell>{l.itemCode}</TableCell>
                <TableCell>{l.itemName}</TableCell>
                <TableCell align="left">{num(l.sapQty)}</TableCell>
                <TableCell align="left" sx={{ fontWeight: 700 }}>
                  {num(l.countedQty)}
                </TableCell>
                <TableCell>{l.stage === 'send' ? 'לפני מסמך הספירה' : 'לפני עדכון המלאי'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Stack>
  );
}

function ManualLines({
  lines,
  docNum,
  pending,
  noPrice,
}: {
  lines: { itemCode: string; warehouse: string; countedQty: number; inWhsQty: number; variance: number; itemName?: string }[];
  docNum: number | null;
  pending?: boolean;
  noPrice?: boolean;
}) {
  return (
    <Stack spacing={1}>
      {noPrice ? (
        <Alert severity="warning">
          ל-{num(lines.length)} פריטים עם הפרש אין מחיר ב-SAP, ו-SAP לא מעדכן מלאי בלי מחיר. הם {pending ? 'לא יעודכנו' : 'לא עודכנו'} אוטומטית. יש
          לקבוע להם מחיר ולעדכן ידנית ב-SAP מתוך מסמך הספירה {docNum ?? ''}.
        </Alert>
      ) : (
        <Alert severity="warning">
          {num(lines.length)} פריטים עם מס״ד והפרש {pending ? 'לא יעודכנו אוטומטית' : 'לא עודכנו אוטומטית'}: ב-SAP צריך לבחור אילו מס״דים נכנסים או
          יוצאים. יש לעדכן אותם ידנית ב-SAP מתוך מסמך הספירה {docNum ?? ''}.
        </Alert>
      )}
      <Box sx={{ overflowX: 'auto', border: `1px solid ${tokens.line}`, borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>מחסן</TableCell>
              <TableCell>מק״ט</TableCell>
              <TableCell>תיאור</TableCell>
              <TableCell align="left">SAP</TableCell>
              <TableCell align="left">נספר</TableCell>
              <TableCell align="left">הפרש</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {lines.map((l) => (
              <TableRow key={`${l.warehouse}-${l.itemCode}`}>
                <TableCell>{l.warehouse}</TableCell>
                <TableCell>{l.itemCode}</TableCell>
                <TableCell>{l.itemName ?? ''}</TableCell>
                <TableCell align="left">{num(l.inWhsQty)}</TableCell>
                <TableCell align="left">{num(l.countedQty)}</TableCell>
                <TableCell align="left" sx={{ fontWeight: 700 }}>
                  {signed(l.variance)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Stack>
  );
}

/**
 * TEST_OIG 19.12: SAP fills the counting line's "in warehouse" qty itself. Where it differs from the frozen snapshot
 * the managers approved against, posting would move stock by a difference nobody saw - so these are left out.
 */
function MismatchLines({
  lines,
  docNum,
  pending,
}: {
  lines: { itemCode: string; warehouse: string; countedQty: number; inWhsQty: number; snapshotQty?: number; itemName?: string }[];
  docNum: number | null;
  pending?: boolean;
}) {
  return (
    <Stack spacing={1}>
      <Alert severity="error">
        ב-{num(lines.length)} פריטים הכמות ש-SAP רושם במסמך הספירה {docNum ?? ''} שונה מהכמות שצולמה בפתיחת הסבב, ולפיה אושרו ההפרשים. הם{' '}
        {pending ? 'לא יעודכנו' : 'לא עודכנו'} אוטומטית, כדי שהמלאי לא יזוז בהפרש שאף אחד לא בדק. יש לבדוק ב-SAP ולעדכן ידנית.
      </Alert>
      <Box sx={{ overflowX: 'auto', border: `1px solid ${tokens.line}`, borderRadius: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>מחסן</TableCell>
              <TableCell>מק״ט</TableCell>
              <TableCell>תיאור</TableCell>
              <TableCell align="left">בצילום</TableCell>
              <TableCell align="left">SAP במסמך</TableCell>
              <TableCell align="left">נספר</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {lines.map((l) => (
              <TableRow key={`${l.warehouse}-${l.itemCode}`}>
                <TableCell>{l.warehouse}</TableCell>
                <TableCell>{l.itemCode}</TableCell>
                <TableCell>{l.itemName ?? ''}</TableCell>
                <TableCell align="left">{num(l.snapshotQty ?? 0)}</TableCell>
                <TableCell align="left" sx={{ fontWeight: 700 }}>
                  {num(l.inWhsQty)}
                </TableCell>
                <TableCell align="left">{num(l.countedQty)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Stack>
  );
}

function Reports({ roundId }: { roundId: number }) {
  const meta = useMeta();
  return (
    <Section title="דוחות">
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {Object.entries(meta?.reports ?? {}).map(([key, label]) => (
          <Stack
            component="li"
            key={key}
            direction="row"
            alignItems="center"
            spacing={1}
            sx={{ px: 2, py: 1, borderBottom: `1px solid ${tokens.line}`, '&:last-child': { borderBottom: 0 } }}
          >
            <Typography sx={{ flex: 1, fontWeight: 500 }}>{label}</Typography>
            <Button
              size="small"
              component="a"
              href={`/api/rounds/${roundId}/reports/${key}`}
              download
              startIcon={<FileDownloadOutlined />}
              aria-label={`${label} – Excel`}
            >
              Excel
            </Button>
            <Button
              size="small"
              component="a"
              href={`/rounds/${roundId}/print/${key}`}
              target="_blank"
              rel="noopener"
              startIcon={<PictureAsPdfOutlined />}
              aria-label={`${label} – PDF`}
            >
              PDF
            </Button>
          </Stack>
        ))}
      </Box>
    </Section>
  );
}
