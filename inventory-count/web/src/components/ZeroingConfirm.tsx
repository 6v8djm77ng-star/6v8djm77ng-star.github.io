import { useState } from 'react';
import { Alert, Box, Button, Checkbox, Collapse, FormControlLabel, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { num } from '../format';
import { tokens } from '../theme/theme';

export interface ZeroedItem {
  warehouse: string;
  itemCode: string;
  itemName: string;
  sapQty: number;
}

/**
 * Uncounted items with SAP stock are sent at quantity 0 (decision 02/12).
 * The user must explicitly confirm the zeroing, separately from the general confirmation.
 */
export function ZeroingConfirm({
  count,
  units,
  items,
  checked,
  onChange,
}: {
  count: number;
  units?: number;
  items?: ZeroedItem[];
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  if (count <= 0) return null;
  return (
    <Alert severity="warning" icon={false} sx={{ '& .MuiAlert-message': { width: '100%' } }}>
      <Stack spacing={1}>
        <Typography sx={{ fontWeight: 600 }}>
          {num(count)} פריטים עם יתרה ב-SAP לא נספרו. הם יישלחו למסמך בכמות 0
          {units != null ? ` (סה״כ ${num(units)} יח׳ יאופסו)` : ''}.
        </Typography>
        {items && items.length > 0 && (
          <Box>
            <Button size="small" onClick={() => setOpen((o) => !o)}>
              {open ? 'הסתרת הרשימה' : 'הצגת הפריטים שיאופסו'}
            </Button>
            <Collapse in={open} unmountOnExit>
              <Box sx={{ maxHeight: 320, overflow: 'auto', mt: 1, border: `1px solid ${tokens.line}`, borderRadius: 2, bgcolor: 'background.paper' }}>
                <Table size="small" stickyHeader>
                  <TableHead>
                    <TableRow>
                      <TableCell>מחסן</TableCell>
                      <TableCell>מק״ט</TableCell>
                      <TableCell>תיאור</TableCell>
                      <TableCell align="left">יתרת SAP</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {items.map((z) => (
                      <TableRow key={`${z.warehouse}-${z.itemCode}`}>
                        <TableCell>{z.warehouse}</TableCell>
                        <TableCell><bdi>{z.itemCode}</bdi></TableCell>
                        <TableCell>{z.itemName}</TableCell>
                        <TableCell align="left">{num(z.sapQty)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
              {items.length < count && (
                <Typography variant="body2" sx={{ mt: 0.5 }}>
                  מוצגים {num(items.length)} מתוך {num(count)}. הרשימה המלאה בדוח Excel.
                </Typography>
              )}
            </Collapse>
          </Box>
        )}
        <FormControlLabel
          control={<Checkbox checked={checked} onChange={(e) => onChange(e.target.checked)} />}
          label={`אני מאשר לאפס ב-SAP ${num(count)} פריטים שלא נספרו`}
        />
      </Stack>
    </Alert>
  );
}
