import { Alert, Box, Button, Skeleton, Stack, Tab, Tabs, Typography } from '@mui/material';
import PauseRounded from '@mui/icons-material/PauseRounded';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import FactCheckOutlined from '@mui/icons-material/FactCheckOutlined';
import QrCodeScannerRounded from '@mui/icons-material/QrCodeScannerRounded';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { api, ApiError, type Assignment, type Round, type RoundStatus, type Zone } from '../api/client';
import { RoundStatusChip } from '../components/ui';
import { dateTime } from '../format';
import { OverviewTab } from './round/OverviewTab';
import { ItemsTab } from './round/ItemsTab';
import { ExceptionsTab } from './round/ExceptionsTab';
import { TeamTab } from './round/TeamTab';
import { CloseTab } from './round/CloseTab';
import { ExportButton } from './RoundsPage';
import { ReviewClosePanel } from './round/ReviewClosePanel';
import { FinishCountDialog } from './round/FinishCountDialog';
import { DeleteRoundButton } from './round/DeleteRoundButton';
import { useEffect, useState } from 'react';

export interface RoundData {
  round: Round;
  zones: Zone[];
  assignments: Assignment[];
}

const TABS = [
  { path: '', label: 'סקירה' },
  { path: 'items', label: 'פריטים והפרשים' },
  { path: 'exceptions', label: 'פריטים חריגים' },
  { path: 'team', label: 'אזורים וסופרים' },
  { path: 'close', label: 'סגירה, SAP ודוחות' },
];

export function RoundPage() {
  const id = Number(useParams().id);
  const location = useLocation();
  const qc = useQueryClient();
  const [confirmFinish, setConfirmFinish] = useState(false);
  const q = useQuery({
    queryKey: ['round', id],
    queryFn: () => api.get<RoundData>(`/api/rounds/${id}`),
    refetchInterval: 15_000,
  });
  const status = useMutation({
    mutationFn: (s: RoundStatus) => api.post<{ round: Round }>(`/api/rounds/${id}/status`, { status: s }),
    onError: () => {
      setConfirmFinish(false);
      // another manager may have moved the round meanwhile: show its real state at once (screens review 19.12)
      void qc.invalidateQueries({ queryKey: ['round', id] });
    },
    onSuccess: () => {
      setConfirmFinish(false);
      void qc.invalidateQueries({ queryKey: ['round', id] });
      void qc.invalidateQueries({ queryKey: ['dashboard', id] });
      void qc.invalidateQueries({ queryKey: ['rounds'] });
    },
  });
  // a failed button press is about the state it was pressed in; once the round moved on, the message goes
  const shownStatus = q.data?.round.status;
  const resetStatus = status.reset;
  useEffect(() => resetStatus(), [shownStatus, resetStatus]);

  if (q.isLoading) return <Skeleton variant="rounded" height={160} />;
  if (q.error || !q.data) return <Alert severity="error">{q.error instanceof ApiError ? q.error.message : 'הסבב לא נמצא'}</Alert>;
  const { round } = q.data;
  const sub = location.pathname.split('/')[3] ?? '';
  const tabIndex = Math.max(0, TABS.findIndex((t) => t.path === sub));

  return (
    <Stack spacing={2}>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography variant="h1">{round.name}</Typography>
            <RoundStatusChip status={round.status} sapSentAt={round.sapSentAt} sapPostedAt={round.sapPostedAt} />
          </Stack>
          <Typography variant="body2" sx={{ mt: 0.5 }}>
            סבב #{round.id} · מחסנים {round.warehouses.join(', ')} · צילום מצב SAP {dateTime(round.snapshotAt)} · נפתח ע״י {round.createdBy}
            {round.sapPostingNum ? ` · המלאי עודכן ב-SAP (מסמך ${round.sapPostingNum})` : round.sapDocNum ? ` · מסמך ספירה ${round.sapDocNum} ב-SAP (טיוטה)` : ''}
            {round.consolidationId ? (
              <>
                {' · '}
                <RouterLink to={`/consolidations/${round.consolidationId}`}>שייך לריכוז ספירות #{round.consolidationId}</RouterLink>
              </>
            ) : null}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {round.status === 'closed' && <ExportButton roundId={round.id} name={round.name} variant="outlined" />}
          {round.status !== 'closed' && (
            <Button variant="outlined" startIcon={<QrCodeScannerRounded />} component={RouterLink} to={`/count/${round.id}`}>
              מסך ספירה
            </Button>
          )}
          {round.status === 'open' && (
            <>
              <Button variant="outlined" startIcon={<PauseRounded />} onClick={() => status.mutate('paused')} disabled={status.isPending}>
                השהיה
              </Button>
              <Button variant="contained" startIcon={<FactCheckOutlined />} onClick={() => setConfirmFinish(true)} disabled={status.isPending}>
                סיום ספירה
              </Button>
            </>
          )}
          {round.status === 'paused' && (
            <Button variant="contained" startIcon={<PlayArrowRounded />} onClick={() => status.mutate('open')} disabled={status.isPending}>
              חידוש הספירה
            </Button>
          )}
          {round.status === 'review' && (
            <Button variant="outlined" startIcon={<PlayArrowRounded />} onClick={() => status.mutate('open')} disabled={status.isPending}>
              החזרה לספירה
            </Button>
          )}
          <DeleteRoundButton round={round} />
        </Stack>
      </Stack>
      <FinishCountDialog
        open={confirmFinish}
        roundId={round.id}
        assignments={q.data.assignments}
        pending={status.isPending}
        onCancel={() => setConfirmFinish(false)}
        onConfirm={() => status.mutate('review')}
      />
      {status.error && <Alert severity="error">{status.error instanceof ApiError ? status.error.message : 'הפעולה נכשלה'}</Alert>}
      <ReviewClosePanel round={round} />

      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs value={tabIndex} variant="scrollable" scrollButtons="auto" allowScrollButtonsMobile>
          {TABS.map((t) => (
            <Tab key={t.path} label={t.label} component={RouterLink} to={`/rounds/${id}${t.path ? `/${t.path}` : ''}`} />
          ))}
        </Tabs>
      </Box>

      <Routes>
        <Route index element={<OverviewTab data={q.data} />} />
        <Route path="items" element={<ItemsTab data={q.data} />} />
        <Route path="exceptions" element={<ExceptionsTab data={q.data} />} />
        <Route path="team" element={<TeamTab data={q.data} />} />
        <Route path="close" element={<CloseTab data={q.data} />} />
      </Routes>
    </Stack>
  );
}
