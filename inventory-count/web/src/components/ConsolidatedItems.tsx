import { useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Paper,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import DownloadRounded from '@mui/icons-material/DownloadRounded';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type ConsolidatedException, type ConsolidatedItem } from '../api/client';
import { num, signed } from '../format';
import { ConsolidatedExceptions } from './ConsolidatedExceptions';

type Filter = 'counted' | 'diff' | 'match' | 'missing';
const FILTERS: { key: Filter; label: string; test: (i: ConsolidatedItem) => boolean }[] = [
  { key: 'counted', label: 'כל מה שנספר', test: (i) => i.qty !== null },
  { key: 'diff', label: 'עם הפרש', test: (i) => i.diff !== null && i.diff !== 0 },
  { key: 'match', label: 'בלי הפרש', test: (i) => i.diff === 0 },
  { key: 'missing', label: 'לא נספר באף סבב', test: (i) => i.qty === null },
];
const ROWS = 50;

/** The whole consolidated list (Shay 29.12): each item, what every round counted, the total, SAP and the difference. */
export function ConsolidatedItems({ id, roundIds, version }: { id: number; roundIds: number[]; version: number }) {
  const phone = useMediaQuery(useTheme().breakpoints.down('md'));
  const [filter, setFilter] = useState<Filter>('counted');
  const [text, setText] = useState('');
  const [page, setPage] = useState(0);
  // version: a decision on an item counted twice changes its total
  const q = useQuery({
    queryKey: ['consolidation-items', id, version],
    queryFn: () => api.get<{ items: ConsolidatedItem[]; exceptions: ConsolidatedException[] }>(`/api/consolidations/${id}/items`),
    placeholderData: (prev) => prev,
  });
  const shown = useMemo(() => {
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const test = FILTERS.find((f) => f.key === filter)!.test;
    return (q.data?.items ?? []).filter((i) => test(i) && words.every((w) => `${i.itemCode} ${i.itemName}`.toLowerCase().includes(w)));
  }, [q.data, filter, text]);
  const last = Math.max(0, Math.ceil(shown.length / ROWS) - 1);
  const at = Math.min(page, last);
  const rows = shown.slice(at * ROWS, (at + 1) * ROWS);
  const inRound = (i: ConsolidatedItem, rid: number) => i.contributions.find((x) => x.roundId === rid)?.qty;
  const show = (v: number | null | undefined) => (v === null || v === undefined ? '—' : num(v));
  const diffColor = (d: number | null) => (d === null || d === 0 ? 'text.primary' : 'error.main');

  return (
    <>
      <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
        <Stack spacing={1.5} sx={{ p: 2 }}>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems={{ sm: 'center' }}>
            <Box sx={{ flex: 1 }}>
              <Typography variant="h4">כל הפריטים בריכוז</Typography>
              <Typography variant="body2" sx={{ mt: 0.5 }}>
                יתרת SAP היא מרגע הפתיחה של הסבב האחרון במחסן. תנועות שנרשמו אחר כך לא מופיעות כאן.
              </Typography>
            </Box>
            <Button component="a" href={`/api/consolidations/${id}/export.xlsx`} variant="outlined" startIcon={<DownloadRounded />}>
              הורדה לאקסל
            </Button>
          </Stack>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {FILTERS.map((f) => (
              <Chip
                key={f.key}
                label={`${f.label} (${num((q.data?.items ?? []).filter(f.test).length)})`}
                color={filter === f.key ? 'primary' : 'default'}
                variant={filter === f.key ? 'filled' : 'outlined'}
                aria-pressed={filter === f.key}
                onClick={() => (setFilter(f.key), setPage(0))}
              />
            ))}
          </Stack>
          <TextField
            size="small"
            placeholder="חיפוש לפי מק״ט או תיאור"
            value={text}
            onChange={(e) => (setText(e.target.value), setPage(0))}
            inputProps={{ 'aria-label': 'חיפוש פריט בריכוז' }}
            sx={{ maxWidth: 360 }}
          />
        </Stack>
        {q.error ? (
          <Alert severity="error" sx={{ m: 2, mt: 0 }}>
            {q.error instanceof ApiError ? q.error.message : 'טעינת הפריטים נכשלה'}
          </Alert>
        ) : q.isLoading ? (
          <Skeleton variant="rounded" height={160} sx={{ m: 2, mt: 0 }} />
        ) : rows.length === 0 ? (
          <Typography variant="body2" sx={{ p: 2, pt: 0 }}>
            אין פריטים להצגה.
          </Typography>
        ) : phone ? (
          <Stack divider={<Box sx={{ borderTop: 1, borderColor: 'divider' }} />}>
            {rows.map((i) => (
              <Box key={`${i.warehouse}|${i.itemCode}`} sx={{ px: 2, py: 1.5 }}>
                <Typography sx={{ fontWeight: 700 }}>{i.itemCode}</Typography>
                <Typography variant="body2">{i.itemName}</Typography>
                <Typography variant="body2" sx={{ mt: 0.5 }}>
                  מחסן {i.warehouse}
                  {roundIds.map((rid) => ` · סבב ${rid}: ${show(inRound(i, rid))}`)}
                </Typography>
                {/* each pair is its own box: "SAP" next to numbers would otherwise swap them in right-to-left text */}
                <Stack direction="row" spacing={2} sx={{ mt: 0.5 }}>
                  <span>
                    נספר: <b>{show(i.qty)}</b>
                  </span>
                  <span>
                    <bdi>SAP</bdi>: <b>{num(i.sapQty)}</b>
                  </span>
                  <span>
                    הפרש:{' '}
                    <Box component="b" sx={{ color: diffColor(i.diff) }}>
                      {i.diff === null ? '—' : signed(i.diff)}
                    </Box>
                  </span>
                </Stack>
              </Box>
            ))}
          </Stack>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>מחסן</TableCell>
                  <TableCell>פריט</TableCell>
                  {roundIds.map((rid) => (
                    <TableCell key={rid} align="left">
                      סבב {rid}
                    </TableCell>
                  ))}
                  <TableCell align="left">סה״כ נספר</TableCell>
                  <TableCell align="left">SAP</TableCell>
                  <TableCell align="left">הפרש</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((i) => (
                  <TableRow key={`${i.warehouse}|${i.itemCode}`}>
                    <TableCell>{i.warehouse}</TableCell>
                    <TableCell>
                      <b>{i.itemCode}</b>
                      <Box component="span" sx={{ display: 'block', color: 'text.secondary', fontSize: '0.85rem' }}>
                        {i.itemName}
                      </Box>
                    </TableCell>
                    {roundIds.map((rid) => (
                      <TableCell key={rid} align="left">
                        {show(inRound(i, rid))}
                      </TableCell>
                    ))}
                    <TableCell align="left" sx={{ fontWeight: 700 }}>
                      {show(i.qty)}
                    </TableCell>
                    <TableCell align="left">{num(i.sapQty)}</TableCell>
                    <TableCell align="left" sx={{ fontWeight: 700, color: diffColor(i.diff) }}>
                      {i.diff === null ? '—' : signed(i.diff)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
        {shown.length > ROWS && (
          <TablePagination
            component="div"
            count={shown.length}
            page={at}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={ROWS}
            rowsPerPageOptions={[ROWS]}
            labelDisplayedRows={({ from, to, count }) => `${num(from)}–${num(to)} מתוך ${num(count)}`}
          />
        )}
      </Paper>
      {q.data && <ConsolidatedExceptions items={q.data.exceptions} />}
    </>
  );
}
