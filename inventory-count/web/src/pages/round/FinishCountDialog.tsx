import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Skeleton, Stack, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { api, type Assignment, type Dashboard } from '../../api/client';
import { num } from '../../format';
import { tokens } from '../../theme/theme';

/**
 * Item 5 (Izik 18.12): "סיום ספירה" no longer ends the count in one tap. It shows who has not finished and how many
 * items were not counted, and asks to confirm. Nothing here changes data; the caller does the status change.
 */
export function FinishCountDialog({
  open,
  roundId,
  assignments,
  pending,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  roundId: number;
  assignments: Assignment[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dash = useQuery({
    queryKey: ['dashboard', roundId],
    queryFn: () => api.get<Dashboard>(`/api/rounds/${roundId}/dashboard`),
    enabled: open,
    staleTime: 0,
  });
  // One line per counter (a counter may hold several zones): unfinished if any of their zones is unfinished.
  const byUser = new Map<number, { name: string; zones: string[]; finished: boolean }>();
  for (const a of assignments) {
    const cur = byUser.get(a.userId) ?? { name: a.displayName, zones: [], finished: true };
    cur.zones.push(a.zoneName);
    cur.finished = cur.finished && !!a.finishedAt;
    byUser.set(a.userId, cur);
  }
  const notFinished = [...byUser.values()].filter((u) => !u.finished);
  const t = dash.data?.totals;
  const allClear = notFinished.length === 0 && (t ? t.notCounted === 0 : false);

  return (
    <Dialog open={open} onClose={() => !pending && onCancel()} maxWidth="xs" fullWidth>
      <DialogTitle>לסיים את הספירה?</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
          <Typography variant="body2">
            אחרי הסיום הסופרים לא יוכלו להוסיף ספירות, והסבב עובר לבדיקת הפרשים. אפשר להחזיר לספירה אחר כך.
          </Typography>

          {notFinished.length > 0 ? (
            <Alert severity="warning">
              <b>{notFinished.length === 1 ? 'סופר אחד עוד לא סימן שסיים' : `${notFinished.length} סופרים עוד לא סימנו שסיימו`}</b>
              <Box component="ul" sx={{ m: 0, mt: 0.5, pr: 2.5, pl: 0 }}>
                {notFinished.map((u) => (
                  <li key={u.name + u.zones.join()}>
                    {u.name} · {u.zones.join(', ')}
                  </li>
                ))}
              </Box>
            </Alert>
          ) : (
            assignments.length > 0 && <Alert severity="success">כל הסופרים סימנו שסיימו.</Alert>
          )}

          {dash.isLoading ? (
            <Skeleton variant="rounded" height={40} />
          ) : t ? (
            <Box sx={{ p: 1.25, borderRadius: 2, bgcolor: t.notCounted > 0 ? tokens.warningTint : tokens.accentTint }}>
              <Typography variant="body2">
                נספרו <b>{num(t.counted)}</b> מתוך <b>{num(t.expected)}</b> פריטים עם יתרה
                {t.notCounted > 0 && (
                  <>
                    {' '}
                    · <b>{num(t.notCounted)}</b> לא נספרו
                  </>
                )}
              </Typography>
              {t.notCounted > 0 && (
                <Typography variant="body2" sx={{ mt: 0.5 }}>
                  פריטים שלא נספרו לא יאופסו ב-SAP. הם יופיעו בבדיקה כ״טרם נספר״.
                </Typography>
              )}
            </Box>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel} disabled={pending}>
          להמשיך לספור
        </Button>
        <Button variant="contained" color={allClear ? 'primary' : 'warning'} onClick={onConfirm} disabled={pending}>
          {allClear ? 'סיום ספירה' : 'לסיים בכל זאת'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
