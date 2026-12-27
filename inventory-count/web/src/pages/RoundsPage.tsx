import {
  Box,
  Button,
  ButtonBase,
  Divider,
  Paper,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import AddRounded from '@mui/icons-material/AddRounded';
import Inventory2Outlined from '@mui/icons-material/Inventory2Outlined';
import FileDownloadOutlined from '@mui/icons-material/FileDownloadOutlined';
import { useQuery } from '@tanstack/react-query';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { api, type Round } from '../api/client';
import { EmptyState, RoundStatusChip } from '../components/ui';
import { dateTime } from '../format';

export function RoundsPage() {
  const navigate = useNavigate();
  // A phone shows every column too (Izik 27.12): as one card per round instead of a table with hidden columns.
  const phone = useMediaQuery(useTheme().breakpoints.down('md'));
  const rounds = useQuery({ queryKey: ['rounds'], queryFn: () => api.get<{ rounds: Round[] }>('/api/rounds').then((r) => r.rounds) });

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" alignItems="center" spacing={2}>
        <Typography variant="h1" sx={{ flex: 1 }}>
          סבבי ספירה
        </Typography>
        <Button variant="contained" startIcon={<AddRounded />} component={RouterLink} to="/rounds/new">
          פתיחת סבב
        </Button>
      </Stack>

      <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
        {rounds.isLoading ? (
          <Stack spacing={1} sx={{ p: 2 }}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} variant="rounded" height={44} />
            ))}
          </Stack>
        ) : !rounds.data?.length ? (
          <EmptyState title="עדיין אין סבבי ספירה" icon={<Inventory2Outlined />}>
            פתיחת סבב שומרת צילום מצב של יתרות SAP. אחר כך מגדירים אזורים, משבצים סופרים, והם מתחילים לסרוק.
            <Box sx={{ mt: 2 }}>
              <Button variant="contained" component={RouterLink} to="/rounds/new">
                פתיחת סבב ראשון
              </Button>
            </Box>
          </EmptyState>
        ) : phone ? (
          <Stack divider={<Divider />}>
            {rounds.data.map((r) => (
              <RoundCard key={r.id} r={r} onOpen={() => navigate(`/rounds/${r.id}`)} />
            ))}
          </Stack>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>#</TableCell>
                  <TableCell>שם</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>מחסנים</TableCell>
                  <TableCell>סטטוס</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>צילום מצב SAP</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>סופרים</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>נפתח ע״י</TableCell>
                  <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>מסמך SAP</TableCell>
                  <TableCell align="left">ייצוא</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rounds.data.map((r) => (
                  <TableRow
                    key={r.id}
                    hover
                    onClick={() => navigate(`/rounds/${r.id}`)}
                    sx={{ cursor: 'pointer' }}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && navigate(`/rounds/${r.id}`)}
                  >
                    <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>{r.id}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{r.name}</TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{r.warehouses.join(', ')}</TableCell>
                    <TableCell>
                      <RoundStatusChip status={r.status} sapSentAt={r.sapSentAt} sapPostedAt={r.sapPostedAt} />
                    </TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{dateTime(r.snapshotAt)}</TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' }, maxWidth: 260 }}>
                      {r.counters?.length ? r.counters.join(', ') : '—'}
                    </TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{r.createdBy}</TableCell>
                    <TableCell sx={{ display: { xs: 'none', md: 'table-cell' } }}>{r.sapDocNum ? `#${r.sapDocNum}` : '—'}</TableCell>
                    <TableCell align="left" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      {r.status === 'closed' && <ExportButton roundId={r.id} name={r.name} />}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Paper>
    </Stack>
  );
}

function RoundCard({ r, onOpen }: { r: Round; onOpen: () => void }) {
  const rows: [string, string][] = [
    ['מחסנים', r.warehouses.join(', ')],
    ['סופרים', r.counters?.length ? r.counters.join(', ') : '—'],
    ['צילום מצב SAP', dateTime(r.snapshotAt)],
    ['נפתח ע״י', r.createdBy],
    ['מסמך SAP', r.sapDocNum ? `#${r.sapDocNum}` : '—'],
  ];
  return (
    <Box>
      <ButtonBase onClick={onOpen} sx={{ display: 'block', width: '100%', textAlign: 'start', p: 2 }} aria-label={`פתיחת סבב ${r.id} ${r.name}`}>
        <Stack direction="row" alignItems="flex-start" spacing={1.5} sx={{ mb: 1 }}>
          <Typography sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>
            <Box component="span" sx={{ color: 'text.secondary', fontWeight: 500 }}>
              #{r.id}{' '}
            </Box>
            {r.name}
          </Typography>
          <RoundStatusChip status={r.status} sapSentAt={r.sapSentAt} sapPostedAt={r.sapPostedAt} />
        </Stack>
        <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.5, rowGap: 0.5 }}>
          {rows.map(([k, v]) => (
            <Box key={k} sx={{ display: 'contents' }}>
              <Typography component="dt" variant="body2" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
                {k}
              </Typography>
              <Typography component="dd" variant="body2" sx={{ m: 0, fontWeight: 500, overflowWrap: 'anywhere' }}>
                {v}
              </Typography>
            </Box>
          ))}
        </Box>
      </ButtonBase>
      {r.status === 'closed' && (
        <Box sx={{ px: 1, pb: 1 }}>
          <ExportButton roundId={r.id} name={r.name} />
        </Box>
      )}
    </Box>
  );
}

/** One Excel workbook with the whole closed round: a summary sheet and every report. */
export function ExportButton({ roundId, name, variant = 'text' }: { roundId: number; name: string; variant?: 'text' | 'outlined' }) {
  return (
    <Button
      size="small"
      variant={variant}
      component="a"
      href={`/api/rounds/${roundId}/export.xlsx`}
      download
      startIcon={<FileDownloadOutlined />}
      aria-label={`ייצוא הסבב ${name} לאקסל`}
    >
      ייצוא לאקסל
    </Button>
  );
}
