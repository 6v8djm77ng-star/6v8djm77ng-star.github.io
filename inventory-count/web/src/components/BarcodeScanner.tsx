import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Box, Button, Dialog, IconButton, Stack, Typography } from '@mui/material';
import CloseRounded from '@mui/icons-material/CloseRounded';
import FlashlightOnRounded from '@mui/icons-material/FlashlightOnRounded';
import FlashlightOffRounded from '@mui/icons-material/FlashlightOffRounded';

type Controls = { stop: () => void };

/** Live camera scanning needs a secure context (HTTPS or localhost). Over plain HTTP we fall back to a photo. */
export const canScanLive = () => window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code', 'data_matrix'];

type NativeDetector = { detect: (src: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type NativeDetectorCtor = {
  new (opts: { formats: string[] }): NativeDetector;
  getSupportedFormats?: () => Promise<string[]>;
};

/** Chrome on Android ships a native (ML Kit) detector: much faster and more accurate than ZXing in JS. */
async function nativeDetector(): Promise<NativeDetector | null> {
  const Ctor = (window as unknown as { BarcodeDetector?: NativeDetectorCtor }).BarcodeDetector;
  if (!Ctor) return null;
  try {
    const supported = (await Ctor.getSupportedFormats?.()) ?? FORMATS;
    const formats = FORMATS.filter((f) => supported.includes(f));
    return formats.length ? new Ctor({ formats }) : null;
  } catch {
    return null;
  }
}

async function zxingReader() {
  // Loaded on demand so the scanner does not weigh on the first page load.
  const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
    import('@zxing/browser'),
    import('@zxing/library'),
  ]);
  const hints = new Map<number, unknown>([
    [DecodeHintType.TRY_HARDER, true],
    [
      DecodeHintType.POSSIBLE_FORMATS,
      [
        BarcodeFormat.EAN_13,
        BarcodeFormat.EAN_8,
        BarcodeFormat.UPC_A,
        BarcodeFormat.UPC_E,
        BarcodeFormat.CODE_128,
        BarcodeFormat.CODE_39,
        BarcodeFormat.ITF,
        BarcodeFormat.QR_CODE,
        BarcodeFormat.DATA_MATRIX,
      ],
    ],
  ]);
  return new BrowserMultiFormatReader(hints as never, { delayBetweenScanAttempts: 80, delayBetweenScanSuccess: 300 });
}

/** Rear camera at a resolution where small 1D barcodes are readable (the browser default is often 640×480). */
async function openCamera() {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
}

type CameraCaps = { torch?: boolean; focusMode?: string[] };
type TorchTrack = MediaStreamTrack;

/** Full-screen live scanner (secure context only). Closes on the first reliable read. */
/**
 * `continuous` (17.12, Moti item 7): the camera stays open and every new code is passed on; the same code again within
 * REPEAT_MS is ignored (the frame keeps seeing the label it just read). `status` is shown over the picture.
 */
const REPEAT_MS = 3000;
export function LiveScanner({
  open,
  onClose,
  onResult,
  continuous = false,
  status,
}: {
  open: boolean;
  onClose: () => void;
  onResult: (code: string) => void;
  continuous?: boolean;
  status?: ReactNode;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  // The latest callback, without restarting the camera when the parent re-renders (continuous mode re-renders per code).
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const trackRef = useRef<TorchTrack | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  useEffect(() => {
    if (!open) return;
    let done = false;
    let stream: MediaStream | null = null;
    let controls: Controls | null = null;
    let timer = 0;
    setError(null);
    setTorchAvailable(false);
    setTorchOn(false);

    const seen = new Map<string, number>();
    const finish = (code: string) => {
      if (done) return;
      const c = code.trim();
      if (continuous) {
        const now = Date.now();
        const at = seen.get(c);
        seen.set(c, now);
        if (at !== undefined && now - at < REPEAT_MS) return;
      } else {
        done = true;
      }
      navigator.vibrate?.(60);
      onResultRef.current(c);
    };

    (async () => {
      try {
        stream = await openCamera();
        if (done || !videoRef.current) return;
        const track = stream.getVideoTracks()[0] as TorchTrack | undefined;
        trackRef.current = track ?? null;
        const caps = track?.getCapabilities?.() as CameraCaps | undefined;
        if (caps?.focusMode?.includes('continuous')) {
          await track!.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => undefined);
        }
        setTorchAvailable(!!caps?.torch);

        const video = videoRef.current;
        video.srcObject = stream;
        await video.play().catch(() => undefined);

        const native = await nativeDetector();
        if (native) {
          const tick = async () => {
            if (done) return;
            try {
              if (video.readyState >= 2) {
                const codes = await native.detect(video);
                const hit = codes.find((c) => c.rawValue?.trim());
                if (hit) finish(hit.rawValue);
                if (done) return;
              }
            } catch {
              /* a frame that could not be read: keep scanning */
            }
            timer = window.setTimeout(tick, 90);
          };
          void tick();
          return;
        }

        // ZXing fallback: a 1D code must read the same twice in a row, so a partial read is not accepted.
        const reader = await zxingReader();
        if (done) return;
        let last = '';
        controls = await reader.decodeFromStream(stream, video, (result) => {
          if (!result || done) return;
          const text = result.getText().trim();
          const is2D = /QR_CODE|DATA_MATRIX/.test(String(result.getBarcodeFormat?.() ?? ''));
          if (is2D || text === last) {
            finish(text);
            last = '';
          } else last = text;
        });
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
      window.clearTimeout(timer);
      controls?.stop();
      stream?.getTracks().forEach((t) => t.stop());
      trackRef.current = null;
    };
  }, [open, continuous]);

  const toggleTorch = async () => {
    const next = !torchOn;
    try {
      await trackRef.current?.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      setTorchAvailable(false);
    }
  };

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
          <Typography sx={{ color: '#fff', fontWeight: 600, flex: 1 }}>כוונו את הברקוד לתוך המסגרת, במרחק 10–20 ס״מ</Typography>
          {torchAvailable && (
            <IconButton
              aria-label={torchOn ? 'כיבוי פנס' : 'הדלקת פנס'}
              onClick={() => void toggleTorch()}
              sx={{ color: torchOn ? '#FFD54F' : '#fff', bgcolor: 'rgba(0,0,0,0.4)', mr: 1 }}
            >
              {torchOn ? <FlashlightOffRounded /> : <FlashlightOnRounded />}
            </IconButton>
          )}
          <IconButton aria-label="סגירת הסורק" onClick={onClose} sx={{ color: '#fff', bgcolor: 'rgba(0,0,0,0.4)' }}>
            <CloseRounded />
          </IconButton>
        </Stack>
        {status && !error && (
          <Box sx={{ position: 'absolute', bottom: 24, insetInline: 16 }} role="status" aria-live="polite">
            {status}
          </Box>
        )}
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
export { decodeBarcodeFromPhoto } from './photoDecode';

