import { useState, type FormEvent } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  MenuItem,
  Paper,
  Skeleton,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Role, type User } from '../api/client';
import { tokens } from '../theme/theme';
import { Section } from './round/OverviewTab';

export function UsersPage({ me }: { me: User }) {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<{ users: User[] }>('/api/users').then((r) => r.users) });
  const [form, setForm] = useState({ username: '', displayName: '', role: 'counter' as Role, pin: '' });
  // promote: a counter becoming a manager gets a new 6-8 digit PIN in the same step (server rule, 19.12)
  const [pinFor, setPinFor] = useState<{ id: number; pin: string; promote?: boolean } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () => api.post<{ user: User }>('/api/users', form),
    onSuccess: ({ user }) => {
      setFlash(`המשתמש ${user.displayName} נוצר. שם משתמש: ${user.username}`);
      setForm({ username: '', displayName: '', role: 'counter', pin: '' });
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
  const update = useMutation({
    mutationFn: (v: { id: number; body: Partial<{ active: boolean; role: Role; pin: string }> }) => api.patch(`/api/users/${v.id}`, v.body),
    onSuccess: (_, v) => {
      if (v.body.role === 'manager' && v.body.pin) setFlash('המשתמש מונה למנהל עם קוד חדש. ההתחברויות הקיימות שלו נותקו.');
      else if (v.body.pin) setFlash('הקוד עודכן. ההתחברויות הקיימות של המשתמש נותקו.');
      setPinFor(null);
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });

  const change = (v: { id: number; body: Partial<{ active: boolean; role: Role; pin: string }> }) => {
    create.reset();
    update.mutate(v);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setFlash(null);
    update.reset(); // an old error must not stay next to a new result (screens review 19.12)
    create.mutate();
  };
  const err = create.error ?? update.error;
  // Izik 19.12: only his admin user and Moti manage users. The SAP-authorised user's PIN is changed only by her
  // (own PIN screen) or on the server; another user admin's PIN is not changed from here either.
  const admin = me.canManageUsers;
  const canAdd = admin || !!me.canAddCounters;
  const locked = (u: User) => !admin || u.id === me.id || u.canPostSap || (u.canManageUsers && u.id !== me.id);

  return (
    <Stack spacing={2.5}>
      <Typography variant="h1">משתמשים</Typography>
      {flash && <Alert severity="success" onClose={() => setFlash(null)}>{flash}</Alert>}
      {err && <Alert severity="error">{err instanceof ApiError ? err.message : 'הפעולה נכשלה'}</Alert>}

      {!admin && <Alert severity="info">{canAdd ? 'אפשר להוסיף כאן סופרים. רק איציק ומוטי מוסיפים מנהלים ומשנים קודים.' : 'רק איציק ומוטי מוסיפים משתמשים ומשנים קודים.'} את הקוד שלך מחליפים בלחיצה על השם שלך למעלה.</Alert>}
      <Box sx={{ display: 'grid', gap: 2.5, gridTemplateColumns: { xs: '1fr', lg: canAdd ? '360px minmax(0,1fr)' : '1fr' }, alignItems: 'start' }}>
        {canAdd && (
        <Section title={admin ? 'משתמש חדש' : 'סופר חדש'}>
          <Stack component="form" spacing={2} sx={{ p: 2 }} onSubmit={submit}>
            <TextField label="שם לתצוגה" required value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
            <TextField
              label="שם משתמש (באנגלית)"
              required
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value.replace(/\s/g, '') })}
              inputProps={{ dir: 'ltr', autoCapitalize: 'none' }}
              helperText="לדוגמה: yossi"
            />
            <TextField select label="תפקיד" value={form.role} disabled={!admin} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
              <MenuItem value="counter">סופר</MenuItem>
              <MenuItem value="manager">מנהל</MenuItem>
            </TextField>
            <TextField
              label={form.role === 'manager' ? 'קוד אישי (6–8 ספרות)' : 'קוד אישי (4–8 ספרות)'}
              required
              value={form.pin}
              onChange={(e) => setForm({ ...form, pin: e.target.value.replace(/\D/g, '').slice(0, 8) })}
              inputProps={{ inputMode: 'numeric', dir: 'ltr' }}
            />
            <Button type="submit" variant="contained" disabled={create.isPending || form.pin.length < (form.role === 'manager' ? 6 : 4) || !form.username || !form.displayName}>
              יצירת משתמש
            </Button>
          </Stack>
        </Section>
        )}

        <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
          {users.isLoading ? (
            <Skeleton variant="rounded" height={200} />
          ) : (
            <Box sx={{ overflowX: 'auto' }}>
              <Table>
                <TableHead>
                  <TableRow>
                    <TableCell>שם</TableCell>
                    <TableCell>שם משתמש</TableCell>
                    <TableCell>תפקיד</TableCell>
                    <TableCell>פעיל</TableCell>
                    <TableCell>קוד</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(users.data ?? []).map((u) => (
                    <TableRow key={u.id} sx={{ opacity: u.active ? 1 : 0.6 }}>
                      <TableCell sx={{ fontWeight: 600 }}>
                        {u.displayName} {u.id === me.id && <Chip size="small" label="את/ה" sx={{ marginInlineStart: 8, bgcolor: tokens.accentTint, color: tokens.accent }} />}
                      </TableCell>
                      <TableCell>{u.username}</TableCell>
                      <TableCell>
                        <TextField
                          select
                          size="small"
                          value={u.role}
                          disabled={locked(u)}
                          onChange={(e) => {
                            const role = e.target.value as Role;
                            if (role === 'manager' && u.role !== 'manager') setPinFor({ id: u.id, pin: '', promote: true });
                            else change({ id: u.id, body: { role } });
                          }}
                          inputProps={{ 'aria-label': `תפקיד ${u.displayName}` }}
                        >
                          <MenuItem value="counter">סופר</MenuItem>
                          <MenuItem value="manager">מנהל</MenuItem>
                        </TextField>
                      </TableCell>
                      <TableCell>
                        {!admin || u.id === me.id || (u.canManageUsers && u.id !== me.id) ? (
                          // read-only: a disabled switch looked the same on and off (screens review 19.12)
                          <Chip
                            size="small"
                            label={u.active ? 'פעיל' : 'מושבת'}
                            sx={u.active ? { bgcolor: tokens.successTint, color: tokens.success } : { bgcolor: tokens.line, color: tokens.inkMuted }}
                          />
                        ) : (
                          <Switch
                            checked={u.active}
                            onChange={(e) => change({ id: u.id, body: { active: e.target.checked } })}
                            inputProps={{ 'aria-label': `${u.displayName} פעיל` }}
                          />
                        )}
                      </TableCell>
                      <TableCell>
                        {locked(u) && !(pinFor?.promote && pinFor.id === u.id) ? (
                          <Typography variant="body2" sx={{ color: tokens.inkMuted }}>
                            {u.id === me.id ? 'בלחיצה על השם שלך למעלה' : u.canPostSap ? 'רק היא או בשרת' : admin ? 'רק הוא עצמו' : '—'}
                          </Typography>
                        ) : pinFor?.id === u.id ? (
                          <Stack direction="row" spacing={1}>
                            <TextField
                              size="small"
                              placeholder={pinFor.promote ? 'קוד מנהל (6–8)' : 'קוד חדש'}
                              value={pinFor.pin}
                              onChange={(e) => setPinFor({ ...pinFor, pin: e.target.value.replace(/\D/g, '').slice(0, 8) })}
                              inputProps={{ inputMode: 'numeric', dir: 'ltr', 'aria-label': 'קוד חדש' }}
                              sx={{ width: 110 }}
                            />
                            <Button
                              size="small"
                              variant="contained"
                              disabled={update.isPending || pinFor.pin.length < (pinFor.promote || u.role === 'manager' ? 6 : 4)}
                              onClick={() =>
                                change({ id: u.id, body: pinFor.promote ? { role: 'manager', pin: pinFor.pin } : { pin: pinFor.pin } })
                              }
                            >
                              {pinFor.promote ? 'מינוי למנהל' : 'שמירה'}
                            </Button>
                            <Button size="small" onClick={() => setPinFor(null)}>ביטול</Button>
                          </Stack>
                        ) : (
                          <Button size="small" onClick={() => setPinFor({ id: u.id, pin: '' })}>
                            החלפת קוד
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
          )}
        </Paper>
      </Box>
    </Stack>
  );
}
