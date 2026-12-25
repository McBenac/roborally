// The indexes the server makes at startup, and what the unique one means for a join.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { loginAs, resetFakeCollections, runStartup } from '../setup.js';
import { joinGameAsync } from '../../both/methods/games.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Games } from '../../collections/games.ts';
import { JoinRequests } from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import { ensureIndexesAsync } from '../../server/indexes.ts';

const call = (name, ...args) => Meteor.callAsync(name, ...args);

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('ensureIndexesAsync', () => {
  it('makes one player row per account and game unique', async () => {
    const createIndex = vi.spyOn(Players, 'createIndexAsync');

    await ensureIndexesAsync();

    expect(createIndex).toHaveBeenCalledWith({ gameId: 1, userId: 1 }, { unique: true });
  });

  it('makes one cards row per seat unique', async () => {
    const createIndex = vi.spyOn(Cards, 'createIndexAsync');

    await ensureIndexesAsync();

    expect(createIndex).toHaveBeenCalledWith({ playerId: 1 }, { unique: true });
  });

  // The keys the hot reads select or sort on: a seat's hand and the deck in every register of
  // the turn chain, a game's join requests, a room's newest chat lines, the finished games the
  // lobby lists, and the started games the cron sweeps read every minute.
  it('makes an index for each collection the game reads by game or by phase', async () => {
    const made = [Cards, Decks, JoinRequests, Chat, Games].map((collection) => [
      collection,
      vi.spyOn(collection, 'createIndexAsync'),
    ]);
    const keysOn = (collection) =>
      made.find(([c]) => c === collection)[1].mock.calls.map(([keys]) => keys);

    await ensureIndexesAsync();

    expect(keysOn(Cards)).toContainEqual({ gameId: 1, userId: 1 });
    expect(keysOn(Decks)).toContainEqual({ gameId: 1 });
    expect(keysOn(JoinRequests)).toContainEqual({ gameId: 1 });
    expect(keysOn(Chat)).toContainEqual({ gameId: 1, submitted: -1 });
    expect(keysOn(Games)).toContainEqual({ stopped: -1 });
    expect(keysOn(Games)).toContainEqual({ started: 1, gamePhase: 1 });
  });

  // An index that cannot be built (one of the same name with other options, say) costs
  // speed, not correctness, so it is no reason to keep the server down.
  it('warns and makes the rest when one of them cannot be made', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Chat, 'createIndexAsync').mockRejectedValue(new Error('IndexOptionsConflict'));
    const games = vi.spyOn(Games, 'createIndexAsync');

    await expect(ensureIndexesAsync()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('chat'));
    expect(games).toHaveBeenCalledWith({ started: 1, gamePhase: 1 });
  });

  it('runs at startup', async () => {
    const createIndex = vi.spyOn(Players, 'createIndexAsync');

    await runStartup();

    expect(createIndex).toHaveBeenCalledWith({ gameId: 1, userId: 1 }, { unique: true });
  });

  it('warns and lets the server start when old rows already break the index', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 2; i++) {
      await Players.insertAsync({
        gameId: 'g',
        userId: 'u',
        name: 'u',
        position: { x: -1, y: -1 },
      });
    }

    await expect(ensureIndexesAsync()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('players'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Remove the second player row'));
  });

  it('gives no advice to remove rows when the index fails for another reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Players, 'createIndexAsync').mockRejectedValueOnce(new Error('not authorized'));

    await expect(ensureIndexesAsync()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      'Unique index on players (gameId, userId) not created: not authorized.'
    );
  });

  it('warns about the cards rows too, and still makes the players index', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 2; i++) {
      await Cards.insertAsync({ gameId: 'g', playerId: 'p', userId: 'u', handCards: [] });
    }
    const createIndex = vi.spyOn(Players, 'createIndexAsync');

    await expect(ensureIndexesAsync()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cards'));
    expect(createIndex).toHaveBeenCalledWith({ gameId: 1, userId: 1 }, { unique: true });
  });

  it('makes the cards index when old player rows break theirs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 2; i++) {
      await Players.insertAsync({
        gameId: 'g',
        userId: 'u',
        name: 'u',
        position: { x: -1, y: -1 },
      });
    }
    const createIndex = vi.spyOn(Cards, 'createIndexAsync');

    await ensureIndexesAsync();

    expect(createIndex).toHaveBeenCalledWith({ playerId: 1 }, { unique: true });
  });
});

describe('two joins for the same account at once', () => {
  // The second insert is refused while the first join still checks its seat; that join
  // answers for the seat, and the second says it is already under way.
  it('seat it once, and only the join that wrote the seat answers for it', async () => {
    await ensureIndexesAsync();
    await loginAs();
    const gameId = await call('createGame', { name: 'twice' });
    const user = await loginAs();

    const [first, second] = await Promise.allSettled([
      joinGameAsync(gameId, user),
      joinGameAsync(gameId, user),
    ]);
    expect(first).toEqual({ status: 'fulfilled', value: true });
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { error: 409, reason: 'You are already joining this game.' },
    });

    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId, userId: user._id }).countAsync()).toBe(1);
  });
});
