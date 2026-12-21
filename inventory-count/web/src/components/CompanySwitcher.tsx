import { useState } from 'react';
import { Box, Button, ListItemIcon, ListItemText, Menu, MenuItem, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import CheckRounded from '@mui/icons-material/CheckRounded';
import ExpandMoreRounded from '@mui/icons-material/ExpandMoreRounded';
import { api, type CompanyLink } from '../api/client';
import { useHealth } from '../hooks';
import { tokens } from '../theme/theme';

/** The first company keeps the app accent; the others get a distinct hue. */
export function companyColors(index: number) {
  return index <= 0 ? { fg: tokens.accent, bg: tokens.accentTint } : { fg: tokens.company2, bg: tokens.company2Tint };
}

/** Same instance can be reached over Tailscale (https) or the office LAN (http): stay on the way the user came in. */
export function pickUrl(urls: string[], loc: Pick<Location, 'hostname' | 'protocol'> = window.location) {
  const host = loc.hostname.toLowerCase();
  const sameHost = urls.find((u) => new URL(u).hostname.toLowerCase() === host);
  if (sameHost) return sameHost;
  return urls.find((u) => new URL(u).protocol === loc.protocol) ?? urls[0];
}

function useCompanies() {
  const h = useHealth();
  const companies = h?.companies ?? [];
  const current = companies.findIndex((c) => c.key === h?.companyKey);
  return { name: h?.companyName ?? null, companies, current, canSwitch: companies.length > 1 && current >= 0 };
}

/**
 * Logged in: ask this server for a one-minute pass to the other company, so the user is not asked to log in again
 * (Izik 21/12). The pass travels after '#', which the browser never sends to a server or a proxy log.
 * Not logged in, or the pass is refused: just open the other company's login screen.
 */
async function go(c: CompanyLink, loggedIn: boolean) {
  const url = pickUrl(c.urls) + '/';
  let token: string | null = null;
  if (loggedIn) {
    try {
      token = (await api.post<{ token: string | null }>('/api/auth/handoff', { to: c.key })).token;
    } catch {
      token = null;
    }
  }
  window.location.assign(token ? `${url}#sso=${token}` : url);
}

/** Header: the company chip; with more than one company it opens a menu to switch. */
export function CompanySwitcher() {
  const { name, companies, current, canSwitch } = useCompanies();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!name) return null;
  const col = companyColors(current);
  const chipSx = { px: 1, py: 0.25, minHeight: 0, borderRadius: 1, bgcolor: col.bg, color: col.fg, fontWeight: 700, fontSize: '0.85rem', whiteSpace: 'nowrap' } as const;
  if (!canSwitch) return <Typography sx={chipSx}>{name}</Typography>;
  return (
    <>
      <Button
        onClick={(e) => setAnchor(e.currentTarget)}
        endIcon={<ExpandMoreRounded />}
        aria-haspopup="menu"
        aria-label={`חברה: ${name}. החלפת חברה`}
        sx={{ ...chipSx, '&:hover': { bgcolor: col.bg, filter: 'brightness(0.96)' }, '& .MuiButton-endIcon': { mr: 0.25, ml: -0.5 } }}
      >
        {name}
      </Button>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {companies.map((c, i) => (
          <MenuItem key={c.key} selected={i === current} onClick={() => (i === current ? setAnchor(null) : void go(c, true))}>
            <ListItemIcon>{i === current ? <CheckRounded fontSize="small" /> : <Box sx={{ width: 20 }} />}</ListItemIcon>
            <ListItemText primary={c.label} primaryTypographyProps={{ fontWeight: 600, color: companyColors(i).fg }} />
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

/** Login screen: pick the company before signing in. */
export function CompanyPicker() {
  const { name, companies, current, canSwitch } = useCompanies();
  if (!name) return null;
  if (!canSwitch) return <Typography sx={{ fontWeight: 700, fontSize: '1.1rem', color: tokens.accent }}>{name}</Typography>;
  return (
    <ToggleButtonGroup
      exclusive
      fullWidth
      value={companies[current].key}
      onChange={(_e, key: string | null) => {
        const c = companies.find((x) => x.key === key);
        if (c && key !== companies[current].key) void go(c, false);
      }}
      aria-label="חברה"
      size="small"
    >
      {companies.map((c, i) => (
        <ToggleButton
          key={c.key}
          value={c.key}
          sx={{ fontWeight: 700, '&.Mui-selected, &.Mui-selected:hover': { bgcolor: companyColors(i).bg, color: companyColors(i).fg } }}
        >
          {c.label}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
