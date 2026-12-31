import type { Db } from '../db/database.js';
import { audit } from '../db/database.js';
import { hashPin, newToken, sha256, verifyPin } from '../auth/password.js';
import { AppError } from './errors.js';

export type Role = 'counter' | 'manager';
export interface User {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  active: boolean;
  /** May transfer closed rounds to SAP. Comes from the server's configuration (SAP_POSTERS), not from the app. */
  canPostSap: boolean;
  /** May allow a send to SAP (SAP_APPROVERS). The poster cannot send before that. */
  canApproveSap: boolean;
  /** May add users and change their PINs and roles (Izik 19.12: only Izik's admin user and Moti; USER_ADMINS). */
  canManageUsers: boolean;
  /** May add counters (user admins, and COUNTER_CREATORS who may do nothing else with users). */
  canAddCounters: boolean;
}

const SESSION_HOURS = 14;
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;
/** failed logins from one address across all usernames (PIN spraying) */
const MAX_IP_FAILS = 30;
const IP_WINDOW_MS = 15 * 60 * 1000;
/** failures on one username from all addresses together, then that name waits (second review 19.12) */
const MAX_USER_FAILS = 20;
/** wrong current PIN in "change my PIN": then the sessions end and the user logs in again */
const MAX_SELF_PIN_FAILS = 5;
const isLoopback = (ip: string) => ip === '' || ip === '::1' || ip.startsWith('127.') || ip === '::ffff:127.0.0.1';

interface Row {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  active: number;
  pin_hash: string;
}
const userMapper = (posters: Set<string>, admins: Set<string>, creators: Set<string>, approvers: Set<string>) => (r: Row): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  role: r.role,
  active: !!r.active,
  canPostSap: r.role === 'manager' && posters.has(r.username.toLowerCase()),
  canApproveSap: r.role === 'manager' && approvers.has(r.username.toLowerCase()),
  canManageUsers: r.role === 'manager' && admins.has(r.username.toLowerCase()),
  canAddCounters: r.role === 'manager' && (admins.has(r.username.toLowerCase()) || creators.has(r.username.toLowerCase())),
});

export class UserService {
  private fails = new Map<string, { count: number; until: number }>();
  private ipFails = new Map<string, { count: number; since: number }>();
  private toUser: (r: Row) => User;
  private posters: Set<string>;
  private admins: Set<string>;
  private creators: Set<string>;
  private approvers: Set<string>;
  private userFails = new Map<string, { count: number; since: number }>();
  private selfPinFails = new Map<number, number>();
  private dummyHash: Promise<string> | null = null;
  constructor(
    private db: Db,
    sapPosters: string[] = [],
    userAdmins: string[] = ['admin', 'moti'],
    counterCreators: string[] = [],
    sapApprovers: string[] = [],
  ) {
    this.posters = new Set(sapPosters.map((s) => s.toLowerCase()));
    this.admins = new Set(userAdmins.map((s) => s.toLowerCase()));
    this.creators = new Set(counterCreators.map((s) => s.toLowerCase()));
    this.approvers = new Set(sapApprovers.map((s) => s.toLowerCase()));
    this.toUser = userMapper(this.posters, this.admins, this.creators, this.approvers);
  }

  /** null actor = the server itself (bootstrap, server tools): trusted, no app-level permission check */
  private assertUserAdmin(actor: User | null) {
    if (actor && !actor.canManageUsers) throw new AppError('FORBIDDEN', 'רק מנהל המשתמשים (איציק או מוטי) מוסיף משתמשים ומשנה קודים');
  }

  async ensureBootstrapAdmin(username: string, pin: string | undefined) {
    const n = (this.db.prepare('SELECT COUNT(*) n FROM users').get() as { n: number }).n;
    if (n > 0) return false;
    if (!pin || !/^\d{4,8}$/.test(pin)) {
      throw new Error('No users exist: set BOOTSTRAP_ADMIN_PIN (4-8 digits) to create the first manager');
    }
    await this.create(null, { username, displayName: 'מנהל מערכת', role: 'manager', pin });
    return true;
  }

  list(): User[] {
    return (this.db.prepare('SELECT * FROM users ORDER BY active DESC, display_name').all() as Row[]).map(this.toUser);
  }

  get(id: number): User {
    const r = this.db.prepare('SELECT * FROM users WHERE id=?').get(id) as Row | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'המשתמש לא נמצא');
    return this.toUser(r);
  }

  async create(actor: User | null, input: { username: string; displayName: string; role: Role; pin: string }) {
    const username = input.username.trim();
    if (!(actor?.canAddCounters && input.role === 'counter')) this.assertUserAdmin(actor);
    // These names carry rights once the user is a manager, so only a user admin opens them.
    if (actor && !actor.canManageUsers && (this.admins.has(username.toLowerCase()) || this.creators.has(username.toLowerCase()))) {
      throw new AppError('FORBIDDEN', 'את שם המשתמש הזה פותח רק מנהל המשתמשים (איציק או מוטי)');
    }
    validatePin(input.pin, !!actor && input.role === 'manager');
    // The SAP poster's account is opened on the server only, so no one can open "maly" for himself (review 19.12).
    if (actor && (this.posters.has(username.toLowerCase()) || this.approvers.has(username.toLowerCase()))) {
      throw new AppError('FORBIDDEN', 'משתמש שמורשה לעדכן את SAP או לאשר שידור נפתח רק בשרת, לא מהמסך');
    }
    if (!/^[A-Za-z0-9._-]{2,32}$/.test(username)) {
      throw new AppError('VALIDATION', 'שם משתמש: 2–32 תווים באנגלית, ספרות, נקודה, מקף או קו תחתון');
    }
    if (!input.displayName.trim()) throw new AppError('VALIDATION', 'חסר שם לתצוגה');
    const exists = this.db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(username);
    if (exists) throw new AppError('CONFLICT', 'שם המשתמש כבר קיים');
    const hash = await hashPin(input.pin);
    let info;
    try {
      info = this.db
        .prepare('INSERT INTO users (username, display_name, role, pin_hash) VALUES (?,?,?,?)')
        .run(username, input.displayName.trim(), input.role, hash);
    } catch (e) {
      // two clicks at once: the second insert hits the unique name
      if (String(e).includes('UNIQUE')) throw new AppError('CONFLICT', 'שם המשתמש כבר קיים');
      throw e;
    }
    const id = Number(info.lastInsertRowid);
    audit(this.db, actor?.id ?? null, 'user.create', 'user', id, { username, role: input.role });
    return this.get(id);
  }

  async update(
    actor: User | null,
    id: number,
    input: { displayName?: string; role?: Role; active?: boolean; pin?: string },
  ) {
    this.assertUserAdmin(actor);
    const u = this.get(id);
    if (actor) {
      if (id === actor.id && (input.active === false || (input.role && input.role !== 'manager'))) {
        throw new AppError('VALIDATION', 'אי אפשר להשבית את המשתמש שלך או להוריד לו הרשאה');
      }
      if (id === actor.id && input.pin) throw new AppError('VALIDATION', 'את הקוד שלך מחליפים במסך "החלפת קוד", עם הקוד הנוכחי');
      // Nobody takes over the SAP poster or the other user admin by resetting a PIN (review 19.12).
      // by NAME, not by role (second review 19.12: a counter named maly was promoted and got the poster's rights)
      const isPoster = this.posters.has(u.username.toLowerCase());
      // an approver is guarded like a user admin: nobody becomes him by resetting his PIN
      const isAdmin = this.admins.has(u.username.toLowerCase()) || this.approvers.has(u.username.toLowerCase());
      if (isPoster && (input.pin || (input.role && input.role !== u.role))) {
        throw new AppError('FORBIDDEN', 'את הקוד וההרשאה של המשתמש המורשה ל-SAP אפשר לשנות רק בשרת או על ידה עצמה');
      }
      if (
        isAdmin &&
        id !== actor.id &&
        (input.pin || input.active === false || (input.role && input.role !== u.role) ||
          (input.displayName !== undefined && input.displayName.trim() !== u.displayName))
      ) {
        throw new AppError('FORBIDDEN', 'אי אפשר לשנות קוד, שם, הרשאה או סטטוס של מנהל משתמשים אחר');
      }
      // A counter who becomes a manager gets a new manager-strength PIN in the same step (second review 19.12).
      if (input.role === 'manager' && u.role !== 'manager' && !input.pin) {
        throw new AppError('VALIDATION', 'מינוי למנהל דורש קוד חדש של 6 עד 8 ספרות');
      }
    }
    if (input.pin !== undefined) validatePin(input.pin, (input.role ?? u.role) === 'manager' && !!actor);
    this.db
      .prepare('UPDATE users SET display_name=?, role=?, active=?, pin_hash=COALESCE(?, pin_hash) WHERE id=?')
      .run(
        input.displayName?.trim() || u.displayName,
        input.role ?? u.role,
        input.active === undefined ? (u.active ? 1 : 0) : input.active ? 1 : 0,
        input.pin ? await hashPin(input.pin) : null,
        id,
      );
    if (input.active === false || input.pin) this.revokeSessions(id);
    audit(this.db, actor?.id ?? null, 'user.update', 'user', id, { ...input, pin: input.pin ? '***' : undefined });
    return this.get(id);
  }

  private revokeSessions(userId: number) {
    this.db.prepare("UPDATE sessions SET expires_at='1970-01-01T00:00:00.000Z' WHERE user_id=?").run(userId);
  }

  /** Own PIN change: needs the current PIN. The only way the SAP poster's PIN changes from the app. */
  async changeOwnPin(user: User, currentPin: string, newPin: string) {
    const r = this.db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(user.id) as Row | undefined;
    if (!r || !(await verifyPin(currentPin, r.pin_hash))) {
      // second review 19.12: someone holding an unlocked tablet must not guess the PIN here without limit
      const n = (this.selfPinFails.get(user.id) ?? 0) + 1;
      this.selfPinFails.set(user.id, n);
      if (n >= MAX_SELF_PIN_FAILS) {
        this.selfPinFails.delete(user.id);
        this.revokeSessions(user.id);
        audit(this.db, user.id, 'user.pin_self_locked', 'user', user.id);
        throw new AppError('UNAUTHORIZED', 'יותר מדי ניסיונות. החיבור נותק – יש להתחבר מחדש עם הקוד.');
      }
      throw new AppError('UNAUTHORIZED', 'הקוד הנוכחי שגוי');
    }
    this.selfPinFails.delete(user.id);
    validatePin(newPin, r.role === 'manager');
    if (currentPin === newPin) throw new AppError('VALIDATION', 'הקוד החדש זהה לנוכחי');
    this.db.prepare('UPDATE users SET pin_hash=? WHERE id=?').run(await hashPin(newPin), user.id);
    this.revokeSessions(user.id);
    audit(this.db, user.id, 'user.pin_self', 'user', user.id);
    return { ok: true };
  }

  /**
   * Lockout per username AND address (review 19.12): someone typing wrong PINs elsewhere can no longer lock a real
   * user out, and one address trying many usernames is stopped after MAX_IP_FAILS.
   */
  async login(username: string, pin: string, ip = '') {
    const now = Date.now();
    const key = `${username.trim().toLowerCase()}|${ip}`;
    const name = username.trim().toLowerCase();
    const f = this.fails.get(key);
    // Behind the local proxy every request may come from 127.0.0.1: an address limit there would lock out everyone
    // (second review 19.12), so it counts only real client addresses. The per-name limit below always counts.
    const g = isLoopback(ip) ? undefined : this.ipFails.get(ip);
    const h = this.userFails.get(name);
    if (
      (f && f.count >= MAX_FAILS && now < f.until) ||
      (g && g.count >= MAX_IP_FAILS && now - g.since < IP_WINDOW_MS) ||
      (h && h.count >= MAX_USER_FAILS && now - h.since < IP_WINDOW_MS)
    ) {
      throw new AppError('RATE_LIMITED', 'יותר מדי ניסיונות כושלים. נסו שוב בעוד כמה דקות.');
    }
    const r = this.db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE AND active=1').get(username.trim()) as
      | Row
      | undefined;
    // same work for an unknown name, so the answer time does not tell which usernames exist
    this.dummyHash ??= hashPin('000000');
    const ok = r ? await verifyPin(pin, r.pin_hash) : (await verifyPin(pin, await this.dummyHash), false);
    if (!r || !ok) {
      const base = f && now < f.until ? f.count : 0;
      this.fails.set(key, { count: base + 1, until: now + LOCK_MS });
      if (!isLoopback(ip)) {
        const gb = g && now - g.since < IP_WINDOW_MS ? g : { count: 0, since: now };
        this.ipFails.set(ip, { count: gb.count + 1, since: gb.since });
      }
      const hb = h && now - h.since < IP_WINDOW_MS ? h : { count: 0, since: now };
      this.userFails.set(name, { count: hb.count + 1, since: hb.since });
      this.prune(now);
      throw new AppError('UNAUTHORIZED', 'שם משתמש או קוד שגויים');
    }
    this.fails.delete(key);
    const { token, hash } = newToken();
    const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)').run(hash, r.id, expires);
    audit(this.db, r.id, 'auth.login', 'user', r.id);
    return { token, user: this.toUser(r), expires };
  }

  /**
   * Login with a pass signed by another company's server (one login, Izik 21/12). The user keeps his own account here:
   * an existing user logs in as he is (his role here counts, not the one there); a user who has no account here gets
   * one with the same name and role, and no PIN, so he enters only through the switch until a user admin sets one.
   * An inactive user here is refused, and the SAP poster is never created this way (opened on the server only).
   */
  ssoLogin(p: { username: string; displayName: string; role: Role; from: string }) {
    let r = this.db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(p.username) as Row | undefined;
    if (r && !r.active) throw new AppError('FORBIDDEN', 'המשתמש שלך בחברה הזו מושבת. פנו למנהל המשתמשים.');
    if (!r) {
      if (this.posters.has(p.username.toLowerCase())) {
        throw new AppError('FORBIDDEN', 'למשתמש הזה אין חשבון בחברה הזו. יש להתחבר עם שם משתמש וקוד.');
      }
      const info = this.db
        .prepare('INSERT INTO users (username, display_name, role, pin_hash) VALUES (?,?,?,?)')
        .run(p.username, p.displayName.trim().slice(0, 60) || p.username, p.role, 'sso-only');
      r = this.db.prepare('SELECT * FROM users WHERE id=?').get(Number(info.lastInsertRowid)) as Row;
      audit(this.db, r.id, 'user.created_by_sso', 'user', r.id, { from: p.from, role: p.role });
    }
    const { token, hash } = newToken();
    const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)').run(hash, r.id, expires);
    audit(this.db, r.id, 'auth.sso_login', 'user', r.id, { from: p.from });
    return { token, user: this.toUser(r), expires };
  }

  /** drops expired entries only (a full clear() let anyone reset every lock by filling the map) */
  private prune(now: number) {
    if (this.fails.size > 5_000) for (const [k, v] of this.fails) if (now >= v.until) this.fails.delete(k);
    if (this.ipFails.size > 5_000) for (const [k, v] of this.ipFails) if (now - v.since >= IP_WINDOW_MS) this.ipFails.delete(k);
    if (this.userFails.size > 5_000) for (const [k, v] of this.userFails) if (now - v.since >= IP_WINDOW_MS) this.userFails.delete(k);
  }

  userForToken(token: string | undefined): User | null {
    if (!token) return null;
    const r = this.db
      .prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
         WHERE s.token_hash=? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND u.active=1`,
      )
      .get(sha256(token)) as Row | undefined;
    return r ? this.toUser(r) : null;
  }

  logout(token: string | undefined) {
    if (!token) return;
    this.db.prepare("UPDATE sessions SET expires_at='1970-01-01T00:00:00.000Z' WHERE token_hash=?").run(sha256(token));
  }
}

/** strict: a manager's PIN set from the screens (not by the server itself) */
function validatePin(pin: string, strict = false) {
  if (!/^\d{4,8}$/.test(pin)) throw new AppError('VALIDATION', 'הקוד חייב להיות 4 עד 8 ספרות');
  if (!strict) return;
  // managers approve quantities and see SAP stock: a 4-digit PIN is too easy (review 19.12). Existing PINs still work.
  if (pin.length < 6) throw new AppError('VALIDATION', 'קוד של מנהל חייב להיות 6 עד 8 ספרות');
  if (/^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) {
    throw new AppError('VALIDATION', 'קוד פשוט מדי (ספרות זהות או רצף)');
  }
}
