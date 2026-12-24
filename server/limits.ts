// Limits keyed on the account under attack. Meteor's rate limiter buckets by connection, and
// an attacker opens as many connections as they like. Kept in memory: there is one server
// process, and a restart forgetting them costs one more mail or ten more guesses.

const MAIL_COOLDOWN_MS = 60_000;
const mailedUntil = new Map<string, number>();

// The claim is taken before anything is awaited, so simultaneous calls cannot all pass.
async function oncePerCooldown<T>(key: string, send: () => T): Promise<Awaited<T>> {
  const now = Date.now();
  for (const [k, until] of mailedUntil) if (until <= now) mailedUntil.delete(k);
  if (mailedUntil.has(key)) {
    throw new Meteor.Error(
      429,
      'An email was just sent to that address. Wait a minute, then try again.'
    );
  }
  mailedUntil.set(key, now + MAIL_COOLDOWN_MS);
  try {
    return await send();
  } catch (error) {
    // Nothing went out, so a retry is fair.
    mailedUntil.delete(key);
    throw error;
  }
}

type MailExtras = [Record<string, unknown>?, Record<string, unknown>?];

const { sendResetPasswordEmail, sendVerificationEmail } = Accounts;

// Wrapped here, ahead of the token each one writes: `forgotPassword` is Meteor's own method
// and calls these by name, and a refused repeat must not replace the link already mailed.
Object.assign(Accounts, {
  async sendResetPasswordEmail(userId: string, email?: string, ...rest: MailExtras) {
    const user = await Meteor.users.findOneAsync(userId);
    const address = email ?? user?.emails?.[0]?.address;
    return oncePerCooldown(`reset ${address?.toLowerCase()}`, () =>
      sendResetPasswordEmail(userId, email, ...rest)
    );
  },
  async sendVerificationEmail(userId: string, email?: string, ...rest: MailExtras) {
    const user = await Meteor.users.findOneAsync(userId);
    const address = email ?? user?.emails?.find((e) => !e.verified)?.address;
    return oncePerCooldown(`verify ${address?.toLowerCase()}`, () =>
      sendVerificationEmail(userId, email, ...rest)
    );
  },
});

const MAX_WRONG_PASSWORDS = 10;
const WRONG_PASSWORD_WINDOW_MS = 10 * 60_000;
const wrongPasswords = new Map<string, { count: number; until: number }>();

export interface LoginAttempt {
  allowed: boolean;
  type?: string;
  methodName?: string;
  user?: Meteor.User;
  connection?: { clientAddress: string } | null;
}

// Per account and address, so a stranger elsewhere cannot lock the owner out. Past the limit
// a right password gets the same refusal as a wrong one, or the answer would give it away.
// Only a typed password counts: a stored session keeps working.
export function limitPasswordGuesses(attempt: LoginAttempt) {
  if (attempt.type !== 'password' || attempt.methodName !== 'login' || !attempt.user) return;
  const now = Date.now();
  for (const [k, { until }] of wrongPasswords) if (until <= now) wrongPasswords.delete(k);

  const key = `${attempt.user._id} ${attempt.connection?.clientAddress}`;
  const wrong = wrongPasswords.get(key);
  if (wrong && wrong.count >= MAX_WRONG_PASSWORDS) {
    throw new Meteor.Error(429, 'Too many wrong passwords. Wait ten minutes, then try again.');
  }
  if (attempt.allowed) wrongPasswords.delete(key);
  else if (wrong) wrong.count++;
  else wrongPasswords.set(key, { count: 1, until: now + WRONG_PASSWORD_WINDOW_MS });
}
