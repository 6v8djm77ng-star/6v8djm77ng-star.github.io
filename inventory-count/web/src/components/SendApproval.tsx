import { useState } from 'react';
import { Alert, Box, Button, Checkbox, FormControlLabel, Stack } from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import { dateTime } from '../format';
import { useMe } from '../hooks';

/**
 * Izik 31.12: counts were sent to SAP before he had checked them. An approver (SAP_APPROVERS on the server) allows each
 * round or consolidation; until then the send button of the SAP user stays closed, and the server refuses the send.
 */
export function SendApproval({
  url,
  approvedAt,
  approvedBy,
  ready,
  onDone,
}: {
  url: string;
  approvedAt: string | null;
  approvedBy: string | null;
  /** nothing is left to fix (no negative quantities, no undecided items) */
  ready: boolean;
  onDone: () => void;
}) {
  const me = useMe();
  const [checked, setChecked] = useState(false);
  const save = useMutation({
    mutationFn: (approved: boolean) => api.post(url, { approved }),
    onSuccess: () => {
      setChecked(false);
      onDone();
    },
  });
  const error = save.error && <Alert severity="error">{save.error instanceof ApiError ? save.error.message : 'השמירה נכשלה'}</Alert>;

  if (approvedAt) {
    return (
      <Stack spacing={1}>
        <Alert
          severity="success"
          action={
            me?.canApproveSap && (
              <Button color="inherit" size="small" onClick={() => save.mutate(false)} disabled={save.isPending}>
                ביטול האישור
              </Button>
            )
          }
        >
          מאושר להעברה ל-SAP · {approvedBy ?? ''} · {dateTime(approvedAt)}
        </Alert>
        {error}
      </Stack>
    );
  }
  if (!me?.canApproveSap) {
    return <Alert severity="warning">ממתין לאישור העברה ל-SAP. אי אפשר לשלוח לפני שמאשר השידור בודק ומאשר כאן.</Alert>;
  }
  return (
    <Stack spacing={1}>
      <FormControlLabel
        control={<Checkbox checked={checked} onChange={(e) => setChecked(e.target.checked)} disabled={!ready} />}
        label="בדקתי את ההפרשים ואת הפריטים שלא נספרו, ואני מאשר להעביר ל-SAP"
      />
      {error}
      <Box>
        <Button variant="contained" onClick={() => save.mutate(true)} disabled={!checked || !ready || save.isPending}>
          אישור להעברה ל-SAP
        </Button>
      </Box>
    </Stack>
  );
}
