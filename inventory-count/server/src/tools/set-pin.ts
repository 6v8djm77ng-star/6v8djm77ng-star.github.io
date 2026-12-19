/**
 * Server-side PIN reset / account creation, for what the screens refuse on purpose (19.12): the SAP-authorised user
 * (SAP_POSTERS) and the user admins. Whoever can run this already controls the server and its .env.
 *
 *   NEW_PIN=<digits> node dist/tools/set-pin.js <username>
 *   NEW_PIN=<digits> node dist/tools/set-pin.js <username> --create --name "מלי" --role manager
 *
 * The PIN comes from the NEW_PIN environment variable (never an argument, so it is not kept in the shell history)
 * and is never printed. Changing a PIN ends that user's open sessions.
 */
import { resolve } from 'node:path';
import { loadDotEnv } from '../env.js';
import { openDatabase } from '../db/database.js';
import { UserService } from '../domain/users.js';
import { loadConfig } from '../config.js';

loadDotEnv();
const cfg = loadConfig();
const args = process.argv.slice(2);
const username = args[0];
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i > 0 ? args[i + 1] : undefined;
};
const pin = process.env.NEW_PIN ?? '';
if (!username || username.startsWith('--') || !pin) {
  console.log('usage: NEW_PIN=<digits> node dist/tools/set-pin.js <username> [--reactivate] [--create --name <display name> --role manager|counter]');
  process.exit(2);
}
const db = openDatabase(resolve(cfg.DB_PATH));
const users = new UserService(db, cfg.SAP_POSTERS, cfg.USER_ADMINS);
try {
  const found = users.list().find((u) => u.username.toLowerCase() === username.toLowerCase());
  // manager PINs: 6-8 digits, not a run or one repeated digit (second review 19.12)
  const role = found ? found.role : opt('role') === 'counter' ? 'counter' : 'manager';
  if (role === 'manager' && (!/^\d{6,8}$/.test(pin) || /^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin))) {
    throw new Error('a manager PIN must be 6-8 digits, not one repeated digit or a run');
  }
  if (found) {
    // a disabled user stays disabled unless --reactivate is given (second review 19.12)
    await users.update(null, found.id, { pin, ...(args.includes('--reactivate') ? { active: true } : {}) });
    console.log(`OK  PIN of "${found.username}" changed; the user was logged out everywhere${found.active || args.includes('--reactivate') ? '' : ' (still disabled; add --reactivate)'}`);
  } else if (args.includes('--create')) {
    const u = await users.create(null, { username, displayName: opt('name') ?? username, role, pin });
    console.log(`OK  user "${u.username}" created (${u.role}${u.canPostSap ? ', SAP authorised' : ''})`);
  } else {
    console.log(`FAIL  no user "${username}" (add --create to open it)`);
    process.exitCode = 1;
  }
} catch (e) {
  console.log(`FAIL  ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
} finally {
  db.close();
}
