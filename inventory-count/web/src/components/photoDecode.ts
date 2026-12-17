/**
 * Barcode from a phone photo (plain-HTTP fallback, Moti 17/12).
 *
 * A full-resolution photo (12 MP+) with a small barcode in it is a poor input for ZXing:
 * decoding the original often fails. We decode a few prepared variants instead:
 * downscaled, centre-cropped, a horizontal band, and rotated 90° — first hit wins.
 */
import type { BrowserMultiFormatReader } from '@zxing/browser';

let readerPromise: Promise<BrowserMultiFormatReader> | null = null;

function photoReader() {
  readerPromise ??= (async () => {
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
    return new BrowserMultiFormatReader(hints as never);
  })();
  return readerPromise;
}

/** Region of the photo as fractions (0..1) of its width/height. */
interface Variant {
  maxSide: number;
  x: number;
  y: number;
  w: number;
  h: number;
  rotate?: boolean;
}

const FULL = { x: 0, y: 0, w: 1, h: 1 };
const CENTER = { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
const BAND = { x: 0, y: 0.25, w: 1, h: 0.5 };

export const PHOTO_VARIANTS: Variant[] = [
  { maxSide: 1600, ...FULL },
  { maxSide: 1280, ...CENTER },
  { maxSide: 1600, ...BAND },
  { maxSide: 1024, ...FULL },
  { maxSide: 2400, ...FULL },
  { maxSide: 1280, ...FULL, rotate: true },
  { maxSide: 1280, ...CENTER, rotate: true },
];

function draw(src: ImageBitmap, v: Variant): HTMLCanvasElement {
  const sx = src.width * v.x;
  const sy = src.height * v.y;
  const sw = src.width * v.w;
  const sh = src.height * v.h;
  const k = Math.min(1, v.maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  const c = document.createElement('canvas');
  c.width = v.rotate ? h : w;
  c.height = v.rotate ? w : h;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  if (v.rotate) {
    g.translate(h, 0);
    g.rotate(Math.PI / 2);
  }
  g.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  return c;
}

export async function decodeBarcodeFromPhoto(file: Blob): Promise<string> {
  const reader = await photoReader();
  // Respect the phone's EXIF rotation so the barcode lines are where the user aimed them.
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
  try {
    for (const v of PHOTO_VARIANTS) {
      try {
        return reader.decodeFromCanvas(draw(bmp, v)).getText();
      } catch {
        // not found in this variant: try the next one
      }
    }
  } finally {
    bmp.close();
  }
  throw new Error('לא זוהה ברקוד בתמונה. צלמו שוב מקרוב (הברקוד ימלא את רוב התמונה), ישר ובאור טוב.');
}
