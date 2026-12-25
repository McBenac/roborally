// A user's own Edit profile: `updateProfile`. The username follows the one rule; a new email
// asks for the password, the allowlist, a free address, no admin's way off ADMIN_EMAILS and,
// under VERIFY_EMAILS, a verification email. Then `setRobotShape`, the robot shape beside it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import {
  accountsHooks,
  loginAs,
  logout,
  resetAccounts,
  resetFakeCollections,
  runStartup,
  setSettings,
} from '../setup.js';
import { setAdminsAtStartup } from '../../both/permissions.ts';
import { Chat } from '../../collections/chat.ts';
import { Games } from '../../collections/games.ts';
import { Highscores } from '../../collections/highscores.ts';
import { Players } from '../../collections/players.ts';
import { buildHighscores } from '../../server/highscores.ts';

const update = (fields) =>
  Meteor.callAsync('updateProfile', {
    name: 'ben',
    email: 'ben@example.com',
    password: '',
    ...fields,
  });
const stored = (id) => Meteor.users.findOneAsync(id);

// The settings, and what Accounts.config was handed from them (VERIFY_EMAILS).
async function configure(settings = {}) {
  resetAccounts();
  setSettings(settings);
  await runStartup();
}

beforeEach(async () => {
  resetFakeCollections();
  await configure();
  await Meteor.users.insertAsync({
    _id: 'ann',
    profile: { name: 'Ann' },
    emails: [{ address: 'ann@example.com', verified: true }],
  });
  await loginAs({
    _id: 'ben',
    profile: { name: 'ben' },
    emails: [{ address: 'ben@example.com', verified: true }],
    services: { password: { plain: 'secret1' } },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  setSettings();
});

describe('updateProfile — the username', () => {
  it('refuses an anonymous caller', async () => {
    logout();
    await expect(update({ name: 'Benjamin' })).rejects.toMatchObject({ error: 401 });
  });

  it('renames without a password, trimmed', async () => {
    expect(await update({ name: '  Benjamin ' })).toEqual({ verificationSent: false });
    expect((await stored('ben')).profile.name).toBe('Benjamin');
  });

  it('shows the new username in the rankings at once', async () => {
    const gameId = await Games.insertAsync({ winner: 'ben', winnerUserId: 'ben' });
    await buildHighscores();

    await update({ name: 'Benjamin' });

    expect(await Highscores.findOneAsync({ type: 'mostWon' })).toMatchObject({
      name: 'Benjamin',
    });
    // The game keeps the name it was played under.
    expect((await Games.findOneAsync(gameId)).winner).toBe('ben');
  });

  it('refuses a taken name in any case, and a bad shape, writing nothing', async () => {
    await expect(update({ name: 'ANN' })).rejects.toMatchObject({
      error: 409,
      reason: 'That username is taken.',
    });
    await expect(update({ name: 'Nobody' })).rejects.toMatchObject({ error: 400 });
    await expect(update({ name: 'be' })).rejects.toMatchObject({ error: 400 });
    expect((await stored('ben')).profile.name).toBe('ben');
  });

  // The check reads the other names before the write, so two renames to the same name at
  // the same moment can both pass it. Here ben's read is taken first and answered only after
  // carl has renamed, as a slow read would be.
  it('takes back a rename that collided with one made at the same moment', async () => {
    await Meteor.users.insertAsync({
      _id: 'carl',
      profile: { name: 'carl' },
      emails: [{ address: 'carl@example.com', verified: true }],
    });
    const find = Meteor.users.find.bind(Meteor.users);
    let readTaken;
    const taken = new Promise((resolve) => (readTaken = resolve));
    let answer;
    const answered = new Promise((resolve) => (answer = resolve));
    let held = false;
    vi.spyOn(Meteor.users, 'find').mockImplementation((selector, options) => {
      const cursor = find(selector, options);
      if (held || selector?._id?.$ne !== 'ben') return cursor;
      held = true;
      const rows = cursor.fetchAsync();
      return {
        fetchAsync: async () => {
          readTaken();
          await answered;
          return rows;
        },
      };
    });

    const bens = update({ name: 'Zed' });
    await taken;
    await loginAs('carl');
    await Meteor.callAsync('updateProfile', {
      name: 'Zed',
      email: 'carl@example.com',
      password: '',
    });
    answer();

    await expect(bens).rejects.toMatchObject({ error: 409, reason: 'That username is taken.' });
    expect((await stored('carl')).profile.name).toBe('Zed');
    expect((await stored('ben')).profile.name).toBe('ben');
  });

  // An older name can break today's rule; it must not block an email change.
  it('does not check an unchanged name', async () => {
    await Meteor.users.updateAsync('ben', { $set: { 'profile.name': 'be' } });

    await update({ name: 'be', email: 'benjamin@example.com', password: 'secret1' });

    expect((await stored('ben')).emails[0].address).toBe('benjamin@example.com');
  });
});

describe('updateProfile — the email', () => {
  it('needs the current password, and refuses a wrong one', async () => {
    await expect(update({ email: 'benjamin@example.com' })).rejects.toMatchObject({
      error: 403,
      reason: 'Type your current password to change your email.',
    });
    await expect(
      update({ email: 'benjamin@example.com', password: 'guess' })
    ).rejects.toMatchObject({ error: 403, reason: 'Incorrect password' });
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
  });

  it('replaces the address, unverified, with the right password', async () => {
    const result = await update({ email: ' benjamin@example.com ', password: 'secret1' });

    expect(result).toEqual({ verificationSent: false });
    expect((await stored('ben')).emails).toEqual([
      { address: 'benjamin@example.com', verified: false },
    ]);
  });

  it('treats a change of case alone as no change, and needs no password', async () => {
    await update({ email: 'BEN@example.com' });
    expect((await stored('ben')).emails[0]).toEqual({ address: 'ben@example.com', verified: true });
  });

  it('refuses an address without an @', async () => {
    await expect(update({ email: 'benjamin', password: 'secret1' })).rejects.toMatchObject({
      error: 400,
    });
  });

  it('refuses an address another account holds, in any case', async () => {
    await expect(update({ email: 'ANN@example.com', password: 'secret1' })).rejects.toMatchObject({
      error: 409,
    });
  });

  it('holds a new address to the sign-up allowlist', async () => {
    setSettings({ ALLOWED_DOMAINS: ['example.com'] });

    await expect(update({ email: 'ben@other.org', password: 'secret1' })).rejects.toMatchObject({
      error: 403,
      reason: "That email isn't allowed on this server.",
    });
    await update({ email: 'benjamin@example.com', password: 'secret1' });
    expect((await stored('ben')).emails[0].address).toBe('benjamin@example.com');
  });

  // A listed address is claimed by signing up with it: with VERIFY_EMAILS off nothing proves
  // who owns it, and the next restart would make the account an admin.
  it('leaves a player unable to take a listed address', async () => {
    setSettings({ ADMIN_EMAILS: ['boss@example.com'] });

    // The same words as for an address off the allowlist, so a refusal never tells a player
    // which addresses belong to an admin.
    await expect(update({ email: 'Boss@example.com', password: 'secret1' })).rejects.toMatchObject({
      error: 403,
      reason: "That email isn't allowed on this server.",
    });
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
  });

  // The refusal is not tied to VERIFY_EMAILS: an unverified listed address would not make
  // an admin with it on, but taking one stays a way to block its owner from signing up.
  it('leaves a player unable to take a listed address while VERIFY_EMAILS is on', async () => {
    await configure({ ADMIN_EMAILS: ['boss@example.com'], VERIFY_EMAILS: true });

    await expect(update({ email: 'Boss@example.com', password: 'secret1' })).rejects.toMatchObject({
      error: 403,
      reason: "That email isn't allowed on this server.",
    });
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
  });

  it('writes neither field when the email is refused', async () => {
    await expect(
      update({ name: 'Benjamin', email: 'benjamin@example.com', password: 'guess' })
    ).rejects.toMatchObject({ error: 403 });
    expect((await stored('ben')).profile.name).toBe('ben');
  });

  // The rename is written first, so an address that fails at the last moment takes it back.
  it('keeps the old name when replacing the address fails', async () => {
    vi.spyOn(Accounts, 'replaceEmailAsync').mockRejectedValueOnce(
      new Meteor.Error(403, 'Email already exists.')
    );

    await expect(
      update({ name: 'Benjamin', email: 'benjamin@example.com', password: 'secret1' })
    ).rejects.toMatchObject({ error: 403 });
    expect((await stored('ben')).profile.name).toBe('ben');
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
  });

  // The old name is free from the rename on; an account that takes it before the address
  // fails keeps it, and ben keeps the new one, so no two accounts share a name.
  it('keeps the new name when another account took the old one before the address failed', async () => {
    vi.spyOn(Accounts, 'replaceEmailAsync').mockImplementationOnce(async () => {
      await Meteor.users.insertAsync({
        _id: 'other',
        profile: { name: 'ben' },
        emails: [{ address: 'other@example.com', verified: true }],
      });
      throw new Meteor.Error(403, 'Email already exists.');
    });

    await expect(
      update({ name: 'Benjamin', email: 'benjamin@example.com', password: 'secret1' })
    ).rejects.toMatchObject({ error: 403 });
    expect((await stored('ben')).profile.name).toBe('Benjamin');
    expect((await stored('other')).profile.name).toBe('ben');
  });
});

describe('updateProfile — an admin', () => {
  // With VERIFY_EMAILS off, admins are the accounts listed when the server started.
  beforeEach(() => setAdminsAtStartup(['ben']));

  it('cannot move off ADMIN_EMAILS', async () => {
    setSettings({ ADMIN_EMAILS: ['ben@example.com'] });

    await expect(
      update({ email: 'benjamin@example.com', password: 'secret1' })
    ).rejects.toMatchObject({ error: 409 });
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
  });

  it('can move to another listed address while VERIFY_EMAILS is off', async () => {
    setSettings({ ADMIN_EMAILS: ['ben@example.com', 'boss@example.com'] });

    await update({ email: 'boss@example.com', password: 'secret1' });

    expect((await stored('ben')).emails[0].address).toBe('boss@example.com');
  });

  // The new address starts unverified, and under VERIFY_EMAILS that is no admin rights.
  it('cannot move even to a listed address while VERIFY_EMAILS is on', async () => {
    await configure({ ADMIN_EMAILS: ['ben@example.com', 'boss@example.com'], VERIFY_EMAILS: true });

    await expect(update({ email: 'boss@example.com', password: 'secret1' })).rejects.toMatchObject({
      error: 409,
    });
  });
});

describe('updateProfile — under VERIFY_EMAILS', () => {
  beforeEach(() => configure({ VERIFY_EMAILS: true }));

  it('sends the verification email for the new address and says so', async () => {
    const result = await update({ email: 'benjamin@example.com', password: 'secret1' });

    expect(result).toEqual({ verificationSent: true });
    expect(accountsHooks().verificationEmails).toEqual(['ben']);
  });

  it('refuses an email change it could not verify, writing nothing', async () => {
    const previous = process.env.MAIL_URL;
    delete process.env.MAIL_URL;
    Meteor.isDevelopment = false;
    try {
      await expect(
        update({ email: 'benjamin@example.com', password: 'secret1' })
      ).rejects.toMatchObject({ error: 409 });
    } finally {
      Meteor.isDevelopment = true;
      if (previous !== undefined) process.env.MAIL_URL = previous;
    }
    expect((await stored('ben')).emails[0].address).toBe('ben@example.com');
    expect(accountsHooks().verificationEmails).toEqual([]);
  });

  it('sends nothing for a rename alone', async () => {
    expect(await update({ name: 'Benjamin' })).toEqual({ verificationSent: false });
    expect(accountsHooks().verificationEmails).toEqual([]);
  });
});

// A user's own robot shape, kept on the account beside the username. No password, and no
// write anywhere else: every robot reads its player's shape live from the account.
describe('setRobotShape', () => {
  const setShape = (shape) => Meteor.callAsync('setRobotShape', { shape });
  afterEach(() => vi.restoreAllMocks());

  it('refuses an anonymous caller', async () => {
    logout();
    await expect(setShape('dart')).rejects.toMatchObject({ error: 401 });
    expect((await stored('ben')).profile).toEqual({ name: 'ben' });
  });

  it.each(['tank', 'Dart', ' dart', 'robots/dart'])(
    'refuses a shape not on the list (%j), keeping the one stored',
    async (shape) => {
      await setShape('drop');

      await expect(setShape(shape)).rejects.toMatchObject({
        error: 400,
        reason: 'Unknown robot shape.',
      });
      expect((await stored('ben')).profile.robotShape).toBe('drop');
    }
  );

  it('refuses a shape that is not a string', async () => {
    await expect(setShape(null)).rejects.toMatchObject({ error: 400 });
    expect((await stored('ben')).profile).toEqual({ name: 'ben' });
  });

  it('sets a shape, changes it, and clears it with an empty string', async () => {
    await setShape('dart');
    expect((await stored('ben')).profile).toEqual({ name: 'ben', robotShape: 'dart' });

    await setShape('rover');
    expect((await stored('ben')).profile).toEqual({ name: 'ben', robotShape: 'rover' });

    await setShape('');
    expect((await stored('ben')).profile).toEqual({ name: 'ben' });
  });

  it('clears a preference that was never set without an error', async () => {
    await setShape('');
    expect((await stored('ben')).profile).toEqual({ name: 'ben' });
  });

  it('asks for no password and changes nothing but the shape on the account', async () => {
    const before = await stored('ben');
    const ann = await stored('ann');

    await setShape('plow');

    expect(await stored('ben')).toEqual({
      ...before,
      profile: { ...before.profile, robotShape: 'plow' },
    });
    expect(await stored('ann')).toEqual(ann);
  });

  it("shows a listed account's new shape in the rankings at once, and its removal", async () => {
    await Games.insertAsync({ winner: 'ben', winnerUserId: 'ben' });
    await buildHighscores();
    expect(await Highscores.findOneAsync({ type: 'mostWon' })).not.toHaveProperty('robotShape');

    await setShape('rover');
    expect(await Highscores.findOneAsync({ type: 'mostWon' })).toMatchObject({
      name: 'ben',
      robotShape: 'rover',
    });

    await setShape('');
    expect(await Highscores.findOneAsync({ type: 'mostWon' })).not.toHaveProperty('robotShape');
  });

  it('leaves the rankings alone for an account on no list, and for the shape it has', async () => {
    await Games.insertAsync({ winner: 'ann', winnerUserId: 'ann' });
    await buildHighscores();
    const rows = await Highscores.find().fetchAsync();

    // ben is on no list; the rows are replaced by a rebuild, so the same ids mean none ran.
    await setShape('rover');
    expect(await Highscores.find().fetchAsync()).toEqual(rows);

    await Games.insertAsync({ winner: 'ben', winnerUserId: 'ben' });
    await buildHighscores();
    const listed = await Highscores.find().fetchAsync();
    await setShape('rover');
    expect(await Highscores.find().fetchAsync()).toEqual(listed);
  });

  it('writes no seat, game or chat line', async () => {
    const gameId = await Games.insertAsync({ userId: 'ben', started: true });
    await Players.insertAsync({ gameId, userId: 'ben', name: 'ben', robotId: '0' });
    const players = vi.spyOn(Players, 'updateAsync');
    const games = vi.spyOn(Games, 'updateAsync');

    await setShape('dart');

    expect(players).not.toHaveBeenCalled();
    expect(games).not.toHaveBeenCalled();
    expect(await Players.findOneAsync({ gameId })).not.toHaveProperty('robotShape');
    expect(await Chat.find({}).countAsync()).toBe(0);
  });
});
