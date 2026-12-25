// `advanceAsync` is the compare-and-set every write in the turn chain claims through, so
// it is pinned here on its own: what a winning claim writes, what a losing one does not,
// and how a caller's own modifier merges with the step bump.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakeCollections } from '../setup.js';
import { GameState } from '../../both/gamestate.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Games } from '../../collections/games.ts';
import { JoinRequests } from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import { insertCards, insertDeck, insertGame, insertPlayer } from '../helpers/fixtures.js';

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('advanceAsync', () => {
  it('increments step, stamps lastStepAt and applies the caller $set', async () => {
    const game = await insertGame({ gamePhase: 'program' });
    const before = Date.now();

    expect(await game.advanceAsync({ $set: { gamePhase: 'play' } })).toBe(true);

    const stored = await Games.findOneAsync(game._id);
    expect(stored.step).toBe(1);
    expect(stored.gamePhase).toBe('play');
    expect(stored.lastStepAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('leaves the instance current with what it wrote', async () => {
    const game = await insertGame({ gamePhase: 'program' });

    await game.advanceAsync({ $set: { gamePhase: 'play' } });

    expect(game.step).toBe(1);
    expect(game.gamePhase).toBe('play');
    expect(game.lastStepAt).toBeInstanceOf(Date);
    // Still the same instance, so a second claim off it wins too.
    expect(await game.advanceAsync({ $set: { gamePhase: 'deal' } })).toBe(true);
    expect((await Games.findOneAsync(game._id)).step).toBe(2);
  });

  it('claims with no modifier at all', async () => {
    const game = await insertGame();

    expect(await game.advanceAsync()).toBe(true);
    expect((await Games.findOneAsync(game._id)).step).toBe(1);
  });

  it('merges the caller $inc with the step bump', async () => {
    const game = await insertGame({ programRound: 1 });

    await game.advanceAsync({ $set: { gamePhase: 'program' }, $inc: { programRound: 1 } });

    const stored = await Games.findOneAsync(game._id);
    expect(stored.programRound).toBe(2);
    expect(stored.step).toBe(1);
    // The instance follows the $inc too, not only the $set.
    expect(game.programRound).toBe(2);
  });

  it('returns false and writes nothing when the instance is stale', async () => {
    const winner = await insertGame({ gamePhase: 'program' });
    const loser = await Games.findOneAsync(winner._id); // same step, read separately

    expect(await winner.advanceAsync({ $set: { gamePhase: 'play' } })).toBe(true);
    expect(await loser.advanceAsync({ $set: { gamePhase: 'ended' } })).toBe(false);

    const stored = await Games.findOneAsync(winner._id);
    expect(stored.gamePhase).toBe('play');
    expect(stored.step).toBe(1);
    // The loser's instance is untouched too, so it cannot go on believing it wrote.
    expect(loser.step).toBe(0);
    expect(loser.gamePhase).toBe('program');
  });

  it('a losing claim does not run the caller $inc either', async () => {
    const winner = await insertGame({ programRound: 1 });
    const loser = await Games.findOneAsync(winner._id);

    await winner.advanceAsync();
    await loser.advanceAsync({ $inc: { programRound: 1 } });

    expect((await Games.findOneAsync(winner._id)).programRound).toBe(1);
  });

  it('lets exactly one of two concurrent claims through', async () => {
    const a = await insertGame({ gamePhase: 'program' });
    const b = await Games.findOneAsync(a._id);

    const results = await Promise.all([
      a.advanceAsync({ $set: { gamePhase: 'play' } }),
      b.advanceAsync({ $set: { gamePhase: 'deal' } }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await Games.findOneAsync(a._id)).step).toBe(1);
  });
});

// The phase setters the state machine calls are claims too, and the `next*Async(phase)`
// wrappers must not dispatch a phase whose claim they lost.
// A late join cut off right after its insert leaves a seat marked `joining` in a started game:
// no start point, no hand, all its lives. The turn's reads of the players leave it out, or it
// would be moved, shot and counted among the living.
describe("the turn's reads of the players", () => {
  it.each(['livingPlayersAsync', 'activePlayersAsync', 'playersOnBoardAsync'])(
    '%s leaves out a seat a cut-off join left',
    async (read) => {
      const game = await insertGame();
      const robot = await insertPlayer(game._id, { userId: 'a' });
      await insertPlayer(game._id, { userId: 'b', joining: true, position: { x: -1, y: -1 } });

      expect((await game[read]()).map((player) => player._id)).toEqual([robot._id]);
    }
  );
});

describe('the phase wrappers', () => {
  it('each setter resolves to its claim result and moves step', async () => {
    const game = await insertGame();

    expect(await game.setPlayPhaseAsync('reveal')).toBe(true);
    expect(await game.setGamePhaseAsync('play')).toBe(true);
    expect(await game.setRespawnPhaseAsync('choose direction')).toBe(true);
    expect(await game.startAnnounceAsync()).toBe(true);
    expect(await game.stopAnnounceAsync()).toBe(true);

    expect(await Games.findOneAsync(game._id)).toMatchObject({
      step: 5,
      playPhase: 'reveal',
      gamePhase: 'play',
      respawnPhase: 'choose direction',
      announce: false,
    });
  });

  it('a setter on a stale instance returns false and writes nothing', async () => {
    const winner = await insertGame({ playPhase: 'waiting' });
    const loser = await Games.findOneAsync(winner._id);

    await winner.setPlayPhaseAsync('reveal');

    expect(await loser.setPlayPhaseAsync('move bots')).toBe(false);
    expect(await loser.startAnnounceAsync()).toBe(false);
    expect(await Games.findOneAsync(winner._id)).toMatchObject({
      playPhase: 'reveal',
      announce: false,
      step: 1,
    });
  });

  it('next*Async(phase) dispatches only when its claim wins', async () => {
    const dispatch = vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    const winner = await insertGame();
    const loser = await Games.findOneAsync(winner._id);

    await winner.nextPlayPhaseAsync('reveal');
    expect(dispatch).toHaveBeenCalledTimes(1);

    await loser.nextPlayPhaseAsync('move bots');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await Games.findOneAsync(winner._id)).playPhase).toBe('reveal');
  });

  it('next*Async() with no phase claims nothing and just dispatches', async () => {
    const dispatch = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await insertGame();

    await game.nextGamePhaseAsync();

    expect(dispatch).toHaveBeenCalledWith(game._id);
    expect((await Games.findOneAsync(game._id)).step).toBe(0);
  });
});

describe('endAsync', () => {
  // The card panel counts down and auto-submits on `timer` alone, whatever the phase, so
  // a game that ends mid-clock has to take its clock with it.
  it.each([
    ['running', { timer: 1, timerStartedAt: new Date() }],
    ['expired', { timer: 0 }],
  ])('stops a %s programming clock', async (_state, clock) => {
    const game = await insertGame(clock);

    expect(await game.endAsync()).toBe(true);

    const stored = await Games.findOneAsync(game._id);
    expect(stored.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(stored.winner).toBe('Nobody');
    // Its absence is what keeps the game out of the rankings.
    expect(stored.winnerUserId).toBeUndefined();
    expect(stored.timer).toBe(-1);
    expect(stored.timerStartedAt).toBeNull();
  });

  it('leaves the clock alone when it loses the claim', async () => {
    const armedAt = new Date();
    const game = await insertGame({ timer: 1, timerStartedAt: armedAt });
    await Games.updateAsync(game._id, { $inc: { step: 1 } });

    expect(await game.endAsync()).toBe(false);

    const stored = await Games.findOneAsync(game._id);
    expect(stored.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(stored.timer).toBe(1);
    expect(stored.timerStartedAt).toEqual(armedAt);
  });
});

describe('restoreSnapshotAsync', () => {
  // The deal seats an approved guest after its claim took the snapshot, so the guest's two
  // rows are younger than it. A replayed deal seats the guest again.
  it("removes a player and a cards row younger than the snapshot, and no other game's", async () => {
    const game = await insertGame({ gamePhase: GameState.PHASE.PLAY });
    const old = await insertPlayer(game._id, { userId: 'old', damage: 0 });
    await insertCards(old._id, game._id, { userId: 'old', handCards: [1, 2] });
    await insertDeck(game._id, { cards: [3, 4] });
    await game.advanceAsync({ $set: { gamePhase: GameState.PHASE.DEAL } });
    const young = await insertPlayer(game._id, { userId: 'young' });
    await insertCards(young._id, game._id, { userId: 'young', handCards: [3, 4] });
    await Players.updateAsync(old._id, { $set: { damage: 2 } }); // the crashed run's work
    const other = await insertGame();
    const stranger = await insertPlayer(other._id, { userId: 'stranger' });
    await insertCards(stranger._id, other._id, { userId: 'stranger' });

    await game.restoreSnapshotAsync();

    const players = await Players.find({ gameId: game._id }).fetchAsync();
    expect(players.map((p) => [p._id, p.damage])).toEqual([[old._id, 0]]);
    const cards = await Cards.find({ gameId: game._id }).fetchAsync();
    expect(cards.map((row) => [row.playerId, row.handCards])).toEqual([[old._id, [1, 2]]]);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toEqual([3, 4]);
    expect(await Players.find({ gameId: other._id }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId: other._id }).countAsync()).toBe(1);
  });
});

describe('deckSizeAsync / newDeckAsync', () => {
  it('deals from the size the game stored, whatever the seats say now', async () => {
    // A 9-player game that has lost a player: the live count says 8, but the ids already
    // dealt run up to 125 and still belong to the 126-card deck.
    const game = await insertGame({ deckSize: 126 });
    await insertPlayer(game._id);

    expect(await game.deckSizeAsync()).toBe(126);
    expect((await game.newDeckAsync()).cards).toHaveLength(126);
  });

  it('falls back to the live player count for a game started before the field existed', async () => {
    const game = await insertGame();
    for (let i = 0; i < 9; i++) await insertPlayer(game._id, { userId: `user_${i}` });

    expect(await game.deckSizeAsync()).toBe(126);
  });
});

describe('removeWithChildrenAsync', () => {
  // A row in every child collection, and a join request in each of the four states.
  async function gameWithChildren() {
    const game = await insertGame();
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id);
    await insertDeck(game._id);
    await Chat.insertAsync({ gameId: game._id, message: 'hi', submitted: 1 });
    for (const [userId, status] of [
      ['ann', 'pending'],
      ['bob', 'approved'],
      ['cat', 'denied'],
      ['dan', 'dismissed'],
    ]) {
      await JoinRequests.insertAsync({
        _id: `${game._id}:${userId}`,
        gameId: game._id,
        userId,
        name: userId,
        status,
        askedAt: 1,
        answeredAt: status === 'pending' ? null : 2,
      });
    }
    return game;
  }

  it("removes the game and every row it owns, join requests included, and no other game's", async () => {
    const game = await gameWithChildren();
    const other = await gameWithChildren();

    await game.removeWithChildrenAsync();

    for (const collection of [Chat, Cards, Players, Decks, JoinRequests]) {
      expect(await collection.find({ gameId: game._id }).countAsync()).toBe(0);
      expect(await collection.find({ gameId: other._id }).countAsync()).toBeGreaterThan(0);
    }
    expect(await JoinRequests.find({ gameId: other._id }).countAsync()).toBe(4);
    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(await Games.findOneAsync(other._id)).toBeDefined();
  });
});

// The panel sorts on `submitted`, so lines written one after another in one millisecond must
// still come out in the order they were written.
describe('chatAsync', () => {
  it('gives lines written in the same millisecond rising times, in the order written', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2030, 0, 1));
    const game = await Games.findOneAsync((await insertGame())._id);

    await game.chatAsync('first');
    await game.chatAsync('second');
    await game.chatAsync('third');

    const lines = await Chat.find({ gameId: game._id }, { sort: { submitted: 1 } }).fetchAsync();
    expect(lines.map((line) => line.message)).toEqual(['first', 'second', 'third']);
    expect(new Set(lines.map((line) => line.submitted)).size).toBe(3);
  });
});
