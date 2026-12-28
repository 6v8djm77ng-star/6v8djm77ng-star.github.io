import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { UserService, type User } from '../src/domain/users.js';

let users: UserService;
let shay: User;
let aviad: User;
beforeEach(async () => {
  users = new UserService(openDatabase(':memory:'), ['maly'], ['admin', 'moti'], ['shay']);
  await users.create(null, { username: 'admin', displayName: 'admin', role: 'manager', pin: '730185' });
  shay = await users.create(null, { username: 'shay', displayName: 'שי', role: 'manager', pin: '730184' });
  aviad = await users.create(null, { username: 'aviad', displayName: 'aviad', role: 'manager', pin: '730186' });
});
const input = (username: string, role: 'counter' | 'manager' = 'counter') => ({ username, displayName: username, role, pin: role === 'manager' ? '615290' : '4826' });

describe('COUNTER_CREATORS: adds counters and nothing else', () => {
  it('adds a counter', async () => {
    expect((await users.create(shay, input('lorenzo'))).role).toBe('counter');
    expect(shay.canManageUsers).toBe(false);
  });
  it('cannot add a manager or a name that carries rights', async () => {
    await expect(users.create(shay, input('boss', 'manager'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const n of ['maly', 'Moti']) await expect(users.create(shay, input(n))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('cannot change a PIN, role or status, even of a counter he added', async () => {
    const c = await users.create(shay, input('lorenzo'));
    for (const b of [{ pin: '9152' }, { role: 'manager' as const, pin: '615290' }, { active: false }])
      await expect(users.update(shay, c.id, b)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('other managers, and a counter named shay, add nobody', async () => {
    await expect(users.create(aviad, input('x1'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(users.create({ ...shay, role: 'counter', canAddCounters: false }, input('x1'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
