import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useBackHandler } from '../components/BackButton';
import {
  Alert,
  Box,
  Button,
  ButtonBase,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  MenuItem,
  Paper,
  Skeleton,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import QrCodeScannerRounded from '@mui/icons-material/QrCodeScannerRounded';
import HistoryRounded from '@mui/icons-material/HistoryRounded';
import DoneAllRounded from '@mui/icons-material/DoneAllRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import AddRounded from '@mui/icons-material/AddRounded';
import RemoveRounded from '@mui/icons-material/RemoveRounded';
import CheckRounded from '@mui/icons-material/CheckRounded';
import ReplayRounded from '@mui/icons-material/ReplayRounded';
import ReportProblemOutlined from '@mui/icons-material/ReportProblemOutlined';
import Inventory2Outlined from '@mui/icons-material/Inventory2Outlined';
import PhotoCameraOutlined from '@mui/icons-material/PhotoCameraOutlined';
import StickyNote2Outlined from '@mui/icons-material/StickyNote2Outlined';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import {
  api,
  ApiError,
  type BlindItem,
  type CountResult,
  type ItemNote,
  type MyAction,
  type MyAssignment,
  type ReferenceItem,
  type Round,
  type RoundStatus,
  type User,
} from '../api/client';
import { ComparisonChip, EmptyState } from '../components/ui';
import { num, signed, time, TYPE_HE } from '../format';
import { useDebounced, useOnline, useWarehouseName } from '../hooks';
import { dismissOutbox, enqueueCount, useOutbox } from '../outbox';
import { tokens } from '../theme/theme';
import { uuid } from '../uuid';
import { compressPhoto } from '../photo';
import { canScanLive, decodeBarcodeFromPhoto, LiveScanner } from '../components/BarcodeScanner';
import PhotoCameraRounded from '@mui/icons-material/PhotoCameraRounded';
import { PrintLabelButton, useLabelPrint } from '../components/LabelPrint';
import PrintRounded from '@mui/icons-material/PrintRounded';

interface Ctx {
  roundId: number;
  roundName: string;
  status: RoundStatus;
  warehouse: string;
  zoneName: string | null;
}

/** Counter screen. Counters get their assignment; managers open it per round (/count/:roundId?wh=). */
/** A quantity with more digits than this is a barcode scanned into the wrong field (item 9). */
const QTY_MAX_DIGITS = 5;
/** Above this, saving takes a second tap (item 9). */
const LARGE_QTY = 500;

export function CounterPage({ user }: { user: User }) {
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  const managerRoundId = params.roundId ? Number(params.roundId) : null;

  const assignment = useQuery({
    queryKey: ['my-assignment'],
    queryFn: () => api.get<MyAssignment>('/api/my/assignment'),
    refetchInterval: 20_000,
  });
  const managerRound = useQuery({
    queryKey: ['round', managerRoundId],
    queryFn: () => api.get<{ round: Round }>(`/api/rounds/${managerRoundId}`),
    enabled: managerRoundId !== null,
    refetchInterval: 20_000,
  });

  let ctx: Ctx | null = null;
  if (managerRoundId !== null && managerRound.data) {
    const r = managerRound.data.round;
    const wh = search.get('wh') && r.warehouses.includes(search.get('wh')!) ? search.get('wh')! : r.warehouses[0]!;
    const a = assignment.data?.assignment;
    ctx = {
      roundId: r.id,
      roundName: r.name,
      status: r.status,
      warehouse: wh,
      zoneName: a && a.roundId === r.id && a.warehouse === wh ? a.zoneName : null,
    };
  } else if (managerRoundId === null && assignment.data?.assignment) {
    const a = assignment.data.assignment;
    ctx = { roundId: a.roundId, roundName: a.roundName, status: a.status, warehouse: a.warehouse, zoneName: a.zoneName };
  }

  if (assignment.isLoading || managerRound.isLoading) {
    return <Skeleton variant="rounded" height={220} />;
  }
  if (!ctx) {
    return (
      <EmptyState title="לא שובצת לספירה" icon={<Inventory2Outlined />}>
        מנהל הספירה צריך לשבץ אותך לאזור בסבב פעיל. אחרי השיבוץ המסך הזה יתעדכן לבד תוך כמה שניות.
      </EmptyState>
    );
  }

  const warehouses = managerRound.data?.round.warehouses;
  const mine = managerRoundId === null ? assignment.data?.assignment : null;
  return (
    // 27.12 (tablet): the fixed phone bar covered the "finished" panel, which comes after the workspace.
    // The room for the bar is kept at the very end of the page.
    <Stack spacing={2} sx={{ pb: { xs: 'calc(80px + env(safe-area-inset-bottom))', md: 0 } }}>
      {mine?.finishedAt && <FinishPanel roundId={mine.roundId} finishedAt={mine.finishedAt} />}
      <CountWorkspace
        key={`${ctx.roundId}-${ctx.warehouse}`}
        ctx={ctx}
        user={user}
        stats={managerRoundId === null ? assignment.data?.stats : undefined}
        warehouseOptions={warehouses}
        onWarehouse={(wh) => setSearch({ wh })}
      />
      {mine && !mine.finishedAt && mine.status !== 'paused' && <FinishPanel roundId={mine.roundId} finishedAt={null} />}
    </Stack>
  );
}

/** "Finished counting" (Izik 17/12): tells the manager the counter is done. Continuing later is always allowed. */
function FinishPanel({ roundId, finishedAt }: { roundId: number; finishedAt: string | null }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const set = useMutation({
    mutationFn: (finished: boolean) => api.post(`/api/rounds/${roundId}/finished`, { finished }),
    onSuccess: () => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ['my-assignment'] });
    },
  });
  const error = set.error && <Alert severity="error">{set.error instanceof ApiError ? set.error.message : 'הפעולה נכשלה'}</Alert>;

  if (finishedAt) {
    return (
      <Alert
        severity="success"
        icon={<CheckRounded />}
        action={
          <Button color="inherit" size="small" onClick={() => set.mutate(false)} disabled={set.isPending}>
            המשך ספירה
          </Button>
        }
      >
        <b>סימנת שסיימת לספור</b> ({time(finishedAt)}). המנהל יבדוק את ההפרשים. אם יבקש ספירה חוזרת, הפריטים יופיעו כאן.
        {error}
      </Alert>
    );
  }
  return (
    <Paper id="finish-panel" variant="outlined" sx={{ p: 2, borderRadius: 3, scrollMarginTop: 72 }}>
      {!confirm ? (
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }}>
          <Typography variant="body2" sx={{ flex: 1 }}>
            סיימת לספור, או צריך לעצור עכשיו? אפשר להמשיך אחר כך מאותה נקודה.
          </Typography>
          <Button variant="outlined" startIcon={<CheckRounded />} onClick={() => setConfirm(true)}>
            סיימתי לספור
          </Button>
        </Stack>
      ) : (
        <Stack spacing={1.5}>
          <Typography sx={{ fontWeight: 600 }}>לסמן שסיימת לספור?</Typography>
          <Typography variant="body2">
            הספירות שלך נשמרות. המנהל יראה שסיימת ויוכל לבקש ספירה חוזרת. אפשר להמשיך לספור בכל עת.
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button variant="contained" onClick={() => set.mutate(true)} disabled={set.isPending}>
              {set.isPending ? 'שומר…' : 'כן, סיימתי'}
            </Button>
            <Button onClick={() => setConfirm(false)}>ביטול</Button>
          </Stack>
          {error}
        </Stack>
      )}
    </Paper>
  );
}

type Panel = { kind: 'idle' } | { kind: 'item'; item: BlindItem } | { kind: 'exception'; code: string; item?: BlindItem };

function CountWorkspace({
  ctx,
  user,
  stats,
  warehouseOptions,
  onWarehouse,
}: {
  ctx: Ctx;
  user: User;
  stats?: MyAssignment['stats'];
  warehouseOptions?: string[];
  onWarehouse: (wh: string) => void;
}) {
  const whName = useWarehouseName();
  const online = useOnline();
  const qc = useQueryClient();
  const scanRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<Panel>({ kind: 'idle' });
  const [notFound, setNotFound] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [last, setLast] = useState<CountResult | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [decoding, setDecoding] = useState(false);
  const photoScanRef = useRef<HTMLInputElement>(null);
  const live = canScanLive();
  const dq = useDebounced(query.trim(), 250);
  const base = `/api/rounds/${ctx.roundId}`;
  const whParam = user.role === 'manager' ? `&warehouse=${encodeURIComponent(ctx.warehouse)}` : '';

  const list = useQuery({
    queryKey: ['search', ctx.roundId, ctx.warehouse, dq],
    queryFn: () => api.get<{ items: BlindItem[] }>(`${base}/search?q=${encodeURIComponent(dq)}${whParam}`).then((r) => r.items),
    enabled: panel.kind === 'idle' && (dq.length === 0 || dq.length >= 2),
    placeholderData: (prev) => prev,
  });

  const focusScan = () => window.setTimeout(() => scanRef.current?.focus(), 30);
  // The top bar's back arrow first closes an open item card or clears the search, and brings the page back to the
  // scan box after "my actions" / "finished" scrolled it down (27.12).
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 300);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  useBackHandler(panel.kind !== 'idle' || query !== '' || notFound !== null || scrolled, () => {
    setPanel({ kind: 'idle' });
    setQuery('');
    setNotFound(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  useEffect(() => {
    focusScan();
  }, []);

  const refreshAfterOutbox = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['my-actions', ctx.roundId] });
    void qc.invalidateQueries({ queryKey: ['my-assignment'] });
    void qc.invalidateQueries({ queryKey: ['search', ctx.roundId] });
  }, [qc, ctx.roundId]);
  const outbox = useOutbox(user.id, ctx.roundId, online, refreshAfterOutbox);
  const afterQueued = () => {
    setPanel({ kind: 'idle' });
    setQuery('');
    focusScan();
  };

  const select = (item: BlindItem) => {
    setPanel({ kind: 'item', item });
    setNotFound(null);
    setQuery('');
  };

  const afterSave = (result: CountResult) => {
    setLast(result);
    setPanel({ kind: 'idle' });
    setQuery('');
    void qc.invalidateQueries({ queryKey: ['my-actions', ctx.roundId] });
    void qc.invalidateQueries({ queryKey: ['my-assignment'] });
    void qc.invalidateQueries({ queryKey: ['search', ctx.roundId] });
    focusScan();
  };

  // One tap from the search results: a serial found on the shelf counts as one unit (Moti 07/12).
  const quickFound = useMutation({
    mutationFn: (v: { itemCode: string; serial: string; id: string }) =>
      api.post<{ result: CountResult }>(`${base}/counts`, {
        id: v.id,
        itemCode: v.itemCode,
        qty: 1,
        serial: v.serial,
        ...(user.role === 'manager' ? { warehouse: ctx.warehouse } : {}),
      }),
    onSuccess: (r) => afterSave(r.result),
    onError: () => void qc.invalidateQueries({ queryKey: ['search', ctx.roundId] }),
  });

  const onScan = (e: FormEvent) => {
    e.preventDefault();
    void lookupCode(query.trim());
  };

  const lookupCode = async (code: string) => {
    if (!code) return;
    setScanError(null);
    try {
      const r = await api.get<{ item: BlindItem | null }>(`${base}/lookup?code=${encodeURIComponent(code)}${whParam}`);
      if (r.item) return select(r.item);
      const s = await api.get<{ items: BlindItem[] }>(`${base}/search?q=${encodeURIComponent(code)}${whParam}`);
      if (s.items.length === 1) return select(s.items[0]!);
      setPanel({ kind: 'idle' });
      setNotFound(s.items.length === 0 ? code : null);
    } catch (err) {
      setNotFound(null);
      setScanError(err instanceof ApiError ? err.message : 'החיפוש נכשל');
    }
  };

  const onCameraCode = (code: string) => {
    setScannerOpen(false);
    setLast(null);
    setQuery(code);
    void lookupCode(code);
  };

  const onPhotoScan = async (file: File | undefined) => {
    if (photoScanRef.current) photoScanRef.current.value = '';
    if (!file) return;
    setDecoding(true);
    setScanError(null);
    try {
      onCameraCode(await decodeBarcodeFromPhoto(file));
    } catch (e) {
      setScanError(e instanceof Error ? e.message : 'לא זוהה ברקוד');
    } finally {
      setDecoding(false);
    }
  };

  const openCamera = () => (live ? setScannerOpen(true) : photoScanRef.current?.click());

  const blocked =
    ctx.status === 'paused'
      ? 'הסבב מושהה. אי אפשר לספור עד שהמנהל יחדש אותו.'
      : ctx.status === 'closed'
        ? 'הסבב נסגר. תודה!'
        : null;

  return (
    <Box
      sx={{
        display: 'grid',
        gap: { xs: 2, md: 3 },
        gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) 340px' },
        alignItems: 'start',
      }}
    >
      <Stack spacing={2} sx={{ minWidth: 0 }}>
        {/* context strip */}
        <Stack direction="row" flexWrap="wrap" alignItems="center" columnGap={2} rowGap={1}>
          <Typography variant="h2" component="h1" sx={{ marginInlineEnd: 'auto' }}>
            {whName(ctx.warehouse)} <Box component="span" sx={{ color: 'text.secondary', fontWeight: 500 }}>· {ctx.warehouse}</Box>
          </Typography>
          {warehouseOptions && warehouseOptions.length > 1 && (
            <TextField select size="small" label="מחסן" value={ctx.warehouse} onChange={(e) => onWarehouse(e.target.value)} sx={{ minWidth: 160 }}>
              {warehouseOptions.map((w) => (
                <MenuItem key={w} value={w}>
                  {w} · {whName(w)}
                </MenuItem>
              ))}
            </TextField>
          )}
          <Typography variant="body2">
            {ctx.roundName}
            {ctx.zoneName ? ` · אזור: ${ctx.zoneName}` : user.role === 'manager' ? ' · ללא אזור (מנהל)' : ''}
          </Typography>
          {stats && (
            <Typography variant="body2" sx={{ fontWeight: 600, color: 'text.primary' }}>
              ספרת {num(stats.items)} פריטים · {num(stats.actions)} פעולות
            </Typography>
          )}
        </Stack>

        {ctx.status === 'review' && (
          <Alert severity="info">הסבב בבקרה. אפשר לספור רק פריטים שהמנהל סימן לספירה חוזרת.</Alert>
        )}
        {blocked && <Alert severity="warning">{blocked}</Alert>}
        {outbox.pending.length > 0 && (
          <Alert
            severity="info"
            action={
              online ? (
                <Button color="inherit" size="small" onClick={() => void outbox.flush()}>
                  שלח עכשיו
                </Button>
              ) : undefined
            }
          >
            ממתין לשליחה ({num(outbox.pending.length)}): הספירות שמורות בטלפון ויישלחו לבד כשהחיבור יחזור. לא לסגור את הדפדפן
            ולא להתנתק עד שזה נעלם.
          </Alert>
        )}
        {outbox.failed.map((f) => (
          <Alert key={f.id} severity="error" onClose={() => dismissOutbox(f.id)}>
            לא נקלט: {f.label} – {f.error}
          </Alert>
        ))}

        {/* scan bar: always on top so a scanner can fire at any moment */}
        <Paper variant="outlined" component="form" onSubmit={onScan} sx={{ p: 1.5, borderRadius: 3 }}>
          <TextField
            inputRef={scanRef}
            fullWidth
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setNotFound(null);
              // A new search starts: the "last saved" card makes way for the results (Izik 21/12).
              if (e.target.value) setLast(null);
              if (e.target.value && panel.kind !== 'item') setPanel({ kind: 'idle' });
            }}
            placeholder="ברקוד, מק״ט, מס״ד או תיאור"
            autoComplete="off"
            inputProps={{ 'aria-label': 'סריקה או חיפוש פריט', enterKeyHint: 'search', style: { fontSize: '1.15rem' } }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <QrCodeScannerRounded sx={{ color: tokens.accent }} />
                </InputAdornment>
              ),
              endAdornment: (
                <InputAdornment position="end">
                  {query && (
                    <IconButton aria-label="ניקוי" onClick={() => (setQuery(''), focusScan())}>
                      <CloseRounded />
                    </IconButton>
                  )}
                  <Button
                    variant="contained"
                    onClick={openCamera}
                    disabled={decoding}
                    startIcon={decoding ? <CircularProgress size={18} color="inherit" /> : <PhotoCameraRounded />}
                    sx={{ minHeight: 44, whiteSpace: 'nowrap', marginInlineStart: 0.5 }}
                    aria-label="סריקת ברקוד במצלמה"
                  >
                    {decoding ? 'מזהה…' : 'מצלמה'}
                  </Button>
                </InputAdornment>
              ),
              sx: { minHeight: 60 },
            }}
          />
        </Paper>
        <input ref={photoScanRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => void onPhotoScan(e.target.files?.[0])} />
        <LiveScanner open={scannerOpen} onClose={() => (setScannerOpen(false), focusScan())} onResult={onCameraCode} />

        {scanError && <Alert severity="error">{scanError}</Alert>}
        {last && panel.kind !== 'item' && !query && (
          <LastSaved
            result={last}
            canCancel={ctx.status === 'open' || user.role === 'manager'}
            onMore={() =>
              select({
                warehouse: last.warehouse,
                itemCode: last.itemCode,
                itemName: last.itemName,
                barcodes: [],
                counted: true,
                recountRequested: last.type === 'recount',
                serialManaged: !!last.serial,
              })
            }
            onCancelled={() => {
              setLast(null);
              void qc.invalidateQueries({ queryKey: ['my-actions', ctx.roundId] });
              void qc.invalidateQueries({ queryKey: ['my-assignment'] });
              void qc.invalidateQueries({ queryKey: ['search', ctx.roundId] });
              focusScan();
            }}
          />
        )}
        {notFound && (
          <Alert
            severity="warning"
            icon={<ReportProblemOutlined />}
            action={
              <Button color="inherit" onClick={() => setPanel({ kind: 'exception', code: notFound })} disabled={ctx.status !== 'open'}>
                הוספת פריט חריג
              </Button>
            }
          >
            לא נמצא פריט עם "{notFound}" במחסן {ctx.warehouse}.
          </Alert>
        )}

        {panel.kind === 'item' && (
          <ItemEntry
            key={panel.item.itemCode}
            ctx={ctx}
            item={panel.item}
            online={online}
            disabled={!!blocked || (ctx.status === 'review' && !panel.item.recountRequested)}
            warehouseParam={user.role === 'manager' ? ctx.warehouse : undefined}
            onCancel={() => (setPanel({ kind: 'idle' }), focusScan())}
            onException={ctx.status === 'open' ? (serial) => setPanel({ kind: 'exception', code: serial, item: panel.item }) : undefined}
            // Straight back to scanning the next item; the result stays visible in a compact strip.
            onSaved={afterSave}
            onQueue={(body, label) => {
              enqueueCount({ id: String(body.id), userId: user.id, roundId: ctx.roundId, body, label });
              afterQueued();
            }}
          />
        )}

        {panel.kind === 'exception' && (
          <ExceptionForm
            ctx={ctx}
            key={panel.code}
            initialCode={panel.code}
            item={panel.item}
            online={online}
            warehouseParam={user.role === 'manager' ? ctx.warehouse : undefined}
            onDone={() => (setPanel({ kind: 'idle' }), setNotFound(null), focusScan())}
          />
        )}

        {panel.kind === 'idle' && quickFound.error && (
          <Alert severity="error" onClose={() => quickFound.reset()}>
            {quickFound.error instanceof ApiError ? quickFound.error.message : 'השמירה נכשלה'}
          </Alert>
        )}
        {panel.kind === 'idle' && !notFound && (
          <ItemList
            title={dq ? `תוצאות עבור "${dq}"` : ctx.status === 'review' && user.role !== 'manager' ? 'ספירות חוזרות שלך' : 'פריטים במחסן'}
            hint={
              dq
                ? undefined
                : ctx.status === 'review' && user.role !== 'manager'
                  ? 'רק הפריטים שהמנהל ביקש לספור שוב. פריטים שטרם ספרת מופיעים ראשונים.'
                  : 'פריטים עם יתרה ב-SAP. פריטים שטרם נספרו מופיעים ראשונים. פריטים ביתרה אפס – דרך סריקה או חיפוש.'
            }
            emptyTitle={!dq && ctx.status === 'review' && user.role !== 'manager' ? 'אין לך ספירות חוזרות כרגע' : undefined}
            loading={list.isLoading}
            items={list.data ?? []}
            onPick={select}
            onException={dq ? () => setPanel({ kind: 'exception', code: dq }) : undefined}
            canException={ctx.status === 'open'}
            canFound={(i) => online && !blocked && (ctx.status !== 'review' || i.recountRequested)}
            pendingSerial={quickFound.isPending ? quickFound.variables?.serial : undefined}
            onFound={(i, serial) => quickFound.mutate({ itemCode: i.itemCode, serial, id: uuid() })}
          />
        )}
      </Stack>

      <RecentActions ctx={ctx} user={user} />
      <PhoneBar onCamera={blocked ? undefined : openCamera} showFinish={user.role !== 'manager'} />
    </Box>
  );
}

/**
 * 17.12 (Moti, item 8): on a phone the three things a counter needs are always under the thumb - the camera, his
 * last actions (to cancel a mistake) and "finished". Desktop keeps the page as it is.
 */
function PhoneBar({ onCamera, showFinish }: { onCamera?: () => void; showFinish: boolean }) {
  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const btn = { flex: 1, flexDirection: 'column', gap: 0.25, py: 1, minHeight: 56, borderRadius: 0, fontSize: '0.8rem' } as const;
  return (
    <>
      <Paper
        elevation={8}
        component="nav"
        aria-label="פעולות מהירות"
        sx={{
          display: { xs: 'flex', md: 'none' },
          position: 'fixed',
          insetInline: 0,
          bottom: 0,
          zIndex: (t) => t.zIndex.appBar,
          borderRadius: 0,
          pb: 'env(safe-area-inset-bottom)',
        }}
      >
        <Button sx={btn} disabled={!onCamera} onClick={onCamera}>
          <QrCodeScannerRounded />
          מצלמה
        </Button>
        <Button sx={btn} onClick={() => go('my-actions')}>
          <HistoryRounded />
          הפעולות שלי
        </Button>
        {showFinish && (
          <Button sx={btn} onClick={() => go('finish-panel')}>
            <DoneAllRounded />
            סיימתי
          </Button>
        )}
      </Paper>
    </>
  );
}

function ItemEntry({
  ctx,
  item,
  online,
  disabled,
  warehouseParam,
  onCancel,
  onException,
  onSaved,
  onQueue,
}: {
  ctx: Ctx;
  item: BlindItem;
  online: boolean;
  disabled: boolean;
  warehouseParam?: string;
  onCancel: () => void;
  /** Shay 31.12: a label SAP does not know, typed inside its item - straight to the exception form, already filled. */
  onException?: (serial: string) => void;
  onSaved: (r: CountResult) => void;
  /** No connection: the count waits on the phone (outbox) and is sent later with the same action id. */
  onQueue: (body: Record<string, unknown>, label: string) => void;
}) {
  const [qty, setQtyRaw] = useState('');
  // Item 9 (Izik 18.12): a barcode scanned into the quantity field used to be cut to 7 digits and saved as a huge
  // quantity. Now anything longer than QTY_MAX_DIGITS is treated as a barcode: the field is cleared and the counter told.
  const [scanWarn, setScanWarn] = useState(false);
  // ...and a quantity above LARGE_QTY needs a second, explicit tap (no SAP figure to compare with: the count is blind).
  const [confirmedLarge, setConfirmedLarge] = useState<number | null>(null);
  const setQty = (v: string) => {
    setScanWarn(false);
    setConfirmedLarge(null);
    setQtyRaw(v);
  };
  const serialMode = item.serialManaged;
  const [serial, setSerial] = useState(item.matchedSerial ?? '');
  const serialRef = useRef<HTMLInputElement>(null);
  // 22.12 (Yakir): print the label right from the serial being counted, not only from the search list
  const labelPrint = useLabelPrint(true);
  const submitRef = useRef<HTMLButtonElement>(null);
  // One id per intended action: retries after a network error reuse it, so the server never double-counts.
  const actionId = useRef(uuid());
  const qtyRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!serialMode) qtyRef.current?.focus();
    else if (item.matchedSerial && !item.serialCounted) submitRef.current?.focus();
    else serialRef.current?.focus();
  }, [serialMode, item.matchedSerial, item.serialCounted]);

  const body = () => ({
    id: actionId.current,
    itemCode: item.itemCode,
    qty: serialMode ? 1 : Number(qty),
    ...(serialMode ? { serial: serial.trim() } : {}),
    ...(warehouseParam ? { warehouse: warehouseParam } : {}),
  });
  const label = () => `${item.itemName} (${item.itemCode}) · ${serialMode ? `מס״ד ${serial.trim()}` : `${num(Number(qty))} יח׳`}`;
  const save = useMutation({
    mutationFn: () => api.post<{ result: CountResult }>(`/api/rounds/${ctx.roundId}/counts`, body()),
    onSuccess: (r) => onSaved(r.result),
    // Lost the connection on the way: keep it on the phone with the same id (sent once, even if this one got through).
    onError: (e) => {
      if (e instanceof ApiError && e.isNetwork) onQueue(body(), label());
    },
  });

  // 17.12 (Moti, item 7): continuous serial scanning - the camera stays open, every serial is its own saved unit.
  const [burstOpen, setBurstOpen] = useState(false);
  const [burst, setBurst] = useState<{ saved: number; last: { ok: boolean; text: string } | null; result: CountResult | null }>({
    saved: 0,
    last: null,
    result: null,
  });
  const onBurstCode = (code: string) => {
    const sn = code.toUpperCase().slice(0, 64);
    api
      .post<{ result: CountResult }>(`/api/rounds/${ctx.roundId}/counts`, {
        id: uuid(),
        itemCode: item.itemCode,
        qty: 1,
        serial: sn,
        ...(warehouseParam ? { warehouse: warehouseParam } : {}),
      })
      .then((r) =>
        setBurst((b) => ({ saved: b.saved + 1, last: { ok: true, text: `נשמר: ${sn}` }, result: r.result })),
      )
      .catch((e) => {
        navigator.vibrate?.([80, 60, 80]);
        setBurst((b) => ({ ...b, last: { ok: false, text: `${sn}: ${e instanceof ApiError ? e.message : 'לא נשמר'}` } }));
      });
  };
  const closeBurst = () => {
    setBurstOpen(false);
    if (burst.result) onSaved(burst.result);
  };

  const n = qty === '' ? NaN : Number(qty);
  const valid = serialMode ? serial.trim().length > 0 : Number.isInteger(n) && n >= 0 && n <= 1_000_000;
  const needsLargeConfirm = !serialMode && valid && n > LARGE_QTY && confirmedLarge !== n;
  const step = (d: number) => setQty(String(Math.max(0, (Number.isFinite(n) ? n : 0) + d)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || disabled || save.isPending) return;
    if (needsLargeConfirm) {
      setConfirmedLarge(n);
      return;
    }
    if (!online) onQueue(body(), label());
    else save.mutate();
  };

  return (
    <Paper variant="outlined" component="form" onSubmit={submit} sx={{ p: { xs: 2, sm: 3 }, borderRadius: 3 }}>
      <Stack spacing={2.5}>
        <Stack direction="row" alignItems="flex-start" spacing={2}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="h2" sx={{ wordBreak: 'break-word' }}>
              {item.itemName}
            </Typography>
            <Typography sx={{ mt: 0.5, color: 'text.secondary' }}>
              מק״ט <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }} dir="ltr">{item.itemCode}</Box>
              {item.barcodes[0] && (
                <>
                  {' · '}ברקוד <span dir="ltr">{item.barcodes[0]}</span>
                </>
              )}
              {' · '}מחסן {item.warehouse}
            </Typography>
          </Box>
          <IconButton aria-label="ביטול בחירה" onClick={onCancel}>
            <CloseRounded />
          </IconButton>
        </Stack>

        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {item.recountRequested && <Chip label="ספירה חוזרת" sx={{ bgcolor: tokens.warningTint, color: tokens.warning }} />}
          {item.recountRequested && item.recountNote && (
            <Alert severity="warning" sx={{ width: '100%', py: 0 }}>
              הערת המנהל: <bdi>{item.recountNote}</bdi>
            </Alert>
          )}
          {serialMode && <Chip label="פריט עם מס״ד – כל מס״ד הוא יחידה אחת" sx={{ bgcolor: tokens.accentTint, color: tokens.accent }} />}
          {item.counted && !item.recountRequested && !serialMode && (
            <Chip label="כבר נספר בסבב – כמות נוספת תתווסף לסה״כ" sx={{ bgcolor: tokens.accentTint, color: tokens.accent }} />
          )}
        </Stack>

        {serialMode ? (
          <Stack spacing={1.5}>
            <TextField
              inputRef={serialRef}
              label="מס״ד יצרן (T / M / ספרות)"
              value={serial}
              onChange={(e) => {
                setSerial(e.target.value.toUpperCase().slice(0, 64));
                if (save.error) save.reset();
                actionId.current = uuid();
              }}
              disabled={disabled}
              fullWidth
              autoComplete="off"
              inputProps={{ dir: 'ltr', enterKeyHint: 'done', style: { fontSize: '2rem', fontWeight: 700, textAlign: 'center', paddingBlock: 10 } }}
            />
            {(() => {
              const sn = labelPrint.printable(serial);
              return sn ? (
                <Button
                  variant="outlined"
                  startIcon={labelPrint.pendingSn === sn ? <CircularProgress size={18} color="inherit" /> : <PrintRounded />}
                  onClick={() => labelPrint.print(sn)}
                  disabled={!!labelPrint.pendingSn || !online}
                >
                  הדפסת מדבקה {sn}
                </Button>
              ) : null;
            })()}
            {labelPrint.message}
            {item.serialCounted && serial === (item.matchedSerial ?? '') && (
              <Alert severity="warning">המס״ד {item.matchedSerial} כבר נספר בסבב הזה.</Alert>
            )}
            {canScanLive() && (
              <Button
                variant="outlined"
                startIcon={<QrCodeScannerRounded />}
                onClick={() => setBurstOpen(true)}
                disabled={disabled || !online}
              >
                סריקה רצופה במצלמה
              </Button>
            )}
            <LiveScanner
              open={burstOpen}
              continuous
              onClose={closeBurst}
              onResult={onBurstCode}
              status={
                <Stack spacing={1}>
                  <Alert severity={burst.last?.ok === false ? 'error' : 'success'} icon={false}>
                    {burst.last ? burst.last.text : 'סרקו מס״ד אחרי מס״ד. כל יחידה נשמרת לבד.'}
                  </Alert>
                  <Button variant="contained" onClick={closeBurst}>
                    סיום · נשמרו {num(burst.saved)} יחידות
                  </Button>
                </Stack>
              }
            />
          </Stack>
        ) : (
        <Stack direction="row" spacing={1.5} alignItems="stretch">
          <Button variant="outlined" aria-label="הפחתה" onClick={() => step(-1)} sx={{ minWidth: 64 }} disabled={disabled}>
            <RemoveRounded />
          </Button>
          <TextField
            inputRef={qtyRef}
            label="כמות שספרתי (יחידות)"
            value={qty}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, '');
              if (digits.length > QTY_MAX_DIGITS) {
                setQty('');
                setScanWarn(true);
                return;
              }
              setQty(digits);
            }}
            disabled={disabled}
            fullWidth
            inputProps={{ inputMode: 'numeric', enterKeyHint: 'done', style: { fontSize: '2rem', fontWeight: 700, textAlign: 'center', paddingBlock: 10 } }}
          />
          <Button variant="outlined" aria-label="הוספה" onClick={() => step(1)} sx={{ minWidth: 64 }} disabled={disabled}>
            <AddRounded />
          </Button>
        </Stack>
        )}

        {scanWarn && !serialMode && (
          <Alert severity="warning" onClose={() => setScanWarn(false)}>
            נראה שנסרק ברקוד לתוך שדה הכמות. הכמות נמחקה – הקלידו את מספר היחידות.
          </Alert>
        )}
        {!serialMode && valid && n > LARGE_QTY && confirmedLarge === n && (
          <Alert severity="warning">
            כמות חריגה: <b>{num(n)}</b> יחידות. לחיצה נוספת תשמור. אם זו טעות – תקנו את הכמות.
          </Alert>
        )}

        {save.error && (
          <Alert severity="error" action={save.error instanceof ApiError && save.error.isNetwork ? <Button color="inherit" onClick={() => save.mutate()}>נסו שוב</Button> : undefined}>
            {save.error instanceof ApiError ? save.error.message : 'השמירה נכשלה'}
          </Alert>
        )}
        {serialMode && onException && save.error instanceof ApiError && save.error.code === 'NOT_FOUND' && serial.trim() && (
          <Button variant="outlined" color="warning" size="large" startIcon={<ReportProblemOutlined />} onClick={() => onException(serial.trim())}>
            דיווח על {serial.trim()} כפריט חריג
          </Button>
        )}

        <Button
          ref={submitRef}
          type="submit"
          variant="contained"
          size="large"
          color={!serialMode && valid && n > LARGE_QTY ? 'warning' : 'primary'}
          disabled={!valid || disabled || save.isPending}
          startIcon={save.isPending ? <CircularProgress size={20} color="inherit" /> : <CheckRounded />}
          sx={{ minHeight: 64, fontSize: '1.2rem' }}
        >
          {save.isPending
            ? 'שומר…'
            : !online
              ? 'אין חיבור – שמירה בטלפון, תישלח אחר כך'
              : serialMode
                ? 'נמצא – ספירת יחידה אחת'
                : needsLargeConfirm
                  ? `כמות חריגה (${num(n)}) – לבדיקה`
                  : confirmedLarge === n && n > LARGE_QTY
                    ? `כן, לשמור ${num(n)} יחידות`
                    : 'הוסף לספירה'}
        </Button>
        <Typography variant="body2" sx={{ textAlign: 'center' }}>
          Enter שומר וחוזר לסריקה.
        </Typography>
        <ItemNotes ctx={ctx} item={item} online={online} disabled={disabled} warehouseParam={warehouseParam} />
      </Stack>
    </Paper>
  );
}

/**
 * A free-text note next to the item (Izik 18.12). It never changes the count and is not sent to SAP; the reviewers
 * see it in the review screen and the "הערות סופרים" report. Lives inside the count form, so its field is multiline
 * (Enter = new line, never submits the count) and its button is type="button".
 */
function ItemNotes({ ctx, item, online, disabled, warehouseParam }: { ctx: Ctx; item: BlindItem; online: boolean; disabled: boolean; warehouseParam?: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const noteId = useRef(uuid());
  const key = ['item-notes', ctx.roundId, item.warehouse, item.itemCode];
  const list = useQuery({
    queryKey: key,
    queryFn: () =>
      api.get<{ notes: ItemNote[] }>(
        `/api/rounds/${ctx.roundId}/notes?itemCode=${encodeURIComponent(item.itemCode)}${warehouseParam ? `&warehouse=${encodeURIComponent(warehouseParam)}` : ''}`,
      ),
  });
  const save = useMutation({
    mutationFn: () =>
      api.post<{ note: ItemNote }>(`/api/rounds/${ctx.roundId}/notes`, {
        id: noteId.current,
        itemCode: item.itemCode,
        text: text.trim(),
        ...(warehouseParam ? { warehouse: warehouseParam } : {}),
      }),
    onSuccess: () => {
      setText('');
      setOpen(false);
      noteId.current = uuid();
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const notes = list.data?.notes ?? [];
  return (
    <Box sx={{ borderTop: `1px solid ${tokens.line}`, pt: 2 }}>
      {notes.length > 0 && (
        <Stack spacing={1} sx={{ mb: 1.5 }}>
          {notes.map((n) => (
            <Box key={n.id} sx={{ p: 1.25, borderRadius: 2, bgcolor: tokens.accentTint }}>
              <Typography sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{n.text}</Typography>
              <Typography variant="body2" sx={{ fontSize: '0.75rem' }}>
                {n.userName} · {time(n.createdAt)}
              </Typography>
            </Box>
          ))}
        </Stack>
      )}
      {!open ? (
        <Button type="button" variant="text" startIcon={<StickyNote2Outlined />} onClick={() => setOpen(true)} disabled={disabled}>
          הוספת הערה לפריט
        </Button>
      ) : (
        <Stack spacing={1.25}>
          <TextField
            label="הערה (לא משנה את הכמות)"
            value={text}
            onChange={(e) => {
              setText(e.target.value.slice(0, 300));
              noteId.current = uuid();
            }}
            multiline
            minRows={2}
            autoFocus
            helperText={`${text.length}/300 · הבקרה תראה את ההערה`}
          />
          {save.error && <Alert severity="error">{save.error instanceof ApiError ? save.error.message : 'ההערה לא נשמרה'}</Alert>}
          <Stack direction="row" spacing={1}>
            <Button
              type="button"
              variant="contained"
              onClick={() => save.mutate()}
              disabled={!text.trim() || !online || disabled || save.isPending}
              startIcon={save.isPending ? <CircularProgress size={18} color="inherit" /> : undefined}
            >
              {save.isPending ? 'שומר…' : 'שמירת הערה'}
            </Button>
            <Button type="button" onClick={() => { setOpen(false); setText(''); }} disabled={save.isPending}>
              ביטול
            </Button>
          </Stack>
        </Stack>
      )}
    </Box>
  );
}

/** Compact confirmation of the last save. The counter keeps scanning; no extra screen to dismiss. */
function LastSaved({
  result,
  canCancel,
  onMore,
  onCancelled,
}: {
  result: CountResult;
  canCancel: boolean;
  onMore: () => void;
  onCancelled: () => void;
}) {
  const isRecount = result.type === 'recount';
  // A counter gets no SAP quantity (blind count, Izik 18.12): show only what was counted. A manager still sees the diff.
  const blind = result.sapQty == null || result.comparison == null;
  const tone = blind ? tokens.success : result.comparison === 'match' ? tokens.success : result.comparison === 'higher' ? tokens.warning : tokens.danger;
  const cancel = useMutation({
    mutationFn: () => api.post(`/api/counts/${result.actionId}/cancel`, { reason: 'בוטל מיד אחרי השמירה' }),
    onSuccess: onCancelled,
  });
  return (
    <Paper variant="outlined" role="status" aria-live="polite" sx={{ p: 1.5, borderRadius: 3, borderColor: tone }}>
      <Stack direction="row" spacing={1} alignItems="center">
        <CheckRounded sx={{ color: tokens.success }} />
        <Typography sx={{ fontWeight: 700, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
          נשמר {num(result.qty)} יח׳ · {result.itemName} · מק״ט <bdi>{result.itemCode}</bdi>
          {result.serial && (
            <>
              {' '}· מס״ד <bdi>{result.serial}</bdi>
            </>
          )}
        </Typography>
        <Typography variant="body2">{time(result.createdAt)}</Typography>
      </Stack>
      <Stack direction="row" alignItems="center" flexWrap="wrap" useFlexGap columnGap={1.5} rowGap={1} sx={{ mt: 1 }}>
        {result.sapQty == null || result.comparison == null ? (
          <Typography variant="body2" sx={{ color: 'text.primary' }}>
            {isRecount ? 'ספרת בספירה החוזרת' : 'ספרת עד עכשיו בפריט'} <b>{num(result.comparedQty)}</b>
          </Typography>
        ) : (
          <>
            <Typography variant="body2" sx={{ color: 'text.primary' }}>
              SAP <b>{num(result.sapQty)}</b> · {isRecount ? 'חוזרת' : 'נספר'} <b>{num(result.comparedQty)}</b> · הפרש{' '}
              <Box component="b" dir="ltr" sx={{ color: tone, unicodeBidi: 'isolate' }}>{signed(result.comparedQty - result.sapQty)}</Box>
            </Typography>
            <ComparisonChip value={result.comparison} />
          </>
        )}
        <Box sx={{ flex: 1 }} />
        <Button size="small" startIcon={<ReplayRounded />} onClick={onMore}>
          {result.serial ? 'מס״ד נוסף לפריט' : 'עוד כמות לפריט'}
        </Button>
        {canCancel && (
          <Button size="small" color="error" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
            ביטול השמירה
          </Button>
        )}
      </Stack>
      {cancel.error && (
        <Alert severity="error" sx={{ mt: 1 }}>
          {cancel.error instanceof ApiError ? cancel.error.message : 'הביטול נכשל'}
        </Alert>
      )}
    </Paper>
  );
}

function ItemList({
  title,
  hint,
  items,
  loading,
  onPick,
  onException,
  canException,
  canFound,
  pendingSerial,
  onFound,
  emptyTitle,
}: {
  title: string;
  hint?: string;
  items: BlindItem[];
  loading: boolean;
  onPick: (i: BlindItem) => void;
  onException?: () => void;
  canException: boolean;
  canFound: (i: BlindItem) => boolean;
  pendingSerial?: string;
  onFound: (i: BlindItem, serial: string) => void;
  emptyTitle?: string;
}) {
  const label = useLabelPrint(true); // counters print too (22.12); the server checks the assignment
  return (
    <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
      <Box sx={{ px: 2, py: 1.5, borderBottom: `1px solid ${tokens.line}`, bgcolor: tokens.panel }}>
        <Typography variant="h4">{title}</Typography>
        {hint && <Typography variant="body2" sx={{ fontSize: '0.85rem' }}>{hint}</Typography>}
      </Box>
      {loading ? (
        <Stack spacing={1} sx={{ p: 2 }}>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} variant="rounded" height={48} />
          ))}
        </Stack>
      ) : items.length === 0 ? (
        <EmptyState title={emptyTitle ?? 'לא נמצאו פריטים'}>
          {onException && canException ? (
            <Button variant="outlined" onClick={onException} sx={{ mt: 1 }}>
              הפריט לא ב-SAP? הוספת פריט חריג
            </Button>
          ) : (
            'נסו מק״ט או ברקוד מלא.'
          )}
        </EmptyState>
      ) : (
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
          {items.map((i) => (
            <Box component="li" key={`${i.warehouse}-${i.itemCode}`} sx={{ borderBottom: `1px solid ${tokens.line}`, '&:last-child': { borderBottom: 0 } }}>
              <ButtonBase
                onClick={() => onPick(i)}
                sx={{ width: '100%', justifyContent: 'flex-start', textAlign: 'start', px: 2, py: 1.5, gap: 2, '&:hover': { bgcolor: 'action.hover' } }}
              >
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                    {i.itemName}
                  </Typography>
                  <Typography variant="body2">
                    מק״ט <bdi>{i.itemCode}</bdi>
                  </Typography>
                  {i.recountRequested && i.recountNote && (
                    <Typography variant="body2" sx={{ color: tokens.warning, overflowWrap: 'anywhere' }}>
                      <bdi>{i.recountNote}</bdi>
                    </Typography>
                  )}
                </Box>
                {i.recountRequested ? (
                  <Chip size="small" label="ספירה חוזרת" sx={{ bgcolor: tokens.warningTint, color: tokens.warning }} />
                ) : i.serialManaged ? (
                  i.serialsFound ? (
                    <Chip size="small" label={`נמצאו ${num(i.serialsFound)} יח׳`} sx={{ bgcolor: tokens.accentTint, color: tokens.accent }} />
                  ) : null
                ) : i.counted ? (
                  <Chip size="small" label="נספר" sx={{ bgcolor: tokens.accentTint, color: tokens.accent }} />
                ) : null}
              </ButtonBase>
              {i.serials && i.serials.length > 0 && (
                <Stack component="ul" spacing={1} sx={{ listStyle: 'none', m: 0, px: 2, pb: 1.5, pt: 0 }}>
                  {i.serials.map((s) => (
                    <Stack
                      component="li"
                      key={s.serial}
                      direction="row"
                      alignItems="center"
                      spacing={1.5}
                      sx={{
                        px: 1.5,
                        py: 1,
                        borderRadius: 2,
                        bgcolor: s.found ? tokens.accentTint : tokens.panel,
                        border: `1px solid ${s.found ? 'transparent' : tokens.line}`,
                      }}
                    >
                      <Typography sx={{ fontSize: '0.8rem', color: 'text.secondary' }}>מס״ד</Typography>
                      <Typography component="bdi" dir="ltr" sx={{ fontWeight: 700, fontSize: '1.1rem', letterSpacing: '0.02em' }}>
                        {s.serial}
                      </Typography>
                      <Box sx={{ marginInlineStart: 'auto !important', display: 'flex', alignItems: 'center', gap: 1 }}>
                        {(() => {
                          const sn = label.printable(s.serial);
                          return sn ? (
                            <PrintLabelButton sn={sn} lp={label} color={tokens.accent} />
                          ) : null;
                        })()}
                        {s.found ? (
                          <Stack direction="row" alignItems="center" spacing={0.5} sx={{ color: tokens.accent, fontWeight: 600 }}>
                            <CheckRounded fontSize="small" />
                            <span>נמצא</span>
                          </Stack>
                        ) : canFound(i) ? (
                          <Button
                            size="small"
                            variant="contained"
                            disabled={!!pendingSerial}
                            startIcon={pendingSerial === s.serial ? <CircularProgress size={16} color="inherit" /> : <CheckRounded />}
                            onClick={() => onFound(i, s.serial)}
                            sx={{ minHeight: 40 }}
                          >
                            נמצא
                          </Button>
                        ) : (
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>טרם נמצא</Typography>
                        )}
                      </Box>
                    </Stack>
                  ))}
                </Stack>
              )}
            </Box>
          ))}
        </Box>
      )}
      {label.message && <Box sx={{ px: 2, pb: 1.5 }}>{label.message}</Box>}
    </Paper>
  );
}

function ExceptionForm({
  ctx,
  initialCode,
  item,
  online,
  warehouseParam,
  onDone,
}: {
  ctx: Ctx;
  initialCode: string;
  /** Opened from an item's own page: initialCode is the serial SAP does not know. */
  item?: BlindItem;
  online: boolean;
  warehouseParam?: string;
  onDone: () => void;
}) {
  const looksLikeBarcode = !item && /^\d{8,14}$/.test(initialCode);
  // T/M units (warehouse 3) are typed by their manufacturer serial: one serial = one unit.
  const looksLikeSerial = !!item || /^[TM]\d{3,}$/i.test(initialCode);
  const [form, setForm] = useState({
    code: item ? item.itemCode : looksLikeBarcode || looksLikeSerial ? '' : initialCode,
    barcode: looksLikeBarcode ? initialCode : '',
    serial: looksLikeSerial ? initialCode.toUpperCase() : '',
    description: item?.itemName ?? '',
    qty: looksLikeSerial ? '1' : '',
    notes: '',
  });
  // READ-ONLY: describe the unit from the reference company (TEST), so the counter does not type it.
  const [ref, setRef] = useState<ReferenceItem | null>(null);
  const reference = useQuery({
    queryKey: ['reference', ctx.roundId, initialCode],
    queryFn: () =>
      api.get<{ item: ReferenceItem | null }>(
        `/api/rounds/${ctx.roundId}/reference?code=${encodeURIComponent(initialCode)}${warehouseParam ? `&warehouse=${warehouseParam}` : ''}`,
      ),
    enabled: !!initialCode.trim() && online,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const item = reference.data?.item;
    if (!item) return;
    setRef(item);
    setForm((f) => ({
      ...f,
      code: f.code || item.itemCode,
      description: f.description || item.itemName,
      ...(item.serial ? { serial: f.serial || item.serial, qty: '1' } : {}),
    }));
  }, [reference.data]);
  const hasSerial = !!form.serial.trim();
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const id = useRef(uuid());
  const onPhoto = async (file: File | undefined) => {
    if (!file) return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      setPhoto(await compressPhoto(file));
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : 'לא הצלחנו לקרוא את התמונה');
    } finally {
      setPhotoBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };
  const save = useMutation({
    mutationFn: () =>
      api.post(`/api/rounds/${ctx.roundId}/exceptions`, {
        id: id.current,
        code: form.code || undefined,
        barcode: form.barcode || undefined,
        description: form.description,
        qty: Number(form.qty),
        notes: form.notes || undefined,
        photo: photo ?? undefined,
        serial: form.serial.trim() || undefined,
        ...(ref && form.description === ref.itemName ? { refSource: ref.source, refItemCode: ref.itemCode } : {}),
        ...(warehouseParam ? { warehouse: warehouseParam } : {}),
      }),
    onSuccess: onDone,
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const valid = form.description.trim().length > 1 && /^\d+$/.test(form.qty) && Number(form.qty) > 0;

  return (
    <Paper
      variant="outlined"
      component="form"
      onSubmit={(e: FormEvent) => (e.preventDefault(), valid && online && save.mutate())}
      sx={{ p: { xs: 2, sm: 3 }, borderRadius: 3 }}
    >
      <Stack spacing={2}>
        <Box>
          <Typography variant="h3">פריט חריג – לא קיים ב-SAP</Typography>
          <Typography variant="body2">הפריט יישמר רק במערכת הספירה ויעבור לבדיקת מנהל. לא ייווצר פריט ב-SAP.</Typography>
        </Box>
        {reference.isFetching && (
          <Stack direction="row" spacing={1} alignItems="center">
            <CircularProgress size={16} />
            <Typography variant="body2">מחפש את הפריט בחברת TEST…</Typography>
          </Stack>
        )}
        {ref && (
          <Alert severity="info">
            נמצא בחברת {ref.source}: מק״ט <span dir="ltr">{ref.itemCode}</span>. התיאור מולא אוטומטית – ודאו שהוא מתאים למוצר.
          </Alert>
        )}
        <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
          <TextField label="מק״ט (אם מופיע על המוצר)" value={form.code} onChange={set('code')} inputProps={{ dir: 'ltr' }} />
          <TextField label="ברקוד" value={form.barcode} onChange={set('barcode')} inputProps={{ dir: 'ltr', inputMode: 'numeric' }} />
          <TextField
            label="מס״ד (T/M)"
            value={form.serial}
            onChange={(e) => {
              const serial = e.target.value.toUpperCase();
              setForm({ ...form, serial, ...(serial.trim() ? { qty: '1' } : {}) });
            }}
            inputProps={{ dir: 'ltr' }}
            helperText={hasSerial ? 'מס״ד = יחידה אחת' : undefined}
          />
        </Box>
        <TextField label="תיאור הפריט" required value={form.description} onChange={set('description')} autoFocus />
        <TextField
          label="כמות שנספרה"
          required
          value={form.qty}
          onChange={(e) => setForm({ ...form, qty: e.target.value.replace(/\D/g, '').slice(0, 7) })}
          disabled={hasSerial}
          inputProps={{ inputMode: 'numeric', style: { fontSize: '1.4rem', fontWeight: 700 } }}
        />
        <TextField label="הערות" value={form.notes} onChange={set('notes')} multiline minRows={2} />
        <Box>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => void onPhoto(e.target.files?.[0])}
          />
          {photo ? (
            <Stack direction="row" spacing={2} alignItems="center">
              <Box
                component="img"
                src={photo}
                alt="תמונת הפריט"
                sx={{ width: 120, height: 120, objectFit: 'cover', borderRadius: 2, border: `1px solid ${tokens.line}` }}
              />
              <Stack spacing={1}>
                <Button variant="outlined" startIcon={<PhotoCameraOutlined />} onClick={() => fileRef.current?.click()}>
                  צילום מחדש
                </Button>
                <Button onClick={() => setPhoto(null)} sx={{ color: tokens.inkMuted }}>
                  הסרת התמונה
                </Button>
              </Stack>
            </Stack>
          ) : (
            <Button
              variant="outlined"
              size="large"
              startIcon={photoBusy ? <CircularProgress size={18} /> : <PhotoCameraOutlined />}
              onClick={() => fileRef.current?.click()}
              disabled={photoBusy}
              fullWidth
            >
              {photoBusy ? 'מעבד תמונה…' : 'צילום הפריט או האריזה'}
            </Button>
          )}
          {photoError && <Alert severity="error" sx={{ mt: 1 }}>{photoError}</Alert>}
        </Box>
        {save.error && <Alert severity="error">{save.error instanceof ApiError ? save.error.message : 'השמירה נכשלה'}</Alert>}
        <Stack direction={{ xs: 'column-reverse', sm: 'row' }} spacing={1.5}>
          <Button size="large" onClick={onDone} sx={{ flex: 1 }}>
            ביטול
          </Button>
          <Button type="submit" size="large" variant="contained" disabled={!valid || !online || save.isPending || photoBusy} sx={{ flex: 2 }}>
            {save.isPending ? 'שומר…' : 'שמירת פריט חריג'}
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

const CANCEL_REASONS = ['נספר פעמיים', 'הוקלדה כמות שגויה', 'נבחר פריט שגוי'];

function RecentActions({ ctx, user }: { ctx: Ctx; user: User }) {
  const qc = useQueryClient();
  const actions = useQuery({
    queryKey: ['my-actions', ctx.roundId],
    queryFn: () => api.get<{ actions: MyAction[] }>(`/api/rounds/${ctx.roundId}/my-actions`).then((r) => r.actions),
  });
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/api/counts/${id}/cancel`, { reason }),
    onSuccess: () => {
      setCancelling(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['my-actions', ctx.roundId] });
      void qc.invalidateQueries({ queryKey: ['my-assignment'] });
    },
  });
  const canCancel = ctx.status === 'open' || user.role === 'manager';
  const visible = (actions.data ?? []).filter((a) => a.warehouse === ctx.warehouse);

  return (
    <Paper id="my-actions" variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden', position: { md: 'sticky' }, top: { md: 88 }, scrollMarginTop: 72 }}>
      <Box sx={{ px: 2, py: 1.5, borderBottom: `1px solid ${tokens.line}`, bgcolor: tokens.panel }}>
        <Typography variant="h4">הפעולות שלי</Typography>
        <Typography variant="body2" sx={{ fontSize: '0.85rem' }}>
          כל פעולה נשמרת בשרת מיד. בלי חיבור היא נשמרת בטלפון ונשלחת לבד כשהחיבור חוזר.
        </Typography>
      </Box>
      {actions.isLoading ? (
        <Stack spacing={1} sx={{ p: 2 }}>
          <Skeleton variant="rounded" height={44} />
          <Skeleton variant="rounded" height={44} />
        </Stack>
      ) : visible.length === 0 ? (
        <Typography variant="body2" sx={{ p: 2 }}>
          עוד לא נשמרו ספירות. סרקו פריט כדי להתחיל.
        </Typography>
      ) : (
        <Box component="ol" sx={{ listStyle: 'none', m: 0, p: 0, maxHeight: { md: 'calc(100dvh - 220px)' }, overflowY: 'auto' }}>
          {visible.slice(0, 60).map((a) => {
            const isCancelled = a.status === 'cancelled';
            return (
              <Box component="li" key={a.id} sx={{ px: 2, py: 1.25, borderBottom: `1px solid ${tokens.line}`, opacity: isCancelled ? 0.6 : 1 }}>
                <Stack direction="row" spacing={1.5} alignItems="center">
                  <Typography sx={{ fontWeight: 700, minWidth: 44, textAlign: 'center', fontSize: '1.1rem', textDecoration: isCancelled ? 'line-through' : 'none' }}>
                    {num(a.qty)}
                  </Typography>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography sx={{ fontWeight: 500, fontSize: '0.95rem', overflowWrap: 'anywhere' }}>
                      {a.itemName}
                    </Typography>
                    <Typography variant="body2" sx={{ fontSize: '0.8rem' }}>
                      מק״ט <bdi>{a.itemCode}</bdi>
                      {a.serial ? (
                        <>
                          {' '}· מס״ד <bdi>{a.serial}</bdi>
                        </>
                      ) : null}{' '}
                      · {time(a.createdAt)} · {TYPE_HE[a.type]}
                      {isCancelled ? ` · בוטל: ${a.cancelReason}` : ''}
                    </Typography>
                  </Box>
                  {!isCancelled && canCancel && cancelling !== a.id && (
                    <Button size="small" onClick={() => (setCancelling(a.id), setReason(''))} sx={{ color: tokens.inkMuted }}>
                      ביטול
                    </Button>
                  )}
                </Stack>
                {cancelling === a.id && (
                  <Stack spacing={1} sx={{ mt: 1.25 }}>
                    <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
                      {CANCEL_REASONS.map((r) => (
                        <Chip key={r} label={r} onClick={() => setReason(r)} color={reason === r ? 'primary' : 'default'} variant={reason === r ? 'filled' : 'outlined'} />
                      ))}
                    </Stack>
                    <TextField size="small" label="סיבת ביטול" value={reason} onChange={(e) => setReason(e.target.value)} />
                    {cancel.error && <Alert severity="error">{cancel.error instanceof ApiError ? cancel.error.message : 'הביטול נכשל'}</Alert>}
                    <Stack direction="row" spacing={1}>
                      <Button size="small" variant="contained" color="error" disabled={!reason.trim() || cancel.isPending} onClick={() => cancel.mutate(a.id)}>
                        לבטל את הפעולה
                      </Button>
                      <Button size="small" onClick={() => setCancelling(null)}>
                        חזרה
                      </Button>
                    </Stack>
                  </Stack>
                )}
              </Box>
            );
          })}
        </Box>
      )}
    </Paper>
  );
}
