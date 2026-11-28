import { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, Dialog, IconButton, Stack, Typography } from '@mui/material';
import CloseRounded from '@mui/icons-material/CloseRounded';

type Controls = { stop: () => void };

/** Live camera scanning needs a secure context (HTTPS or localhost). Over plain HTTP we fall back to a photo. */
export const canScanLive = () => window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

async function loadReader() {
  // Loaded on demand so the scanner does not weigh on the first page load.
  const { BrowserMultiFormatReader } = await import('@zxing/browser');
  return new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 600 });
}

/** Full-screen live scanner (secure context only). Closes on the first barcode read. */
export function LiveScanner({ open, onClose, onResult }: { open: boolean; onClose: () => void; onResult: (code: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let controls: Controls | null = null;
    let done = false;
    setError(null);
    (async () => {
      try {
        const reader = await loadReader();
        if (done || !videoRef.current) return;
        controls = await reader.decodeFromConstraints(
          { video: { facingMode: { ideal: 'environment' } }, audio: false },
          videoRef.current,
          (result) => {
            if (result && !done) {
              done = true;
              controls?.stop();
              navigator.vibrate?.(60);
              onResult(result.getText());
            }
          },
        );
        if (done) controls.stop();
      } catch (e) {
        const name = (e as { name?: string }).name;
        setError(
          name === 'NotAllowedError'
            ? 'אין הרשאה למצלמה. יש לאשר גישה למצלמה בהגדרות הדפדפן.'
            : 'לא הצלחנו להפעיל את המצלמה. אפשר להקליד את המק״ט ידנית.',
        );
      }
    })();
    return () => {
      done = true;
      controls?.stop();
    };
  }, [open, onResult]);

  return (
    <Dialog fullScreen open={open} onClose={onClose} PaperProps={{ sx: { bgcolor: '#000' } }}>
      <Box sx={{ position: 'relative', flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Box component="video" ref={videoRef} muted playsInline sx={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        {/* aiming frame */}
        <Box
          aria-hidden
          sx={{
            position: 'absolute',
            width: 'min(80vw, 420px)',
            height: 'min(32vw, 170px)',
            border: '3px solid rgba(255,255,255,0.9)',
            borderRadius: 3,
            boxShadow: '0 0 0 100vmax rgba(0,0,0,0.45)',
          }}
        />
        <Stack sx={{ position: 'absolute', top: 0, insetInline: 0, p: 2 }} direction="row" alignItems="center">
          <Typography sx={{ color: '#fff', fontWeight: 600, flex: 1 }}>כוונו את הברקוד לתוך המסגרת</Typography>
          <IconButton aria-label="סגירת הסורק" onClick={onClose} sx={{ color: '#fff', bgcolor: 'rgba(0,0,0,0.4)' }}>
            <CloseRounded />
          </IconButton>
        </Stack>
        {error && (
          <Stack spacing={1.5} sx={{ position: 'absolute', bottom: 24, insetInline: 16 }}>
            <Alert severity="error">{error}</Alert>
            <Button variant="contained" onClick={onClose}>
              חזרה
            </Button>
          </Stack>
        )}
      </Box>
    </Dialog>
  );
}

/** Fallback for plain HTTP: open the camera app, take a photo, decode the barcode from it. */
export async function decodeBarcodeFromPhoto(file: File): Promise<string> {
  const reader = await loadReader();
  const url = URL.createObjectURL(file);
  try {
    const result = await reader.decodeFromImageUrl(url);
    return result.getText();
  } catch {
    throw new Error('לא זוהה ברקוד בתמונה. צלמו שוב מקרוב, ישר ובאור טוב.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

