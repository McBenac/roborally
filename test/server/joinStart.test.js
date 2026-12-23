// The lobby's moves that race each other: a player sitting down and the owner starting.
// Every seat the start reads gets a start point, and a seat that lands after that is given
// back. Kept apart from methods.test.js because these cases stub single writes to put one
// move inside another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { joinGameAsync } from '../../both/methods/games.ts';
import { Cards } from '../../collections/cards.ts';
import { Games } from '../../collections/games.ts';
import { Players } from '../../collections/players.ts';

const call = (name, ...args) => Meteor.callAsync(name, ...args);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

// The owner and one more player, made through the methods so every document is shaped
// as in play.
async function lobby({ maxPlayers } = {}) {
  const owner = await loginAs();
  const gameId = await call('createGame', { name: 'race' });
  if (maxPlayers) await Games.updateAsync(gameId, { $set: { max_player: maxPlayers } });
  await loginAs();
  await call('joinGame', { gameId });
  return { owner, gameId };
}

async function expectEveryRobotPlaced(gameId, count) {
  const players = await Players.find({ gameId }).fetchAsync();
  expect(players).toHaveLength(count);
  for (const player of players) {
    expect(player.start).toBeDefined();
    expect(player.robotId).toBeDefined();
  }
}

describe('a join beside the start', () => {
  it('is refused while the owner starts, and every robot gets a start point', async () => {
    const { owner, gameId } = await lobby();
    const late = await loginAs();
    await loginAs(owner._id);
    const start = call('startGame', { gameId });
    // Inside the pause before the game is marked started, after the start read its players.
    await pause(50);

    await expect(joinGameAsync(gameId, late)).rejects.toMatchObject({
      error: 403,
      reason: 'Game already started.',
    });
    await start;

    await expectEveryRobotPlaced(gameId, 2);
    expect(await Cards.find({ gameId, userId: late._id }).countAsync()).toBe(0);
  });

  it('gives the seat back when the start came between its read and its insert', async () => {
    const { owner, gameId } = await lobby();
    const late = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    let start;
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      await loginAs(owner._id);
      start = call('startGame', { gameId });
      await pause(50);
      return await insert(doc);
    });

    await expect(joinGameAsync(gameId, late)).rejects.toMatchObject({
      error: 403,
      reason: 'Game already started.',
    });
    await start;

    await expectEveryRobotPlaced(gameId, 2);
    expect(await Cards.find({ gameId, userId: late._id }).countAsync()).toBe(0);
    expect(await Players.find({ gameId, userId: late._id }).countAsync()).toBe(0);
  });

  it('is let in again after a start the seats refused', async () => {
    const owner = await loginAs();
    const gameId = await call('createGame', { name: 'race' });
    await Games.updateAsync(gameId, { $set: { min_player: 2 } });
    await expect(call('startGame', { gameId })).rejects.toMatchObject({
      error: 403,
      reason: 'Not enough players.',
    });

    await loginAs();
    await expect(call('joinGame', { gameId })).resolves.toBe(true);
    await loginAs(owner._id);
    await call('startGame', { gameId });

    await expectEveryRobotPlaced(gameId, 2);
  });

  it('seats no more players than the game holds when two join for the last seat', async () => {
    const { gameId } = await lobby({ maxPlayers: 3 });
    const a = await loginAs();
    const b = await loginAs();

    const results = await Promise.allSettled([joinGameAsync(gameId, a), joinGameAsync(gameId, b)]);

    const players = await Players.find({ gameId }).fetchAsync();
    expect(players.length).toBeLessThanOrEqual(3);
    // Whoever is not seated was told why, and left nothing behind.
    const seated = new Set(players.map((p) => p.userId));
    results.forEach((result, i) => {
      const user = [a, b][i];
      if (result.status === 'fulfilled') expect(seated.has(user._id)).toBe(true);
      else {
        expect(result.reason).toMatchObject({ error: 403, reason: 'Game is full.' });
        expect(seated.has(user._id)).toBe(false);
      }
    });
    expect(await Cards.find({ gameId }).countAsync()).toBe(players.length);
  });
});
