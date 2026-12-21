import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * One login for every company (Izik 21/12). Each company is its own server with its own users, so moving from one to
 * the other used to need a second login. Now the server the user is logged in to signs a short pass for the company
 * he picks; that company's server checks the signature with the same secret (SSO_SECRET, the same in both .env files)
 * and opens its own session. The pass is good once, for one minute, for one company only.
 */
export interface SsoPass {
  /** username, display name and role at the company that signed it */
  u: string;
  d: string;
  r: 'counter' | 'manager';
  /** from / to company keys */
  f: string;
  t: string;
  /** expiry (ms since epoch) and a one-time nonce */
  e: number;
  n: string;
}

export const SSO_TTL_MS = 60_000;

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest();

export function signPass(secret: string, p: Omit<SsoPass, 'e' | 'n'>, now = Date.now()): string {
  const body = b64(JSON.stringify({ ...p, e: now + SSO_TTL_MS, n: randomBytes(12).toString('base64url') }));
  return `${body}.${b64(mac(secret, body))}`;
}

export class SsoVerifier {
  private used = new Map<string, number>();
  constructor(
    private secret: string,
    private ownKey: string,
  ) {}

  /** null when the pass is forged, for another company, expired or already used */
  verify(token: string, now = Date.now()): SsoPass | null {
    const [body, sig] = token.split('.');
    if (!body || !sig || token.length > 2000) return null;
    const want = mac(this.secret, body);
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    let p: SsoPass;
    try {
      p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SsoPass;
    } catch {
      return null;
    }
    if (p.t !== this.ownKey || typeof p.e !== 'number' || now > p.e || typeof p.n !== 'string') return null;
    if (p.r !== 'counter' && p.r !== 'manager') return null;
    if (typeof p.u !== 'string' || !/^[A-Za-z0-9._-]{2,32}$/.test(p.u)) return null;
    for (const [k, exp] of this.used) if (now > exp) this.used.delete(k);
    if (this.used.has(p.n)) return null;
    this.used.set(p.n, p.e);
    return p;
  }
}
