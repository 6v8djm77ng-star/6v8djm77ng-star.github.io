import { Alert, Box, Chip, Link, Paper, Stack, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import type { ConsolidatedException } from '../api/client';
import { num } from '../format';

/** Exception items of all the consolidated rounds (Shay 30.12). They are not in the SAP document, so they are shown apart. */
export function ConsolidatedExceptions({ items }: { items: ConsolidatedException[] }) {
  return (
    <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
      <Stack spacing={1.5} sx={{ p: 2 }}>
        <Typography variant="h4">פריטים חריגים בסבבים ({num(items.length)})</Typography>
        {items.length === 0 ? (
          <Typography variant="body2">לא דווחו פריטים חריגים בסבבים של הריכוז.</Typography>
        ) : (
          <Alert severity="warning">הפריטים האלה לא נכנסים למסמך הספירה ב-SAP. יש לטפל בהם ידנית. הם מופיעים גם באקסל, בגיליון נפרד.</Alert>
        )}
      </Stack>
      <Stack divider={<Box sx={{ borderTop: 1, borderColor: 'divider' }} />}>
        {items.map((e) => (
          <Box key={e.id} sx={{ px: 2, py: 1.5 }}>
            <Stack direction="row" spacing={1.5} alignItems="flex-start">
              <Typography sx={{ flex: 1, fontWeight: 700, overflowWrap: 'anywhere' }}>{e.description}</Typography>
              <Typography sx={{ whiteSpace: 'nowrap' }}>
                כמות: <b>{num(e.qty)}</b>
              </Typography>
              <Chip
                size="small"
                label={e.reviewStatus === 'resolved' ? 'נבדק' : 'ממתין'}
                color={e.reviewStatus === 'resolved' ? 'success' : 'warning'}
              />
            </Stack>
            {/* each value is its own box, so codes and numbers keep their order in right-to-left text */}
            <Stack
              direction="row"
              flexWrap="wrap"
              useFlexGap
              sx={{ mt: 0.5, columnGap: 2, rowGap: 0.5, fontSize: '0.9rem', color: 'text.secondary' }}
            >
              <span>מחסן {e.warehouse}</span>
              <Link component={RouterLink} to={`/rounds/${e.roundId}/exceptions`}>
                סבב {e.roundId}
              </Link>
              <span>{e.userName}</span>
              {e.serial && (
                <span>
                  מס״ד: <bdi>{e.serial}</bdi>
                </span>
              )}
              {e.code && (
                <span>
                  קוד: <bdi>{e.code}</bdi>
                </span>
              )}
              {e.barcode && (
                <span>
                  ברקוד: <bdi>{e.barcode}</bdi>
                </span>
              )}
              {e.sapItemCode && (
                <span>
                  מק״ט ב-SAP: <bdi>{e.sapItemCode}</bdi>
                </span>
              )}
            </Stack>
            {e.notes && (
              <Typography variant="body2" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
                הערה: {e.notes}
              </Typography>
            )}
            {e.reviewNote && (
              <Typography variant="body2" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
                ממצא הבדיקה: {e.reviewNote}
              </Typography>
            )}
          </Box>
        ))}
      </Stack>
    </Paper>
  );
}
