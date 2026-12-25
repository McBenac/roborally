// The indexes the server makes at startup, and what the unique one means for a join.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { loginAs, resetFakeCollections, runStartup } from '../setup.js';
import { joinGameAsync } from '../../both/methods/games.ts';
import { Cards } from '../../collections/cards.ts';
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
