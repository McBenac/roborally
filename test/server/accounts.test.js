// server/accounts.ts configures Accounts inside Meteor.startup, and everything it does is
// security-relevant: the email allowlist that decides who may register, the verification
// gate that decides who may log in, the `onCreateUser` hook that puts a publishable display
// name on every new user document, plus the deny rule that stops a client rewriting it
// (server/backfill.ts names the accounts from before the hook). None of it is
// reachable without running the startup block, so the harness captures the callbacks
// Accounts is handed.
import { beforeEach, describe, expect, it } from 'vitest';
import '../helpers/server.js';
import { adminCreatingUser } from '../../both/permissions.ts';
import {
  accountsHooks,
  collectionRules,
  resetAccounts,
  resetFakeCollections,
  runStartup,
  setSettings,
} from '../setup.js';

// Re-runs the startup block against a fresh settings document and hands back the hooks it
// registered: the allowlist and the username rule (two `validateNewUser`s, in that order),
// the login gate and `onCreateUser`. The username rule has its own tests in
// test/server/usernames.test.js.
async function configure(settings = {}) {
  resetAccounts();
  setSettings(settings);
  await runStartup();
  const hooks = accountsHooks();
  expect(hooks.validateNewUser).toHaveLength(2);
  expect(hooks.validateLoginAttempt).toHaveLength(1);
  expect(hooks.onCreateUser).toHaveLength(1);
  return {
    newUser: hooks.validateNewUser[0],
    newName: hooks.validateNewUser[1],
    login: hooks.validateLoginAttempt[0],
    createUser: hooks.onCreateUser[0],
  };
}

const withEmail = (address) => ({ emails: [{ address }] });

beforeEach(() => resetFakeCollections());

describe('Accounts.config', () => {
  it('turns off ambiguous error messages and names the site', async () => {
    await configure();

    expect(Accounts._options.ambiguousErrorMessages).toBe(false);
    expect(Accounts.emailTemplates.siteName).toBe('RoboRally');
  });

  it('enables verification e-mail only when VERIFY_EMAILS is set', async () => {
    await configure();
    expect(Accounts._options.sendVerificationEmail).toBe(false);

    await configure({ VERIFY_EMAILS: true });
    expect(Accounts._options.sendVerificationEmail).toBe(true);
  });

  it('applies MAIL_FROM when present and leaves the default alone otherwise', async () => {
    await configure();
    expect(Accounts.emailTemplates.from).toBeUndefined();

    await configure({ MAIL_FROM: 'robots@example.com' });
    expect(Accounts.emailTemplates.from).toBe('robots@example.com');
  });
});

describe('validateNewUser — registration allowlist', () => {
  it('allows anyone when neither list is configured', async () => {
    const { newUser } = await configure();

    expect(newUser(withEmail('stranger@example.com'))).toBe(true);
  });

  it('allows anyone when both lists are configured but empty', async () => {
    const { newUser } = await configure({ ALLOWED_EMAILS: [], ALLOWED_DOMAINS: [] });

    expect(newUser(withEmail('stranger@example.com'))).toBe(true);
  });

  it('allows an address on the email allowlist', async () => {
    const { newUser } = await configure({ ALLOWED_EMAILS: ['ben@example.com'] });

    expect(newUser(withEmail('ben@example.com'))).toBe(true);
  });

  it('allows any address on an allowlisted domain', async () => {
    const { newUser } = await configure({ ALLOWED_DOMAINS: ['example.com'] });

    expect(newUser(withEmail('anyone@example.com'))).toBe(true);
  });

  it('rejects an address that matches neither list', async () => {
    const { newUser } = await configure({
      ALLOWED_EMAILS: ['ben@example.com'],
      ALLOWED_DOMAINS: ['zebraworks.com'],
    });

    expect(() => newUser(withEmail('stranger@elsewhere.com'))).toThrow(
      "Email isn't allowed to register on this server."
    );
  });

  // Holding a listed address makes an admin, and with VERIFY_EMAILS off nothing proves the
  // address is theirs. The refusal is the allowlist's, so it names no admin.
  it('refuses a listed admin address while VERIFY_EMAILS is off, whatever its case', async () => {
    const { newUser } = await configure({
      ALLOWED_DOMAINS: ['example.com'],
      ADMIN_EMAILS: ['boss@example.com'],
    });

    expect(() => newUser(withEmail('Boss@Example.com'))).toThrow(
      "Email isn't allowed to register on this server."
    );
    expect(newUser(withEmail('player@example.com'))).toBe(true);
    expect(adminCreatingUser.withValue(true, () => newUser(withEmail('boss@example.com')))).toBe(
      true
    );
  });

  it('lets a listed admin address sign up while VERIFY_EMAILS is on', async () => {
    const { newUser } = await configure({
      ALLOWED_DOMAINS: ['example.com'],
      ADMIN_EMAILS: ['boss@example.com'],
      VERIFY_EMAILS: true,
    });

    expect(newUser(withEmail('boss@example.com'))).toBe(true);
  });

  it('rejects a lookalike domain rather than matching on suffix', async () => {
    const { newUser } = await configure({ ALLOWED_DOMAINS: ['example.com'] });

    expect(() => newUser(withEmail('attacker@notexample.com'))).toThrow();
    expect(() => newUser(withEmail('attacker@example.com.evil.net'))).toThrow();
  });

  it('refuses anything but one plain address, so a second one cannot smuggle itself in', async () => {
    const byDomain = await configure({ ALLOWED_DOMAINS: ['example.com'] });
    for (const address of [
      '"a@example.com"@evil.net',
      'evil@evil.net, a@example.com',
      'evil@evil.net,a@example.com',
      'evil@evil.net;a@example.com',
      'evil@evil.net a@example.com',
      '<evil@evil.net> a@example.com',
      'example.com',
    ]) {
      expect(() => byDomain.newUser(withEmail(address)), address).toThrow("isn't allowed");
    }
    expect(byDomain.newUser(withEmail("o'neil+robots@example.com"))).toBe(true);

    const open = await configure();
    expect(() => open.newUser(withEmail('evil@evil.net, a@example.com'))).toThrow("isn't allowed");
  });

  it('reads a setting written without brackets as one entry, not as text to search', async () => {
    const byDomain = await configure({ ALLOWED_DOMAINS: 'example.org' });
    expect(byDomain.newUser(withEmail('ann@example.org'))).toBe(true);
    expect(() => byDomain.newUser(withEmail('evil@ple.org'))).toThrow("isn't allowed");

    const byEmail = await configure({ ALLOWED_EMAILS: 'alice@example.org' });
    expect(byEmail.newUser(withEmail('alice@example.org'))).toBe(true);
    expect(() => byEmail.newUser(withEmail('ce@example.org'))).toThrow("isn't allowed");
  });

  it('keeps everybody out on a setting it cannot read', async () => {
    const { newUser } = await configure({ ALLOWED_DOMAINS: { example: true } });
    expect(() => newUser(withEmail('ann@example.org'))).toThrow("isn't allowed");
  });

  it('lowercases the address before comparing, so the settings must be lowercase', async () => {
    const shouty = await configure({ ALLOWED_EMAILS: ['BEN@EXAMPLE.COM'] });
    // The setting is compared verbatim against a lowercased address, so an uppercase
    // entry in settings.json never matches anything.
    expect(() => shouty.newUser(withEmail('BEN@EXAMPLE.COM'))).toThrow();

    const quiet = await configure({ ALLOWED_EMAILS: ['ben@example.com'] });
    expect(quiet.newUser(withEmail('BEN@EXAMPLE.COM'))).toBe(true);
  });

  it('refuses a sign-up carrying no email address, with or without an allowlist', async () => {
    // createUser accepts a username alone. Without an address the account would get around
    // the allowlist and, with VERIFY_EMAILS on, the verification gate too.
    const open = await configure();
    expect(() => open.newUser({})).toThrow('An email address is required');
    expect(() => open.newUser({ emails: [] })).toThrow('An email address is required');

    const verifying = await configure({ VERIFY_EMAILS: true });
    expect(() => verifying.newUser({})).toThrow('An email address is required');

    const byEmail = await configure({ ALLOWED_EMAILS: ['ben@example.com'] });
    expect(() => byEmail.newUser({})).toThrow('An email address is required');

    const byDomain = await configure({ ALLOWED_DOMAINS: ['example.com'] });
    expect(() => byDomain.newUser({ emails: [] })).toThrow('An email address is required');
  });

  it('lets an admin create an account without an address, list or no list', async () => {
    const { newUser } = await configure({ ALLOWED_EMAILS: ['ben@example.com'] });

    expect(adminCreatingUser.withValue(true, () => newUser({}))).toBe(true);
  });
});

describe('validateLoginAttempt — verification gate', () => {
  const attempt = (user, allowed = true) => ({ allowed, user });

  it('passes through a login the stack already rejected', async () => {
    const { login } = await configure();

    expect(login(attempt(withEmail('ben@example.com'), false))).toBe(false);
  });

  it('allows an unverified address when verification is off', async () => {
    const { login } = await configure({ VERIFY_EMAILS: false });

    expect(login(attempt({ emails: [{ address: 'ben@example.com', verified: false }] }))).toBe(
      true
    );
  });

  it('blocks an unverified address when verification is on', async () => {
    const { login } = await configure({ VERIFY_EMAILS: true });

    expect(() =>
      login(attempt({ emails: [{ address: 'ben@example.com', verified: false }] }))
    ).toThrow('You must verify your email address before logging in. Please check your inbox.');
  });

  it('allows a login when any one address is verified', async () => {
    const { login } = await configure({ VERIFY_EMAILS: true });

    expect(
      login(
        attempt({
          emails: [
            { address: 'old@example.com', verified: false },
            { address: 'new@example.com', verified: true },
          ],
        })
      )
    ).toBe(true);
  });

  it('blocks a user with no email address when verification is on', async () => {
    const { login } = await configure({ VERIFY_EMAILS: true });

    expect(() => login(attempt({}))).toThrow('You must verify your email address');
    expect(() => login(attempt({ emails: [] }))).toThrow('You must verify your email address');

    const { login: ungated } = await configure({ VERIFY_EMAILS: false });
    expect(ungated(attempt({}))).toBe(true);
  });
});

describe('onCreateUser — the display name every user document carries', () => {
  it('derives profile.name from the local part of the address', async () => {
    const { createUser } = await configure();

    const user = createUser({}, { _id: 'u1', emails: [{ address: 'ben.morin@example.com' }] });

    // A dot is a username character, so it stays.
    expect(user.profile).toEqual({ name: 'ben.morin' });
  });

  it('takes out of the derived name every character a username cannot hold', async () => {
    const { createUser } = await configure();
    const nameFor = (address) => createUser({}, { _id: 'u1', emails: [{ address }] }).profile.name;

    expect(nameFor('bob%games@example.com')).toBe('bobgames');
    expect(nameFor("o'brien+rally@example.com")).toBe("o'brien+rally");
    expect(nameFor('José@example.com')).toBe('jose');
  });

  it('lowercases the name', async () => {
    const { createUser } = await configure();

    const user = createUser({}, { _id: 'u1', emails: [{ address: 'Ben.Morin@Example.COM' }] });

    expect(user.profile).toEqual({ name: 'ben.morin' });
  });

  // ALLOWED_DOMAINS is plural, so two addresses can derive one name. This hook does not
  // mind; the username rule after it refuses the second account (usernames.test.js).
  it('derives the same name for two addresses on different domains', async () => {
    const { createUser } = await configure();

    const one = createUser({}, { _id: 'u1', emails: [{ address: 'user@domain1.com' }] });
    const two = createUser({}, { _id: 'u2', emails: [{ address: 'user@domain2.com' }] });

    expect(one.profile.name).toBe('user');
    expect(two.profile.name).toBe('user');
  });

  // `options` is whatever the sign-up form sent. The chosen name is taken — the username
  // rule checks it next — and nothing else in `profile` is.
  it('takes only the chosen name from a client-supplied profile, trimmed', async () => {
    const { createUser } = await configure();

    const user = createUser(
      { profile: { name: '  Ben  ', admin: true } },
      { _id: 'u1', emails: [{ address: 'someone@example.com' }] }
    );

    expect(user.profile).toEqual({ name: 'Ben' });
  });

  it('derives the name when none was chosen, or the choice is not a string', async () => {
    const { createUser } = await configure();
    const account = () => ({ _id: 'u1', emails: [{ address: 'someone@example.com' }] });

    expect(createUser({}, account()).profile).toEqual({ name: 'someone' });
    expect(createUser({ profile: {} }, account()).profile).toEqual({ name: 'someone' });
    expect(createUser({ profile: { name: 7 } }, account()).profile).toEqual({ name: 'someone' });
  });

  it('falls back to the id for an account with no address', async () => {
    const { createUser } = await configure();

    // Password accounts always carry one; this is the OAuth-shaped case, and the point is
    // that the document still ends up with a name rather than an undefined one.
    expect(createUser({}, { _id: 'u1' }).profile).toEqual({ name: 'u1' });
  });
});

describe('profile.name backfill', () => {
  it('names users created before display names were stored server-side', async () => {
    await Meteor.users.insertAsync({
      _id: 'old',
      emails: [{ address: 'ben.morin@example.com', verified: true }],
      status: { online: false },
    });

    await configure();

    const user = await Meteor.users.findOneAsync('old');
    expect(user.profile).toEqual({ name: 'ben.morin' });
    // A $set, not a whole-document replace — the account still has to work.
    expect(user.emails).toEqual([{ address: 'ben.morin@example.com', verified: true }]);
  });

  it('leaves an existing name alone', async () => {
    await Meteor.users.insertAsync({
      _id: 'named',
      profile: { name: 'Established Name' },
      emails: [{ address: 'someone@example.com' }],
    });

    await configure();

    expect((await Meteor.users.findOneAsync('named')).profile.name).toBe('Established Name');
  });
});

describe('Meteor.users write rules', () => {
  it('denies every client-side update, including the profile one accounts-base allows', async () => {
    const { deny } = collectionRules(Meteor.users);

    expect(deny).toHaveLength(1);
    // accounts-base's own allow rule passes exactly this: the owner, touching only
    // `profile`. deny wins, so the answer has to be "denied" anyway.
    expect(
      deny[0].update('u1', { _id: 'u1' }, ['profile'], { $set: { profile: { name: 'Ben' } } })
    ).toBe(true);
  });
});
