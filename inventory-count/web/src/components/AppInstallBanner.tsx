import { useState } from 'react';
import { Alert, AlertTitle, Box, Button, Collapse, IconButton } from '@mui/material';
import CloseRounded from '@mui/icons-material/CloseRounded';
import { useQuery } from '@tanstack/react-query';

type AppVersion = { versionName: string; versionCode: number; file: string };

/** The Android app adds "OIGCount/<version>" to its user agent (MainActivity). */
const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
const inAppVersion = /OIGCount\/([\d.]+)/.exec(ua)?.[1] ?? null;
const onAndroid = /Android/i.test(ua);
const DISMISS_KEY = 'app-install-hint-dismissed';

const newer = (a: string, b: string) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
};

/**
 * Self-service install and update of the tablet app (Izik 27.12): no links by mail.
 * - Android browser: offers to download and install the app from this server.
 * - Inside an older app: offers the update. The download lands in the tablet's notifications; tapping it installs.
 * Shows nothing on a computer or on an up-to-date app.
 */
export function AppInstallBanner() {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISS_KEY) === '1');
  const [steps, setSteps] = useState(false);
  const show = onAndroid && !(inAppVersion === null && dismissed);
  const q = useQuery({
    queryKey: ['app-version'],
    queryFn: async () => {
      const r = await fetch('/app/version.json', { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      return (await r.json()) as AppVersion;
    },
    enabled: show,
    staleTime: 30 * 60_000,
    retry: false,
  });
  const v = q.data;
  if (!show || !v) return null;

  if (inAppVersion !== null) {
    if (!newer(v.versionName, inAppVersion)) return null;
    // From 1.2 the app downloads the update itself and opens the installer.
    const selfInstall = !newer('1.2', inAppVersion);
    return (
      <Alert
        severity="warning"
        sx={{ mb: 2 }}
        action={
          <Button color="inherit" variant="outlined" size="small" href={v.file}>
            עדכון
          </Button>
        }
      >
        <AlertTitle>יש גרסה חדשה של האפליקציה ({v.versionName})</AlertTitle>
        {selfInstall
          ? 'לוחצים "עדכון", ואחרי כמה שניות לוחצים "עדכן" במסך שנפתח. הספירות לא נפגעות.'
          : 'לוחצים "עדכון". כשההורדה מסתיימת, פותחים אותה מההתראות למעלה (או מ"הקבצים שלי" ← הורדות) ולוחצים "עדכן". הספירות לא נפגעות.'}
      </Alert>
    );
  }

  const close = () => {
    localStorage.setItem(DISMISS_KEY, '1');
    setDismissed(true);
  };
  return (
    <Alert
      severity="info"
      sx={{ mb: 2 }}
      action={
        <IconButton size="small" color="inherit" aria-label="לא עכשיו" onClick={close}>
          <CloseRounded fontSize="small" />
        </IconButton>
      }
    >
      <AlertTitle>אפליקציית ספירה לטאבלט</AlertTitle>
      מסך מלא, סריקה במצלמה, ומסך ברור כשאין חיבור.
      <Box sx={{ mt: 1, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <Button variant="contained" size="small" href={v.file} download>
          הורדה והתקנה
        </Button>
        <Button size="small" color="inherit" onClick={() => setSteps((s) => !s)}>
          {steps ? 'הסתרת ההוראות' : 'איך מתקינים?'}
        </Button>
      </Box>
      <Collapse in={steps}>
        <Box component="ol" sx={{ m: 0, mt: 1, pr: 2.5 }}>
          <li>אם בטאבלט מופעל "חוסם אוטומטי": הגדרות ← אבטחה ופרטיות ← חוסם אוטומטי ← כבוי.</li>
          <li>לוחצים "הורדה והתקנה". אם Chrome מזהיר, לוחצים "הורד בכל זאת".</li>
          <li>כשההורדה מסתיימת, לוחצים "פתח". אם אנדרואיד מבקש, מאשרים התקנה מהמקור הזה.</li>
          <li>לוחצים "התקן". אם מופיעה אזהרה של Play Protect: "פרטים נוספים" ← "התקן בכל זאת".</li>
          <li>במסך הבית מופיע "ספירת מלאי". מעכשיו נכנסים רק דרכו.</li>
        </Box>
      </Collapse>
    </Alert>
  );
}
