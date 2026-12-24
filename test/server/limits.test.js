// The limits that hold across connections. Each test uses its own addresses, because the
// state is module-wide.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { accountsHooks, resetAccounts, resetFakeCollections } from '../setup.js';
import { limitPasswordGuesses } from '../../server/limits.ts';

beforeEach(() => {
  resetFakeCollections();
  resetAccounts();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const insertUser = (_id, address = `${_id}@example.com`) =>
  Meteor.users.insertAsync({ _id, emails: [{ address, verified: false }] });

describe('account mail', () => {
  for (const [send, sent] of [
    ['sendResetPasswordEmail', 'resetEmails'],
    ['sendVerificationEmail', 'verificationEmails'],
  ]) {
    it(`${send} goes to one address once a minute, however many ask at once`, async () => {
      await insertUser('ann');
      await insertUser('bob');

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => Accounts[send]('ann'))
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await expect(Accounts[send]('ann', 'ANN@example.com')).rejects.toMatchObject({ error: 429 });
      await Accounts[send]('bob');
      expect(accountsHooks()[sent]).toEqual(['ann', 'bob']);

      vi.advanceTimersByTime(60_000);
      await Accounts[send]('ann');
      expect(accountsHooks()[sent]).toEqual(['ann', 'bob', 'ann']);
    });
  }

  it('may be asked for again at once when the send failed', async () => {
    await insertUser('cat');
    vi.spyOn(accountsHooks().resetEmails, 'push').mockImplementationOnce(() => {
      throw new Error('smtp down');
    });

    await expect(Accounts.sendResetPasswordEmail('cat')).rejects.toThrow('smtp down');
    await Accounts.sendResetPasswordEmail('cat');
    expect(accountsHooks().resetEmails).toEqual(['cat']);
  });
});

describe('password guesses', () => {
  const attempt = (id, allowed, clientAddress = '192.0.2.1', type = 'password') => ({
    type,
    methodName: 'login',
    allowed,
    user: { _id: id },
    connection: { clientAddress },
  });
  const guess = (...args) => limitPasswordGuesses(attempt(...args));

  it('stop at ten, and then a right one is refused like a wrong one', () => {
    for (let i = 0; i < 10; i++) guess('dan', false);

    expect(() => guess('dan', false)).toThrow('Too many wrong passwords');
    expect(() => guess('dan', true)).toThrow('Too many wrong passwords');
    // The owner somewhere else, another account, and a stored session.
    guess('dan', true, '192.0.2.2');
    guess('eve', true);
    guess('dan', true, '192.0.2.1', 'resume');

    vi.advanceTimersByTime(10 * 60_000);
    guess('dan', true);
  });

  it('start over after a right password', () => {
    for (let i = 0; i < 9; i++) guess('fay', false);
    guess('fay', true);
    for (let i = 0; i < 10; i++) guess('fay', false);

    expect(() => guess('fay', true)).toThrow('Too many wrong passwords');
  });
});
