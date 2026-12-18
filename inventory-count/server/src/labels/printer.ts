import http from 'node:http';
import https from 'node:https';

/** Prints the lab's refurbishment label for a T/M/B number. The lab engine builds the label from SAP. */
export interface LabelPrinter {
  print(sn: string): Promise<LabelPrintResult>;
}

export type LabelPrintResult =
  | { ok: true; printed: boolean }
  | { ok: false; reason: 'not_found' | 'rate_limited' | 'refused' | 'unavailable'; message: string };

/**
 * Calls the lab engine's reprint endpoint (POST /api/reprint/:sn) with a print-only token.
 * The token only allows reprinting; it is NOT the engine's write secret.
 */
export function httpLabelPrinter(baseUrl: string, token: string, timeoutMs = 20000): LabelPrinter {
  const base = new URL(baseUrl);
  const lib = base.protocol === 'https:' ? https : http;
  return {
    print(sn) {
      const url = new URL(`/api/reprint/${encodeURIComponent(sn)}`, base);
      return new Promise((resolve) => {
        const req = lib.request(
          url,
          { method: 'POST', timeout: timeoutMs, headers: { 'x-reprint-token': token, 'content-length': 0 } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => {
              const s = res.statusCode ?? 0;
              let data: { printed?: boolean; error?: string } = {};
              try { data = JSON.parse(body); } catch { /* not JSON */ }
              if (s >= 200 && s < 300) return resolve({ ok: true, printed: data.printed !== false });
              if (s === 404) return resolve({ ok: false, reason: 'not_found', message: 'המס״ד לא נמצא ב-SAP. לא הודפס.' });
              if (s === 429) return resolve({ ok: false, reason: 'rate_limited', message: 'יותר מדי הדפסות. נסו שוב בעוד דקה.' });
              if (s === 401 || s === 403) return resolve({ ok: false, reason: 'refused', message: 'מנוע המעבדה סירב להדפסה (הרשאה). פנו לאיציק.' });
              resolve({ ok: false, reason: 'unavailable', message: `מדפסת המעבדה החזירה שגיאה${data.error ? `: ${String(data.error).slice(0, 160)}` : ''}` });
            });
          },
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', () => resolve({ ok: false, reason: 'unavailable', message: 'מנוע המעבדה לא זמין כרגע. לא הודפס.' }));
        req.end();
      });
    },
  };
}
