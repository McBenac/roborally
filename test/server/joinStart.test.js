// The lobby's moves that race each other: a player sitting down, the owner starting, the
// game going away. Every seat the start reads gets a start point, a seat that lands after
// that is given back, every seat has its cards row, and a removed game keeps no rows. Kept
// apart from methods.test.js because these cases stub single writes, or cut them off, to put
// one move inside another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import {
  crashAtWrite,
  loginAs,
  resetFakeCollections,
  runPublication,
  writeCount,
} from '../setup.js';
import { joinGameAsync } from '../../both/methods/games.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Games } from '../../collections/games.ts';
import { JoinRequests } from '../../collections/joinRequests.ts';
import { newPlayerDoc, Player, Players } from '../../collections/players.ts';
import { ensureIndexesAsync } from '../../server/indexes.ts';

const call = (name, ...args) => Meteor.callAsync(name, ...args);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => resetFakeCollections());
afterEach(() => {
  crashAtWrite(null);
  vi.restoreAllMocks();
});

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
    expect(player.joining).toBeUndefined();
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

describe('a second start', () => {
  const startLines = async (gameId) =>
    (await Chat.find({ gameId }).fetchAsync()).filter((c) => c.message.startsWith('Game started'));

  it('is refused when it reads the game after the first one claimed it', async () => {
    const { owner, gameId } = await lobby();
    await loginAs(owner._id);
    const first = call('startGame', { gameId });
    // Past the first start's claim, inside the pause before the game is marked started.
    await pause(50);

    await expect(call('startGame', { gameId })).rejects.toMatchObject({
      error: 409,
      reason: 'Game already started.',
    });
    await first;

    expect(await startLines(gameId)).toHaveLength(1);
    expect((await Games.findOneAsync(gameId)).started).toBe(true);
    await expectEveryRobotPlaced(gameId, 2);
  });

  it('goes ahead when the claim before it is one a server lost on the way', async () => {
    const { owner, gameId } = await lobby();
    await Games.updateAsync(gameId, {
      $set: { lastStepAt: new Date(Date.now() - 60_000) },
      $inc: { step: 1 },
    });
    await loginAs(owner._id);

    await call('startGame', { gameId });

    expect(await startLines(gameId)).toHaveLength(1);
    await expectEveryRobotPlaced(gameId, 2);
  });
});

describe('a join under way as the start reads the seats', () => {
  it('keeps a seat the start placed, and the game starts with it', async () => {
    const owner = await loginAs();
    const gameId = await call('createGame', { name: 'race' });
    await Games.updateAsync(gameId, { $set: { min_player: 2 } });
    const late = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    let start;
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const id = await insert(doc);
      // The start claims and places both seats before the join checks the game again.
      await loginAs(owner._id);
      start = call('startGame', { gameId });
      await pause(50);
      return id;
    });

    await expect(joinGameAsync(gameId, late)).resolves.toBe(true);
    await start;

    await expectEveryRobotPlaced(gameId, 2);
    expect(await Cards.find({ gameId }).countAsync()).toBe(2);
    expect((await Games.findOneAsync(gameId)).started).toBe(true);
  });

  it('reads the seats again when the join gave its seat back before it was placed', async () => {
    const owner = await loginAs();
    const gameId = await call('createGame', { name: 'race' });
    await Games.updateAsync(gameId, { $set: { min_player: 2 } });
    const late = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    const save = Player.prototype.saveAsync;
    let start;
    let join = null;
    let placing;
    const reachedPlacing = new Promise((resolve) => (placing = resolve));
    // The start has read both seats; the first save waits until the join has given its seat
    // back, so the second save finds no row.
    vi.spyOn(Player.prototype, 'saveAsync').mockImplementationOnce(async function () {
      placing();
      await join.catch(() => {});
      return await save.call(this);
    });
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const id = await insert(doc);
      await loginAs(owner._id);
      start = call('startGame', { gameId });
      await reachedPlacing;
      return id;
    });

    join = joinGameAsync(gameId, late);
    await expect(join).rejects.toMatchObject({ error: 403, reason: 'Game already started.' });
    await expect(start).rejects.toMatchObject({ error: 403, reason: 'Not enough players.' });

    const game = await Games.findOneAsync(gameId);
    expect(game.started).toBe(false);
    expect(game.lastStepAt).toBeNull();
    expect(await Players.find({ gameId }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId }).countAsync()).toBe(1);
  });
});

describe('the seat of a join that is still checking the game', () => {
  it('is published once its check found the lobby as it was', async () => {
    const { gameId } = await lobby();

    const published = (await runPublication('players', {}, gameId)).fetch();

    expect(published).toHaveLength(2);
    for (const player of published) expect(player.joining).toBeUndefined();
  });

  it('is out of the published seats and the deal when the start read the seats first', async () => {
    const { owner, gameId } = await lobby();
    const late = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    let published;
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      await loginAs(owner._id);
      const start = call('startGame', { gameId });
      // Past the start's claim and its read of the seats, before the game is marked started.
      await pause(50);
      const id = await insert(doc);
      // The join stops right after its insert while the game starts, the deal runs and the
      // board is on screen.
      await start;
      published = (await runPublication('players', {}, gameId)).fetch();
      return id;
    });

    await expect(joinGameAsync(gameId, late)).rejects.toMatchObject({
      error: 403,
      reason: 'Game already started.',
    });

    const game = await Games.findOneAsync(gameId);
    expect(game.started).toBe(true);
    await expectEveryRobotPlaced(gameId, 2);
    // The deal handed out only the two hands that are still there.
    const hands = (await Cards.find({ gameId }).fetchAsync()).map((c) => c.handCards);
    expect(hands).toHaveLength(2);
    const deck = (await Decks.findOneAsync({ gameId })).cards;
    expect([...deck, ...hands.flat()]).toHaveLength(game.deckSize);
    expect(published).toHaveLength(2);
    for (const player of published) expect(player.start).toBeDefined();
  });
});

describe('two joins for the same account, the second while the first writes its rows', () => {
  it('give the seat one cards row', async () => {
    await ensureIndexesAsync();
    await loginAs();
    const gameId = await call('createGame', { name: 'twice' });
    const user = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const id = await insert(doc);
      // The second join finds the seat, and no cards row yet.
      await joinGameAsync(gameId, user);
      return id;
    });

    await expect(joinGameAsync(gameId, user)).resolves.toBe(true);

    const player = await Players.findOneAsync({ gameId, userId: user._id });
    expect(await Cards.find({ playerId: player._id }).countAsync()).toBe(1);
  });

  // The second join lets the seat in and answers true; the owner's start claims the game
  // before it places the robots and before the first join checks. The first join then finds
  // the game started, but the seat is no longer its to take back.
  it('keep the seat the second one let in when a start comes before the first one checks', async () => {
    await ensureIndexesAsync();
    const owner = await loginAs();
    const gameId = await call('createGame', { name: 'twice' });
    const user = await loginAs();
    let release;
    const placing = new Promise((resolve) => (release = resolve));
    let placingStarted;
    const started = new Promise((resolve) => (placingStarted = resolve));
    const save = Player.prototype.saveAsync;
    vi.spyOn(Player.prototype, 'saveAsync').mockImplementation(async function () {
      placingStarted();
      await placing;
      return save.call(this);
    });
    const insert = Players.insertAsync.bind(Players);
    let second;
    let start;
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const id = await insert(doc);
      second = await joinGameAsync(gameId, user);
      await loginAs(owner._id);
      start = call('startGame', { gameId });
      await started;
      return id;
    });

    const first = await joinGameAsync(gameId, user);
    release();
    await start;

    expect(second).toBe(true);
    expect(first).toBe(true);
    const seat = await Players.findOneAsync({ gameId, userId: user._id });
    expect(seat).toBeDefined();
    expect(seat.start).toBeDefined();
    expect((await Games.findOneAsync(gameId)).started).toBe(true);
  });
});

describe('a join cut off between its two rows', () => {
  // The player row is the join's first write.
  async function cutOffJoin(gameId) {
    crashAtWrite(writeCount() + 1, 'after');
    await expect(call('joinGame', { gameId })).rejects.toThrow();
    crashAtWrite(null);
  }

  it('writes the cards row on the next try', async () => {
    const { gameId } = await lobby();
    const late = await loginAs();
    await cutOffJoin(gameId);

    await call('joinGame', { gameId });

    const player = await Players.findOneAsync({ gameId, userId: late._id });
    expect(await Cards.find({ playerId: player._id }).countAsync()).toBe(1);
    expect(player.joining).toBeUndefined();
  });

  it('gives the seat back on the next try when the game no longer has room for it', async () => {
    const { gameId } = await lobby();
    const late = await loginAs();
    await cutOffJoin(gameId);
    const lines = await Chat.find({ gameId }).countAsync();
    await Games.updateAsync(gameId, { $set: { max_player: 2 } });

    await expect(call('joinGame', { gameId })).rejects.toMatchObject({ error: 403 });

    expect(await Players.findOneAsync({ gameId, userId: late._id })).toBeUndefined();
    expect(await Cards.find({ userId: late._id }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(lines);
  });

  it('still gets a hand at the start when nobody tries again, and no card is lost', async () => {
    const { owner, gameId } = await lobby();
    await loginAs();
    await cutOffJoin(gameId);
    await loginAs(owner._id);

    await call('startGame', { gameId });

    const game = await Games.findOneAsync(gameId);
    const hands = (await Cards.find({ gameId }).fetchAsync()).map((c) => c.handCards);
    expect(hands).toHaveLength(3);
    for (const hand of hands) expect(hand).toHaveLength(9);
    const deck = (await Decks.findOneAsync({ gameId })).cards;
    const everyCard = [...deck, ...hands.flat()];
    expect(new Set(everyCard).size).toBe(everyCard.length);
    expect(everyCard).toHaveLength(game.deckSize);
  });
});

describe('a seated player joining again', () => {
  it('leaves no cards row and no chat line when the seat goes after the join read it', async () => {
    const { gameId } = await lobby();
    const user = await loginAs();
    await joinGameAsync(gameId, user);
    const seat = await Players.findOneAsync({ gameId, userId: user._id });
    const lines = await Chat.find({ gameId }).countAsync();
    const upsert = Cards.upsertAsync.bind(Cards);
    // The seat's two rows go, as a leave in another tab takes them, just before the join
    // writes the cards row.
    vi.spyOn(Cards, 'upsertAsync').mockImplementationOnce(async (...args) => {
      await Cards.removeAsync({ playerId: seat._id });
      await Players.removeAsync(seat._id);
      return await upsert(...args);
    });

    await expect(joinGameAsync(gameId, user)).rejects.toMatchObject({ error: 409 });

    expect(await Games.findOneAsync(gameId)).toBeDefined();
    expect(await Cards.find({ playerId: seat._id }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(lines);
  });
});

describe('the deal writing a missing cards row', () => {
  it('lets a join that writes it at the same moment through, with one row', async () => {
    await ensureIndexesAsync();
    const { owner, gameId } = await lobby();
    const late = await loginAs();
    crashAtWrite(writeCount() + 1, 'after');
    await expect(call('joinGame', { gameId })).rejects.toThrow();
    crashAtWrite(null);
    const seat = await Players.findOneAsync({ gameId, userId: late._id });
    let joined = false;
    // The player's next join writes the seat's cards row just before the deal writes it,
    // whichever way the deal writes it.
    for (const name of ['upsertAsync', 'insertAsync']) {
      const write = Cards[name].bind(Cards);
      vi.spyOn(Cards, name).mockImplementation(async (first, ...rest) => {
        if (!joined && first?.playerId === seat._id) {
          joined = true;
          await joinGameAsync(gameId, late);
        }
        return await write(first, ...rest);
      });
    }
    await loginAs(owner._id);

    await call('startGame', { gameId });

    expect(joined).toBe(true);
    const rows = await Cards.find({ playerId: seat._id }).fetchAsync();
    expect(rows).toHaveLength(1);
    expect(rows[0].handCards).toHaveLength(9);
  });
});

describe('a join beside the removal of the game', () => {
  it('is refused when the game went between its read and its insert, and leaves nothing', async () => {
    const { gameId } = await lobby();
    const late = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      await (await Games.findOneAsync(gameId)).removeWithChildrenAsync();
      return await insert(doc);
    });

    await expect(joinGameAsync(gameId, late)).rejects.toMatchObject({ error: 404 });

    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(0);
  });

  it('leaves no chat line when the game goes after the join checked it', async () => {
    const { gameId } = await lobby();
    const late = await loginAs();
    const chat = Chat.insertAsync.bind(Chat);
    // The whole removal, just before the join's chat line is written.
    vi.spyOn(Chat, 'insertAsync').mockImplementationOnce(async (doc) => {
      await (await Games.findOneAsync(gameId)).removeWithChildrenAsync();
      return await chat(doc);
    });

    await expect(joinGameAsync(gameId, late)).rejects.toMatchObject({ error: 404 });

    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(0);
  });

  it('leaves nothing when the game goes after a seated player rejoining read the seat', async () => {
    const { gameId } = await lobby();
    const user = await loginAs();
    await joinGameAsync(gameId, user);
    const lines = await Chat.find({ gameId }).countAsync();
    const upsert = Cards.upsertAsync.bind(Cards);
    // The whole removal, just before the join writes the seat's cards row.
    vi.spyOn(Cards, 'upsertAsync').mockImplementationOnce(async (...args) => {
      await (await Games.findOneAsync(gameId)).removeWithChildrenAsync();
      return await upsert(...args);
    });

    await expect(joinGameAsync(gameId, user)).rejects.toMatchObject({ error: 404 });

    expect(lines).toBeGreaterThan(0);
    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(0);
  });

  it('leaves nothing when it runs while the removal is under way', async () => {
    const { gameId } = await lobby();
    const late = await loginAs();
    const remove = Players.removeAsync.bind(Players);
    // The whole join, in the middle of the removal: after the player rows went, before the
    // game did. It finds the game and is seated, chat line and all, for a moment.
    vi.spyOn(Players, 'removeAsync').mockImplementationOnce(async (selector) => {
      const removed = await remove(selector);
      await joinGameAsync(gameId, late);
      return removed;
    });

    await (await Games.findOneAsync(gameId)).removeWithChildrenAsync();

    expect(await Games.findOneAsync(gameId)).toBeUndefined();
    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(0);
  });
});

describe('a seat a cut-off join left in a game that has started since', () => {
  // A started game of the owner and one player, with room for one more, and the seat of a
  // join that wrote its rows after the start's claim and was cut off before its last check.
  async function startedWithCutOffSeat() {
    const { owner, gameId } = await lobby({ maxPlayers: 3 });
    await loginAs(owner._id);
    await call('startGame', { gameId });
    const cutOff = await loginAs();
    const game = await Games.findOneAsync(gameId);
    const playerId = await Players.insertAsync({
      ...newPlayerDoc(gameId, cutOff._id, 'cut', game.boardName),
      joining: true,
    });
    await Cards.insertAsync({ gameId, playerId, userId: cutOff._id });
    return { owner, gameId, cutOff, playerId };
  }

  it('does not keep its account from asking for a seat, and goes with its cards row', async () => {
    const { gameId, cutOff, playerId } = await startedWithCutOffSeat();
    await loginAs(cutOff._id);

    await call('requestJoin', { gameId });

    expect(await Players.findOneAsync(playerId)).toBeUndefined();
    expect(await Cards.find({ playerId }).countAsync()).toBe(0);
    expect(await JoinRequests.find({ gameId, userId: cutOff._id }).countAsync()).toBe(1);
  });

  it('does not count as a taken seat for another guest', async () => {
    const { gameId } = await startedWithCutOffSeat();
    const guest = await loginAs();

    await call('requestJoin', { gameId });

    expect(await JoinRequests.find({ gameId, userId: guest._id }).countAsync()).toBe(1);
    expect(await Players.find({ gameId }).countAsync()).toBe(2);
  });

  it('does not keep the owner from letting a guest in', async () => {
    const { owner, gameId } = await startedWithCutOffSeat();
    const guest = await loginAs();
    await call('requestJoin', { gameId });
    // Another cut-off join after the request: the answer reads the seats again.
    const game = await Games.findOneAsync(gameId);
    await Players.insertAsync({
      ...newPlayerDoc(gameId, 'someone', 'late', game.boardName),
      joining: true,
    });
    await loginAs(owner._id);

    await call('answerJoinRequest', {
      gameId,
      userId: guest._id,
      approve: true,
      stopRequests: false,
    });

    expect(await Players.find({ gameId, joining: true }).countAsync()).toBe(0);
  });

  it('leaves a seat the start placed', async () => {
    const { gameId } = await startedWithCutOffSeat();
    const placed = await Players.find({ gameId, joining: { $exists: false } }).countAsync();
    await loginAs();

    await call('requestJoin', { gameId });

    expect(await Players.find({ gameId, joining: { $exists: false } }).countAsync()).toBe(placed);
  });
});

describe('a join that cannot answer for its seat', () => {
  it('is refused while another join for the same account still checks the seat', async () => {
    await ensureIndexesAsync();
    const { gameId } = await lobby();
    const user = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    // The other join's seat lands between this join's read and its insert.
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      await insert(doc);
      return insert(doc);
    });

    await expect(joinGameAsync(gameId, user)).rejects.toMatchObject({
      error: 409,
      reason: 'You are already joining this game.',
    });
    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(1);
  });

  it('answers as seated when the other join has already placed the seat', async () => {
    await ensureIndexesAsync();
    const { gameId } = await lobby();
    const user = await loginAs();
    const insert = Players.insertAsync.bind(Players);
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const seated = { ...doc };
      delete seated.joining;
      await insert(seated);
      return insert(doc);
    });

    await expect(joinGameAsync(gameId, user)).resolves.toBe(true);
  });

  it('is refused, and leaves no rows, when its seat goes before the check lets it in', async () => {
    const { gameId } = await lobby();
    const user = await loginAs();
    const lines = await Chat.find({ gameId }).countAsync();
    const update = Players.updateAsync.bind(Players);
    vi.spyOn(Players, 'updateAsync').mockImplementation(async (selector, modifier) => {
      if (modifier?.$unset?.joining) await Players.removeAsync(selector);
      return update(selector, modifier);
    });

    await expect(joinGameAsync(gameId, user)).rejects.toMatchObject({
      error: 409,
      reason: 'You no longer have a seat in this game.',
    });
    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId, userId: user._id }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(lines);
  });
});
