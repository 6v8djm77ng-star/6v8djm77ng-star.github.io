import http from 'node:http';
import https from 'node:https';

/** A label printer the lab engine allows (key on the wire, Hebrew label on screen; the Windows name stays in the engine). */
export interface LabelPrinterChoice {
  key: string;
  label: string;
}

/** Prints the lab's refurbishment label for a T/M/B number. The lab engine builds the label from SAP. */
export interface LabelPrinter {
  print(sn: string, printerKey?: string): Promise<LabelPrintResult>;
  printers(): Promise<LabelPrinterChoice[]>;
}

export type LabelPrintResult =
  | { ok: true; printed: boolean }
  | { ok: false; reason: 'not_found' | 'rate_limited' | 'refused' | 'bad_printer' | 'unavailable'; message: string };

/** An engine without the printers route prints only on its default printer (the lab). */
export const DEFAULT_PRINTERS: LabelPrinterChoice[] = [{ key: 'lab', label: 'מעבדה' }];

/**
 * Calls the lab engine (lab-refurb) with a PRINT-ONLY token: POST /api/reprint/:sn[?printer=key] and
 * GET /api/reprint-printers. The token only allows reprinting; it is NOT the engine's write secret.
 */
// 60 s: the engine answers when the printer is done, or after its own 45 s wait with "still in the queue".
export function httpLabelPrinter(baseUrl: string, token: string, timeoutMs = 60000): LabelPrinter {
  const base = new URL(baseUrl);
  const lib = base.protocol === 'https:' ? https : http;
  const call = (method: 'GET' | 'POST', path: string) =>
    new Promise<{ status: number; data: Record<string, unknown> }>((resolve, reject) => {
      const req = lib.request(
        new URL(path, base),
        { method, timeout: timeoutMs, headers: { 'x-reprint-token': token, ...(method === 'POST' ? { 'content-length': 0 } : {}) } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            let data: Record<string, unknown> = {};
            try { data = JSON.parse(body); } catch { /* not JSON */ }
            resolve({ status: res.statusCode ?? 0, data });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });

  return {
    async print(sn, printerKey) {
      // copies=1: a counter's tap gives ONE sticker; the engine's LABEL_COPIES=2 (product + carton) stays for the lab.
      const q = `?copies=1${printerKey ? `&printer=${encodeURIComponent(printerKey)}` : ''}`;
      let r: { status: number; data: Record<string, unknown> };
      try {
        r = await call('POST', `/api/reprint/${encodeURIComponent(sn)}${q}`);
      } catch {
        return { ok: false, reason: 'unavailable', message: 'מנוע המעבדה לא זמין כרגע. לא הודפס.' };
      }
      const s = r.status;
      const err = typeof r.data.error === 'string' ? r.data.error.slice(0, 160) : '';
      if (s >= 200 && s < 300) return { ok: true, printed: r.data.printed !== false };
      if (s === 404) return { ok: false, reason: 'not_found', message: 'המס״ד לא נמצא ב-SAP. לא הודפס.' };
      if (s === 429) return { ok: false, reason: 'rate_limited', message: 'יותר מדי הדפסות. נסו שוב בעוד דקה.' };
      if (s === 400 && /printer/i.test(err)) return { ok: false, reason: 'bad_printer', message: 'המדפסת שנבחרה לא מאושרת במנוע המעבדה. לא הודפס.' };
      if (s === 401 || s === 403) return { ok: false, reason: 'refused', message: 'מנוע המעבדה סירב להדפסה (הרשאה). פנו לאיציק.' };
      return { ok: false, reason: 'unavailable', message: `מדפסת המעבדה החזירה שגיאה${err ? `: ${err}` : ''}` };
    },
    async printers() {
      try {
        const r = await call('GET', '/api/reprint-printers');
        const list = Array.isArray(r.data.printers) ? (r.data.printers as LabelPrinterChoice[]) : [];
        const ok = list.filter((p) => p && /^[a-z0-9_-]{1,20}$/.test(String(p.key)) && typeof p.label === 'string');
        return r.status === 200 && ok.length ? ok.map((p) => ({ key: p.key, label: p.label.slice(0, 40) })) : DEFAULT_PRINTERS;
      } catch {
        return DEFAULT_PRINTERS;
      }
    },
  };
}
