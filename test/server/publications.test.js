// Publications are cursor factories, so these run the real handler with `this.userId`
// bound the way the DDP layer binds it and assert on what the cursor yields. Three of them
// are security-relevant and all are pinned here: `cards` sends the subscriber only their
// own hand, and `onlineUsers`, `userNames` and `adminUsers` are the only ones that hand out
// documents belonging to somebody else — so they are the ones whose *fields* have to be
// asserted, not just which documents come back. `adminGames` sends only to an admin, and
// its fields are pinned too, so the turn's bookkeeping never reaches a browser.
// `joinRequests` sends a denied, dismissed or left row only to its own user and the owner.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import {
  loginAs,
  logout,
  registeredPublications,
  resetFakeCollections,
  runPublication,
  setSettings,
} from '../setup.js';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Games } from '../../collections/games.ts';
import { Highscores } from '../../collections/highscores.ts';
import { JoinRequests } from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import { GameState } from '../../both/gamestate.ts';
import { markBooted } from '../../server/boot.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';

beforeEach(() => resetFakeCollections());

// The `players` publication starts the nudge without awaiting it, so a test that wants to
// see the result has to let the microtask queue drain first.
const flushNudge = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('publication registration', () => {
  it('registers every publication the client subscribes to', () => {
    expect(registeredPublications()).toEqual([
      'adminGames',
      'adminUsers',
      'cards',
      'chat',
      'game',
      'games',
      'highscores',
      'joinRequests',
      'onlineUsers',
      'players',
      'userNames',
    ]);
  });
});

describe('games', () => {
  beforeEach(() => loginAs('viewer'));

  it('sends a logged-out subscriber nothing, and marks it ready', async () => {
    logout();
    const ready = vi.fn();

    expect(await runPublication('games', { ready })).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });

  // A game still waiting or running is the one somebody is about to open from the list, so
  // none of them is ever left out, however many newer games there are.
  it('publishes every open and running game, however many newer games there are', async () => {
    await Games.insertAsync({ name: 'open', started: false, submitted: 1 });
    await Games.insertAsync({ name: 'running', started: true, submitted: 2 });
    for (let i = 0; i < 10; i++) {
      await Games.insertAsync({
        name: `done ${i}`,
        started: true,
        winner: 'ann',
        submitted: 100 + i,
        stopped: 200 + i,
      });
    }

    const names = (await runPublication('games')).fetch().map((g) => g.name);

    expect(names).toEqual(expect.arrayContaining(['open', 'running']));
    expect(names).toHaveLength(12);
  });

  // The list shows the ten that ended last, so those are the ten it is sent: when a game was
  // created says nothing about when it ended.
  it('publishes the ten most recently finished games, not the ten newest created', async () => {
    for (let i = 0; i < 12; i++) {
      await Games.insertAsync({
        name: `done ${i}`,
        started: true,
        winner: 'ann',
        submitted: 1000 + i,
        // The first created ended last.
        stopped: 2000 - i,
      });
    }

    const names = (await runPublication('games')).fetch().map((g) => g.name);

    expect(names.sort()).toEqual(
      [
        'done 0',
        'done 1',
        'done 2',
        'done 3',
        'done 4',
        'done 5',
        'done 6',
        'done 7',
        'done 8',
        'done 9',
      ].sort()
    );
  });

  it('publishes every game when there are fewer than ten', async () => {
    await Games.insertAsync({ name: 'only', submitted: 1 });

    expect((await runPublication('games')).fetch()).toHaveLength(1);
  });

  // Server-side turn bookkeeping: several kilobytes of players, cards and deck that no
  // template reads, on a publication that ships whole documents to everyone.
  it('withholds the segment snapshot and keeps the rest of the document', async () => {
    await Games.insertAsync({
      name: 'only',
      submitted: 1,
      step: 4,
      segmentSnapshot: { segment: 'play', players: [{ _id: 'p1' }] },
    });

    const [published] = (await runPublication('games')).fetch();

    expect(published.segmentSnapshot).toBeUndefined();
    expect(published).toMatchObject({ name: 'only', step: 4 });
  });
});

// The feed for a page whose game is not in the one above: it finished before the last ten.
describe('game', () => {
  beforeEach(() => loginAs('viewer'));

  it('sends a logged-out subscriber nothing, and marks it ready', async () => {
    logout();
    const ready = vi.fn();

    expect(await runPublication('game', { ready }, 'g1')).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });

  it('publishes the one game asked for, however old, and no other', async () => {
    const ids = [];
    for (let i = 0; i < 12; i++) {
      ids.push(
        await Games.insertAsync({
          name: `game ${i}`,
          started: true,
          winner: 'ann',
          submitted: 1000 + i,
          stopped: 2000 + i,
        })
      );
    }
    // The first to finish: `games` stopped sending it two finished games ago.
    const newest = (await runPublication('games')).fetch().map((g) => g._id);
    expect(newest).not.toContain(ids[0]);

    const games = (await runPublication('game', {}, ids[0])).fetch();

    expect(games.map((g) => g.name)).toEqual(['game 0']);
  });

  it('publishes nothing for an id that names no game', async () => {
    await Games.insertAsync({ name: 'only', submitted: 1 });

    expect((await runPublication('game', {}, 'no-such-game')).fetch()).toEqual([]);
  });

  // The same projection as `games`, so the two are one document to the client.
  it('withholds the segment snapshot and keeps the rest of the document', async () => {
    const gameId = await Games.insertAsync({
      name: 'only',
      submitted: 1,
      step: 4,
      segmentSnapshot: { segment: 'play', players: [{ _id: 'p1' }] },
    });

    const [published] = (await runPublication('game', {}, gameId)).fetch();

    expect(published.segmentSnapshot).toBeUndefined();
    expect(published).toMatchObject({ name: 'only', step: 4 });
  });
});

describe('chat', () => {
  beforeEach(() => loginAs('viewer'));

  it('sends a logged-out subscriber nothing, and marks it ready', async () => {
    logout();
    const ready = vi.fn();

    expect(await runPublication('chat', { ready }, 'g1')).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });

  it('publishes only the last hundred messages of the requested game', async () => {
    for (let i = 0; i < 150; i++) {
      await Chat.insertAsync({ gameId: 'g1', message: `m${i}`, submitted: i });
    }
    await Chat.insertAsync({ gameId: 'g2', message: 'elsewhere', submitted: 0 });

    const chat = (await runPublication('chat', {}, 'g1')).fetch();

    expect(chat).toHaveLength(100);
    expect(chat[0].message).toBe('m50');
    expect(chat.at(-1).message).toBe('m149');
  });

  // The window is the hundred newest by `submitted`, not the hundred stored last: Mongo does
  // not promise that an unsorted read comes back in insertion order.
  it('publishes the hundred newest messages, whatever order they were stored in', async () => {
    const order = Array.from({ length: 150 }, (_, i) => (i * 37) % 150);
    for (const i of order) {
      await Chat.insertAsync({ gameId: 'g1', message: `m${i}`, submitted: i });
    }

    const chat = (await runPublication('chat', {}, 'g1')).fetch();

    expect(chat.map((c) => c.submitted).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 100 }, (_, i) => 50 + i)
    );
  });

  it('publishes every message that shares the oldest time in the window', async () => {
    for (let i = 0; i < 99; i++) {
      await Chat.insertAsync({ gameId: 'g1', message: `m${i}`, submitted: 100 + i });
    }
    for (let i = 0; i < 3; i++) {
      await Chat.insertAsync({ gameId: 'g1', message: `tie${i}`, submitted: 50 });
    }
    await Chat.insertAsync({ gameId: 'g1', message: 'older', submitted: 10 });

    const chat = (await runPublication('chat', {}, 'g1')).fetch();

    expect(chat).toHaveLength(102);
    expect(chat.filter((c) => c.submitted === 50)).toHaveLength(3);
    expect(chat.some((c) => c.message === 'older')).toBe(false);
  });

  it('publishes everything when the game has fewer than a hundred messages', async () => {
    for (let i = 0; i < 3; i++) {
      await Chat.insertAsync({ gameId: 'g1', message: `m${i}`, submitted: i });
    }

    expect((await runPublication('chat', {}, 'g1')).fetch()).toHaveLength(3);
  });

  it('publishes nothing for a game with no messages', async () => {
    expect((await runPublication('chat', {}, 'empty')).fetch()).toEqual([]);
  });
});

describe('userNames', () => {
  const account = (_id, profile = {}) =>
    Meteor.users.insertAsync({
      _id,
      profile: { name: `Player ${_id}`, ...profile },
      emails: [{ address: `${_id}@example.com`, verified: true }],
      status: { online: false, lastLogin: { ipAddr: '203.0.113.7' } },
      services: { password: { bcrypt: '$2b$10$notarealhash' } },
    });

  it('sends every account, online or not, with its username and nothing else', async () => {
    await loginAs('viewer');
    await account('other');

    const users = (await runPublication('userNames')).fetch();

    expect(users.find((u) => u._id === 'other')).toEqual({
      _id: 'other',
      profile: { name: 'Player other' },
    });
    expect(users.map((u) => u._id).sort()).toEqual(['other', 'viewer']);
  });

  // The board draws each robot in its account's shape, read live as the name is.
  it("sends the account's robot shape beside the username, and no other profile key", async () => {
    await loginAs('viewer');
    await account('other', { robotShape: 'dart', bio: 'not for others' });

    const users = (await runPublication('userNames')).fetch();

    expect(users.find((u) => u._id === 'other')).toEqual({
      _id: 'other',
      profile: { name: 'Player other', robotShape: 'dart' },
    });
  });

  it('sends a logged-out subscriber nothing, and marks it ready', async () => {
    await account('other');
    logout();
    const ready = vi.fn();

    expect(await runPublication('userNames', { ready })).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });
});

describe('onlineUsers', () => {
  // A user document as accounts-password and mizzao:user-status actually leave it: the
  // bcrypt hash, the resume login tokens, the forgot-password and email-verification
  // tokens, and the IP address and user agent of the last login. Every one of these was
  // going to every connected browser before the projection was added, so the fixture
  // carries them all and the assertions below are what pins them in.
  const seatUser = (_id, status, profile = {}) =>
    Meteor.users.insertAsync({
      _id,
      profile: { name: `Player ${_id}`, ...profile },
      emails: [{ address: `${_id}@example.com`, verified: true }],
      status,
      services: {
        password: {
          bcrypt: '$2b$10$notarealhash',
          reset: { token: 'reset-token', email: `${_id}@example.com` },
        },
        resume: { loginTokens: [{ hashedToken: 'resume-token' }] },
        email: { verificationTokens: [{ token: 'verify-token' }] },
      },
    });

  it('publishes only users currently marked online', async () => {
    await loginAs('viewer');
    await seatUser('on', { online: true });
    await seatUser('off', { online: false });
    await seatUser('never', {});

    const users = (await runPublication('onlineUsers')).fetch();

    expect(users.map((u) => u._id).sort()).toEqual(['on', 'viewer']);
  });

  it('sends a display name and presence, and nothing else', async () => {
    await loginAs('viewer');
    await seatUser('other', {
      online: true,
      idle: true,
      lastActivity: new Date(0),
      lastLogin: { date: new Date(0), ipAddr: '203.0.113.7', userAgent: 'Firefox' },
    });

    const other = (await runPublication('onlineUsers')).fetch().find((u) => u._id === 'other');

    expect(other).toEqual({
      _id: 'other',
      profile: { name: 'Player other' },
      status: { online: true, idle: true },
    });
  });

  // Meteor merges this feed and `userNames` per top-level field, so both have to send the
  // whole of `profile` the client reads, or an online user's robot shape could go missing.
  it("sends the account's robot shape too, as `userNames` does, and no other profile key", async () => {
    await loginAs('viewer');
    await seatUser('other', { online: true }, { robotShape: 'rover', bio: 'not for others' });

    const other = (await runPublication('onlineUsers')).fetch().find((u) => u._id === 'other');

    expect(other).toEqual({
      _id: 'other',
      profile: { name: 'Player other', robotShape: 'rover' },
      status: { online: true },
    });
  });

  it('leaks no credential material for any published user', async () => {
    await loginAs('viewer');
    await seatUser('other', {
      online: true,
      lastLogin: { ipAddr: '203.0.113.7', userAgent: 'Firefox' },
    });

    const published = JSON.stringify((await runPublication('onlineUsers')).fetch());

    for (const secret of [
      'notarealhash',
      'reset-token',
      'resume-token',
      'verify-token',
      'other@example.com',
      '203.0.113.7',
      'Firefox',
    ]) {
      expect(published).not.toContain(secret);
    }
  });

  it('publishes nothing at all to a logged-out subscriber', async () => {
    logout();
    await seatUser('on', { online: true });
    const ready = vi.fn();

    // The handler returns no cursor; it marks the subscription ready so the client stops
    // waiting rather than leaving it hanging.
    expect(await runPublication('onlineUsers', { ready })).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });
});

describe('adminUsers', () => {
  const ADMIN = { _id: 'admin', emails: [{ address: 'admin@example.com', verified: true }] };

  // As accounts-password and mizzao:user-status leave a real document, like the
  // `onlineUsers` fixture: every secret the projection has to keep on the server.
  const insertUser = (_id, status) =>
    Meteor.users.insertAsync({
      _id,
      createdAt: new Date(0),
      profile: { name: `Player ${_id}` },
      emails: [{ address: `${_id}@example.com`, verified: false }],
      ...(status ? { status } : {}),
      services: {
        password: {
          bcrypt: '$2b$10$notarealhash',
          reset: { token: 'reset-token', email: `${_id}@example.com` },
        },
        resume: { loginTokens: [{ hashedToken: 'resume-token' }] },
        email: { verificationTokens: [{ token: 'verify-token' }] },
      },
    });

  // The publication relays the cursor under its own collection name instead of returning
  // it, so what goes out is exactly what it hands `this.added`.
  async function subscribe() {
    const sent = [];
    const ready = vi.fn();
    const returned = await runPublication('adminUsers', {
      added: (collection, _id, fields) => sent.push({ collection, _id, ...fields }),
      ready,
    });
    return { sent, ready, returned };
  }

  beforeEach(() => setSettings({ ADMIN_EMAILS: ['admin@example.com'] }));
  afterEach(() => setSettings());

  it('sends nothing to a logged-out subscriber, and says it is ready', async () => {
    logout();
    await insertUser('other', { online: true });

    const { sent, ready, returned } = await subscribe();

    expect(returned).toBeUndefined();
    expect(sent).toEqual([]);
    expect(ready).toHaveBeenCalled();
  });

  it('sends nothing to a player who is not an admin', async () => {
    await loginAs({ _id: 'player', emails: [{ address: 'player@example.com', verified: true }] });
    await insertUser('other', { online: true });

    const { sent, ready } = await subscribe();

    expect(sent).toEqual([]);
    expect(ready).toHaveBeenCalled();
  });

  it('sends every account to an admin, offline and never-logged-in ones included', async () => {
    await loginAs(ADMIN);
    await insertUser('on', { online: true });
    await insertUser('off', { online: false });
    await insertUser('never');

    const { sent, ready } = await subscribe();

    expect(sent.map((u) => u._id).sort()).toEqual(['admin', 'never', 'off', 'on']);
    expect(ready).toHaveBeenCalled();
  });

  // Into `Meteor.users`, an online user's `status` from `onlineUsers` won over this one's at
  // the merge box — which merges per top-level field — and the last-login date was lost.
  it("sends into its own `adminUsers` collection, never into the client's Meteor.users", async () => {
    await loginAs(ADMIN);
    await insertUser('other', { online: true });

    const { sent } = await subscribe();

    expect(new Set(sent.map((u) => u.collection))).toEqual(new Set(['adminUsers']));
  });

  it('sends the address, name, dates and presence, and nothing else', async () => {
    await loginAs(ADMIN);
    await insertUser('other', {
      online: true,
      idle: true,
      lastActivity: new Date(0),
      lastLogin: { date: new Date(1000), ipAddr: '203.0.113.7', userAgent: 'Firefox' },
    });

    const other = (await subscribe()).sent.find((u) => u._id === 'other');

    expect(other).toEqual({
      collection: 'adminUsers',
      _id: 'other',
      createdAt: new Date(0),
      profile: { name: 'Player other' },
      emails: [{ address: 'other@example.com', verified: false }],
      status: { online: true, idle: true, lastLogin: { date: new Date(1000) } },
    });
  });

  it('leaks no credential material and no network details', async () => {
    await loginAs(ADMIN);
    await insertUser('other', {
      online: true,
      lastLogin: { date: new Date(0), ipAddr: '203.0.113.7', userAgent: 'Firefox' },
    });

    const published = JSON.stringify((await subscribe()).sent);

    for (const secret of [
      'notarealhash',
      'reset-token',
      'resume-token',
      'verify-token',
      '203.0.113.7',
      'Firefox',
    ]) {
      expect(published).not.toContain(secret);
    }
  });
});

describe('adminGames', () => {
  const ADMIN = { _id: 'admin', emails: [{ address: 'admin@example.com', verified: true }] };

  beforeEach(() => setSettings({ ADMIN_EMAILS: ['admin@example.com'] }));
  afterEach(() => setSettings());

  // A running game as the turn chain leaves it, with the bookkeeping no browser should get.
  async function runningGame() {
    const game = await insertGame({
      name: 'Race',
      userId: 'ann',
      author: 'ann',
      submitted: 1000,
      lastStepAt: new Date(2000),
      resumeAttempts: 1,
      cardsToPlay: [{ cardId: 7, playerId: 'p' }],
      segmentSnapshot: { segment: 'play', players: [], cards: [], deck: null },
    });
    await insertPlayer(game._id, {
      userId: 'ann',
      name: 'ann',
      optionCards: { brakes: true },
      cards: [1, 2, 3, 4, 5],
    });
    return game;
  }

  async function subscribe() {
    const sent = [];
    const ready = vi.fn();
    const returned = await runPublication('adminGames', {
      added: (collection, _id, fields) => sent.push({ collection, _id, ...fields }),
      ready,
    });
    const of = (collection) => sent.filter((doc) => doc.collection === collection);
    return { sent, ready, returned, games: of('adminGames'), players: of('adminPlayers') };
  }

  it('sends nothing to a logged-out subscriber, and says it is ready', async () => {
    logout();
    await runningGame();

    const { sent, ready, returned } = await subscribe();

    expect(returned).toBeUndefined();
    expect(sent).toEqual([]);
    expect(ready).toHaveBeenCalled();
  });

  it('sends nothing to a player who is not an admin', async () => {
    await loginAs({ _id: 'player', emails: [{ address: 'player@example.com', verified: true }] });
    await runningGame();

    const { sent, ready } = await subscribe();

    expect(sent).toEqual([]);
    expect(ready).toHaveBeenCalled();
  });

  it('sends every game and every player row to an admin, under their own names', async () => {
    await loginAs(ADMIN);
    await runningGame();
    await insertGame({ name: 'Old', winner: 'Nobody', gamePhase: GameState.PHASE.ENDED });
    await insertGame({ name: 'Lobby', started: false });

    const { sent, games, players, ready } = await subscribe();

    expect(games.map((g) => g.name).sort()).toEqual(['Lobby', 'Old', 'Race']);
    expect(players).toHaveLength(1);
    expect(new Set(sent.map((d) => d.collection))).toEqual(new Set(['adminGames', 'adminPlayers']));
    expect(ready).toHaveBeenCalled();
  });

  it('sends what the screen shows of a game, and none of the turn bookkeeping', async () => {
    await loginAs(ADMIN);
    const game = await runningGame();

    const [sent] = (await subscribe()).games;

    expect(sent).toEqual({
      collection: 'adminGames',
      _id: game._id,
      name: 'Race',
      userId: 'ann',
      author: 'ann',
      submitted: 1000,
      started: true,
      gamePhase: GameState.PHASE.PROGRAM,
      playPhase: GameState.PLAY_PHASE.IDLE,
      programRound: 1,
      boardName: 'default',
      min_player: 1,
      max_player: 8,
      timedRounds: false,
      roundSeconds: 30,
      lastStepAt: new Date(2000),
      resumeAttempts: 1,
    });
  });

  it("sends who sits in a game, and nothing of the robot or the player's cards", async () => {
    await loginAs(ADMIN);
    const game = await runningGame();

    const [sent] = (await subscribe()).players;

    expect(sent).toEqual({
      collection: 'adminPlayers',
      _id: expect.any(String),
      gameId: game._id,
      userId: 'ann',
      name: 'ann',
    });
  });
});

describe('players', () => {
  beforeEach(() => loginAs('viewer'));

  it('sends a logged-out subscriber nothing, and marks it ready', async () => {
    logout();
    const ready = vi.fn();

    expect(await runPublication('players', { ready }, 'g1')).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });

  it('publishes every player of the requested game and no others', async () => {
    await Players.insertAsync({ gameId: 'g1', name: 'a' });
    await Players.insertAsync({ gameId: 'g1', name: 'b' });
    await Players.insertAsync({ gameId: 'g2', name: 'c' });

    const players = (await runPublication('players', {}, 'g1')).fetch();

    expect(players.map((p) => p.name).sort()).toEqual(['a', 'b']);
  });

  // Subscribing is what a browser does on /board/:id, and again when it reconnects after a
  // restart — so this is the wiring that saves a watching player the two-minute wait for
  // the stalled-turn sweep. What it does and does not resume is test/server/resume.test.js.
  it('nudges a turn that died with the previous process', async () => {
    const resume = vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
    markBooted(new Date('2026-08-27T12:00:00Z').getTime());
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      lastStepAt: new Date('2026-08-27T11:59:00Z'),
    });
    await insertPlayer(game._id, { userId: 'me' });
    await loginAs('me');

    (await runPublication('players', {}, game._id)).fetch();
    await flushNudge();

    expect(resume).toHaveBeenCalledWith(game._id);
    markBooted(0);
  });

  it('does not hold the subscription behind the nudge', async () => {
    let replayed = false;
    vi.spyOn(GameState, 'resumeAsync').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => ((replayed = true), resolve()), 50))
    );
    markBooted(new Date('2026-08-27T12:00:00Z').getTime());
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      lastStepAt: new Date('2026-08-27T11:59:00Z'),
    });
    await insertPlayer(game._id, { userId: 'me' });
    await loginAs('me');

    const players = (await runPublication('players', {}, game._id)).fetch();

    // The cursor is here and the replay is still running.
    expect(players).toHaveLength(1);
    expect(replayed).toBe(false);
    markBooted(0);
  });
});

describe('cards', () => {
  it('publishes only the subscriber’s own hand', async () => {
    await loginAs('me');
    await Cards.insertAsync({ gameId: 'g1', userId: 'me', handCards: [1, 2] });
    await Cards.insertAsync({ gameId: 'g1', userId: 'opponent', handCards: [3, 4] });

    const cards = (await runPublication('cards', {}, 'g1')).fetch();

    expect(cards).toHaveLength(1);
    expect(cards[0].handCards).toEqual([1, 2]);
  });

  it('does not leak another game’s hand to the same user', async () => {
    await loginAs('me');
    await Cards.insertAsync({ gameId: 'g1', userId: 'me', handCards: [1] });
    await Cards.insertAsync({ gameId: 'g2', userId: 'me', handCards: [9] });

    const cards = (await runPublication('cards', {}, 'g1')).fetch();

    expect(cards.map((c) => c.handCards)).toEqual([[1]]);
  });

  it('publishes nothing to an anonymous subscriber', async () => {
    await Cards.insertAsync({ gameId: 'g1', userId: 'someone', handCards: [1] });

    // `this.userId` is null, and no Cards document carries a null userId.
    expect((await runPublication('cards', { userId: null }, 'g1')).fetch()).toEqual([]);
  });
});

describe('joinRequests', () => {
  const request = (gameId, userId, status) =>
    JoinRequests.insertAsync({
      _id: `${gameId}:${userId}`,
      gameId,
      userId,
      name: userId,
      status,
      askedAt: 1000,
      answeredAt: status === 'pending' ? null : 2000,
    });

  // `ann` owns both games. Somebody else's row in each state, and a row in another game.
  async function seed() {
    const game = await insertGame({ userId: 'ann', author: 'ann' });
    const other = await insertGame({ userId: 'ann', author: 'ann' });
    await request(game._id, 'cat', 'pending');
    await request(game._id, 'dan', 'approved');
    await request(game._id, 'eve', 'denied');
    await request(game._id, 'fay', 'dismissed');
    await request(game._id, 'hal', 'left');
    await request(other._id, 'gus', 'pending');
    return game;
  }

  const sentTo = async (gameId) =>
    (await runPublication('joinRequests', {}, gameId))
      .fetch()
      .map((row) => row.userId)
      .sort();

  it('sends nothing to a logged-out subscriber, and says it is ready', async () => {
    const game = await seed();
    logout();
    const ready = vi.fn();

    expect(await runPublication('joinRequests', { ready }, game._id)).toBeUndefined();
    expect(ready).toHaveBeenCalled();
  });

  it("sends a signed-in stranger the game's pending and approved rows: no other game's, and nobody's denied, dismissed or left one", async () => {
    const game = await seed();
    await loginAs('bob');

    expect(await sentTo(game._id)).toEqual(['cat', 'dan']);
  });

  it.each(['pending', 'approved', 'denied', 'dismissed', 'left'])(
    'sends a guest their own %s row',
    async (status) => {
      const game = await seed();
      await request(game._id, 'bob', status);
      await loginAs('bob');

      expect(await sentTo(game._id)).toEqual(['bob', 'cat', 'dan']);
    }
  );

  it("sends the owner every row of the game, and no other game's", async () => {
    const game = await seed();
    await loginAs('ann');

    expect(await sentTo(game._id)).toEqual(['cat', 'dan', 'eve', 'fay', 'hal']);
  });

  it('sends nothing for a game that does not exist', async () => {
    await seed();
    await loginAs('bob');

    expect(await sentTo('gone')).toEqual([]);
  });
});

describe('highscores', () => {
  it('publishes the whole collection', async () => {
    await Highscores.insertAsync({ type: 'mostWon', name: 'ann', value: 3, rank: 1 });
    await Highscores.insertAsync({ type: 'mostPlayed', name: 'bob', value: 7, rank: 1 });

    expect((await runPublication('highscores')).fetch()).toHaveLength(2);
  });
});
