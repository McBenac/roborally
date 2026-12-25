import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakeCollections } from '../setup.js';
import { insertGame, insertPlayer, insertCards, insertDeck } from '../helpers/fixtures.js';
import { GameState, setBuildHighscores, setInBootGrace } from '../../both/gamestate.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { CardLogic } from '../../both/cardlogic.ts';
import { RESPAWN_SECONDS } from '../../both/clock.ts';
import { removePlayerAsync } from '../../both/methods/games.ts';
import { Game, Games } from '../../collections/games.ts';
import { JoinRequests, joinRequestId } from '../../collections/joinRequests.ts';
import { Players, writeCardsRowAsync } from '../../collections/players.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { BoardBox } from '../../both/board_box.ts';
import { stubBoard } from '../helpers/board.js';

// GameState's phase-dispatch methods (nextGamePhaseAsync/nextPlayPhaseAsync) often
// end by recursively calling themselves to advance to the next phase. Letting that
// recursion run for real would cascade into the entire rest of the game loop, so this
// lets exactly the first (real, under-test) call through and swallows any further
// recursive call the phase handler makes at the end.
function guardRecursion(methodName) {
  const original = GameState[methodName].bind(GameState);
  const spy = vi.spyOn(GameState, methodName).mockImplementation(async (...args) => {
    if (spy.mock.calls.length === 1) return original(...args);
    return undefined;
  });
  return spy;
}

beforeEach(() => {
  resetFakeCollections();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('nextGamePhaseAsync: IDLE -> DEAL', () => {
  it('marks the game started and runs a deal phase for a normal player', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, { damage: 2 });
    await insertCards(player._id, game._id, {
      handCards: [1, 2],
      chosenCards: [3, 4, -1, -1, -1],
    });
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i) });
    guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.started).toBe(true);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    // Each deal opens a new programming round; playCards uses this to reject a
    // submit that arrives after the turn it was meant for.
    expect(gameDoc.programRound).toBe(2); // fixture seeds 1
    // The starting claim also fixes the deck, so a later leaver cannot move a dealt
    // card id to the other deck.
    expect(gameDoc.deckSize).toBe(84);
    // Two claims: IDLE -> DEAL, then DEAL -> PROGRAM.
    expect(gameDoc.step).toBe(2);
    expect(gameDoc.lastStepAt).toBeInstanceOf(Date);

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.playedCardsCnt).toBe(0);
    expect(playerDoc.submitted).toBe(false);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toHaveLength(7); // 9 - damage(2)
    expect(cardsDoc.chosenCards).toEqual([-1, -1, -1, -1, -1]); // old selection discarded
  });

  it('circuit_breaker at 3+ damage powers the robot fully OFF for the turn being dealt, announcing the trigger and the discard in chat', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, {
      damage: 3,
      powerState: GameLogic.ON,
      optionCards: { circuit_breaker: true },
    });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3], optionCards: [], discardedOptionCards: [] });
    guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    // The circuit_breaker check and the DOWN->OFF transition both run in the same
    // per-player pass of playDealPhase, with no turn boundary between them: setting
    // powerState to DOWN immediately falls through into the `else if (... === DOWN)`
    // branch right below it, which flips it straight to OFF and auto-submits.
    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.powerState).toBe(GameLogic.OFF);
    expect(playerDoc.submitted).toBe(true);
    expect(playerDoc.damage).toBe(0);
    expect(playerDoc.optionCards.circuit_breaker).toBeUndefined();
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.discardedOptionCards).toContain('circuit_breaker');
    // All three facts land in the same deal pass, far too fast to follow from the UI,
    // so each must leave a chat line.
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('bot powers down — Circuit Breaker triggered at 30%+ damage');
    expect(messages).toContain('bot discarded option card Circuit Breaker');
    expect(messages).toContain('bot is powered down this turn');
  });

  it('a player who announced power-down goes OFF, auto-submits with 0 damage, and is dealt no cards', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, {
      damage: 6,
      powerState: GameLogic.DOWN,
      optionalInstantPowerDown: false,
    });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });
    guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.powerState).toBe(GameLogic.OFF);
    expect(playerDoc.submitted).toBe(true);
    expect(playerDoc.damage).toBe(0);
    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toEqual([]);
    // The only prior trace of any power-down was the panel badge; the moment it takes
    // effect now reaches the chat history too.
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('bot is powered down this turn');
  });

  // Rules.pdf p.9: a robot that is already down may stay down for another turn. The
  // choice has to be made blind, so the deal holds the hand back — `togglePowerDown`
  // pays it out if the player cancels.
  it('a player who is already powered down is dealt no cards and is left to decide', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, {
      damage: 4,
      powerState: GameLogic.OFF,
      optionalInstantPowerDown: false,
    });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.powerState).toBe(GameLogic.OFF);
    expect(playerDoc.optionalInstantPowerDown).toBe(true);
    // Not auto-submitted: the player still owes a decision, and the damage taken while
    // down is only cleared if they choose to stay down.
    expect(playerDoc.submitted).toBe(false);
    expect(playerDoc.damage).toBe(4);
    expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toEqual([]);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(9);
  });

  // Destroyed after announcing a power down: `checkRespawnsAndUpdateDb` sets
  // `optionalInstantPowerDown`, so the robot re-enters play owing the same choice rather
  // than being powered down outright. It must be dealt nothing either — the hand is what
  // `togglePowerDown` pays out, and dealing here would pay it twice and lose the first
  // hand out of the deck.
  it('a player destroyed after announcing a power down re-enters owing the choice, with no cards', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, {
      damage: 2,
      powerState: GameLogic.DOWN,
      optionalInstantPowerDown: true,
    });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.powerState).toBe(GameLogic.OFF);
    expect(playerDoc.submitted).toBe(false);
    // The archive's 2 damage stays: only choosing to stay down clears it, at submit.
    expect(playerDoc.damage).toBe(2);
    expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toEqual([]);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(9);
  });

  it('auto-advances past PROGRAM when every living player ends the deal phase already submitted', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const player = await insertPlayer(game._id, { powerState: GameLogic.DOWN });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });
    const spy = guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    // once for the real IDLE->DEAL call, once more because the deal phase found
    // nobody left to wait on and advanced again on its own.
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // An eliminated robot keeps `submitted: false` for the rest of the game, so counting it
  // as "still programming" left a game whose every living robot was powered down waiting
  // for a player who can never answer.
  it('an eliminated robot does not hold the program phase open', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const down = await insertPlayer(game._id, { name: 'down', powerState: GameLogic.DOWN });
    const dead = await insertPlayer(game._id, { name: 'dead', lives: 0 });
    await insertCards(down._id, game._id);
    await insertCards(dead._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });
    const spy = guardRecursion('nextGamePhaseAsync');

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  describe('the ranked mark', () => {
    const start = async (userIds) => {
      stubBoard();
      const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
      for (const userId of userIds) {
        const player = await insertPlayer(game._id, { name: userId, userId });
        await insertCards(player._id, game._id);
      }
      await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i) });
      guardRecursion('nextGamePhaseAsync');
      const p = GameState.nextGamePhaseAsync(game._id);
      await vi.runAllTimersAsync();
      await p;
      return Games.findOneAsync(game._id);
    };

    // Written, not left out: only `false` keeps a game out of the rankings.
    it('is false for a game started by one player', async () => {
      expect((await start(['solo'])).ranked).toBe(false);
    });

    it('is true for a game started by two', async () => {
      expect((await start(['ann', 'bob'])).ranked).toBe(true);
    });
  });
});

// The timer is normally armed by the second-to-last submit, which never comes when only
// one robot can program: the one player left could then hold the game open forever.
describe('the programming timer starts with the deal when only one robot can program', () => {
  const deal = async (game) => {
    const p = GameState.nextGamePhaseAsync(game._id);
    // Enough for the 250 ms phase delay, and far short of the 30 s timer this arms.
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    return Games.findOneAsync(game._id);
  };

  it('arms the timer when every other robot is powered down', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const active = await insertPlayer(game._id, { name: 'active' });
    const down = await insertPlayer(game._id, { name: 'down', powerState: GameLogic.DOWN });
    await insertCards(active._id, game._id);
    await insertCards(down._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i + 1) });

    const gameDoc = await deal(game);

    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);
  });

  // A robot out of the game can only ever be half the reason: leave one living robot and
  // the game has already ended as last player standing, so the seat that tips this game
  // to a single programmer is the powered-down one and the dead robot is simply not waited
  // for. Counting it would have left the clock unarmed.
  it('arms the timer with a robot out of the game beside a powered-down one', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const active = await insertPlayer(game._id, { name: 'active' });
    const down = await insertPlayer(game._id, { name: 'down', powerState: GameLogic.DOWN });
    const dead = await insertPlayer(game._id, { name: 'dead', lives: 0 });
    await insertCards(active._id, game._id);
    await insertCards(down._id, game._id);
    await insertCards(dead._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i + 1) });

    const gameDoc = await deal(game);

    expect(gameDoc.timer).toBe(1);
  });

  it('leaves the timer alone while two robots are still programming', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const one = await insertPlayer(game._id, { name: 'one' });
    const two = await insertPlayer(game._id, { name: 'two' });
    await insertCards(one._id, game._id);
    await insertCards(two._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i + 1) });

    const gameDoc = await deal(game);

    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
  });

  // A solo game has nobody to wait for, so it keeps its untimed programming.
  it('leaves the timer alone in a one-player game', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const solo = await insertPlayer(game._id, { name: 'solo' });
    await insertCards(solo._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => i + 1) });

    const gameDoc = await deal(game);

    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
  });
});

// One clock per round, for everybody who owes an answer, started by the very claim that
// opens the round: a crash cannot fall between the two.
describe('a timed game starts its clock with the deal', () => {
  const seed = async (robots, gameOverrides = {}) => {
    stubBoard();
    const game = await insertGame({
      gamePhase: GameState.PHASE.IDLE,
      timedRounds: true,
      ...gameOverrides,
    });
    for (const [name, fields] of Object.entries(robots)) {
      const robot = await insertPlayer(game._id, { name, userId: name, ...fields });
      await insertCards(robot._id, game._id, { userId: name });
    }
    // Ids 6..41 are the right and left turns of the 84-card deck.
    await insertDeck(game._id, { cards: Array.from({ length: 36 }, (_, i) => i + 6) });
    return game;
  };

  const deal = async (game) => {
    const p = GameState.nextGamePhaseAsync(game._id);
    // Enough for the 250 ms phase delay, and far short of the 30 s clock this arms.
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    return Games.findOneAsync(game._id);
  };

  const setting = (updates, field, value) =>
    updates.mock.calls.map(([, modifier]) => modifier.$set ?? {}).filter((s) => s[field] === value);

  it('arms the clock in the claim that opens PROGRAM while several robots still program', async () => {
    const game = await seed({ one: {}, two: {}, three: {} });
    const updates = vi.spyOn(Games, 'updateAsync');

    const gameDoc = await deal(game);

    expect(gameDoc).toMatchObject({
      gamePhase: GameState.PHASE.PROGRAM,
      programRound: 2,
      timer: 1,
    });
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);
    const armed = setting(updates, 'timer', 1);
    expect(armed).toHaveLength(1);
    expect(armed[0].gamePhase).toBe(GameState.PHASE.PROGRAM);
    // Two claims, IDLE -> DEAL and DEAL -> PROGRAM: the clock took none of its own.
    expect(gameDoc.step).toBe(2);
    // The one pending timeout is the clock's end.
    expect(vi.getTimerCount()).toBe(1);
  });

  // The untimed rule leaves a solo game alone; a timed game has one rule, every round.
  it('runs the clock in a one-player game too', async () => {
    const game = await seed({ solo: {} });

    const gameDoc = await deal(game);

    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('runs the length the owner chose, not 30 s', async () => {
    const game = await seed({ one: {}, two: {} }, { roundSeconds: 90 });

    const gameDoc = await deal(game);
    const endsAt = gameDoc.timerStartedAt.getTime() + 90_000;

    await vi.advanceTimersByTimeAsync(endsAt - Date.now() - 1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(0);
  });

  // The untimed rule would arm here too, with a claim of its own after the deal's.
  it('arms once when the deal leaves a single robot programming', async () => {
    const game = await seed({ active: {}, down: { powerState: GameLogic.DOWN } });
    const updates = vi.spyOn(Games, 'updateAsync');

    const gameDoc = await deal(game);

    expect(gameDoc.timer).toBe(1);
    expect(setting(updates, 'timer', 1)).toHaveLength(1);
    expect(gameDoc.step).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('counts a robot that owes the stay-down choice', async () => {
    const game = await seed({ asleep: { powerState: GameLogic.OFF } });

    const gameDoc = await deal(game);

    expect((await Players.findOneAsync({ gameId: game._id })).submitted).toBe(false);
    expect(gameDoc.timer).toBe(1);
  });

  it('arms nothing and plays on when the deal leaves nobody owing', async () => {
    const game = await seed({ down: { powerState: GameLogic.DOWN }, dead: { lives: 0 } });
    const spy = guardRecursion('nextGamePhaseAsync');

    const gameDoc = await deal(game);

    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    // Once for the real IDLE -> DEAL call, once more to play the turn nobody programs.
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('arms nothing when the claim that opens PROGRAM is lost', async () => {
    const game = await seed({ one: {}, two: {} });
    // Another driver takes the game while this one is still dealing.
    const dealCards = CardLogic.dealCardsAsync.bind(CardLogic);
    vi.spyOn(CardLogic, 'dealCardsAsync').mockImplementation(async (...args) => {
      await dealCards(...args);
      await Games.updateAsync(game._id, { $inc: { step: 1 } });
    });

    const gameDoc = await deal(game);

    expect(gameDoc.gamePhase).toBe(GameState.PHASE.DEAL);
    expect(gameDoc.timer).toBe(-1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // The whole loop on the server, with no browser to submit for anybody. The hands hold
  // turn cards only and the robots share no row or column: whatever the random fill picks,
  // nobody moves and nobody is shot, so the turn cannot end waiting on a respawn.
  it('a round nobody submits ends in one turn and one new clock', async () => {
    const game = await seed({
      ann: { position: { x: 0, y: 0 } },
      bob: { position: { x: 2, y: 3 } },
      cy: { position: { x: 4, y: 1 } },
    });
    const updates = vi.spyOn(Games, 'updateAsync');
    const marks = vi.spyOn(CardLogic, 'markSubmittedAsync');
    const first = await deal(game);
    expect(first).toMatchObject({ programRound: 2, timer: 1 });

    // Never until no timer is left: each expiry plays a turn and arms the next clock. Time
    // moves a second at a time until the next round opens, well inside that round's 30 s.
    for (let s = 0; s < 150 && (await Games.findOneAsync(game._id)).programRound < 3; s++) {
      await vi.advanceTimersByTimeAsync(1000);
    }

    const second = await Games.findOneAsync(game._id);
    expect(second).toMatchObject({ gamePhase: GameState.PHASE.PROGRAM, programRound: 3, timer: 1 });
    expect(second.timerStartedAt.getTime()).toBeGreaterThan(first.timerStartedAt.getTime());
    // Everybody got the random fill, in one pass.
    expect(marks.mock.calls.map(([player]) => player.name)).toEqual(['ann', 'bob', 'cy']);
    expect(setting(updates, 'timer', 0)).toHaveLength(1);
    expect(setting(updates, 'gamePhase', GameState.PHASE.PLAY)).toHaveLength(1);
    // Two clocks in all, each armed by a deal: nobody was handed a fresh 30 s in between.
    const armed = setting(updates, 'timer', 1);
    expect(armed.map((s) => s.gamePhase)).toEqual([
      GameState.PHASE.PROGRAM,
      GameState.PHASE.PROGRAM,
    ]);
    expect(vi.getTimerCount()).toBe(1);
    // The new round is a real one: fresh hands, nobody submitted.
    for (const robot of await Players.find({ gameId: game._id }).fetchAsync()) {
      expect(robot.submitted).toBe(false);
      expect(robot.damage).toBe(0);
      expect((await Cards.findOneAsync({ playerId: robot._id })).handCards).toHaveLength(9);
    }
  });
});

describe('nextGamePhaseAsync: PROGRAM -> PLAY', () => {
  it('announces, then starts register 1 of the play phase', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();

    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.announce).toBe(true);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PLAY);
    expect(gameDoc.playPhase).toBe(GameState.PLAY_PHASE.IDLE);
    expect(gameDoc.playPhaseCount).toBe(1);
    expect(GameState.nextPlayPhaseAsync).toHaveBeenCalledWith(game._id);
  });
});

describe('nextPlayPhaseAsync: REVEAL_CARDS', () => {
  it('reveals the current register slot only for active players', async () => {
    stubBoard();
    const game = await insertGame({ playPhase: GameState.PLAY_PHASE.REVEAL_CARDS });
    const active = await insertPlayer(game._id, { playedCardsCnt: 2, cards: [-2, -2, -2, -2, -2] });
    const poweredDown = await insertPlayer(game._id, {
      powerState: GameLogic.OFF,
      playedCardsCnt: 2,
      cards: [-2, -2, -2, -2, -2],
    });
    await insertCards(active._id, game._id, { chosenCards: [10, 11, 42, 13, 14] });
    await insertCards(poweredDown._id, game._id, { chosenCards: [20, 21, 22, 23, 24] });
    guardRecursion('nextPlayPhaseAsync');

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const activeDoc = await Players.findOneAsync(active._id);
    expect(activeDoc.cards[2]).toBe(42); // register slot 2 revealed from chosenCards[2]

    const poweredDownDoc = await Players.findOneAsync(poweredDown._id);
    expect(poweredDownDoc.cards[2]).toBe(-2); // untouched: not active
  });
});

describe('nextPlayPhaseAsync: MOVE_BOTS', () => {
  it('plays cards in descending id order (matching card priority) and skips a respawning player', async () => {
    stubBoard();
    const game = await insertGame({ playPhase: GameState.PLAY_PHASE.MOVE_BOTS });
    const low = await insertPlayer(game._id, { playedCardsCnt: 0, direction: GameLogic.UP });
    const high = await insertPlayer(game._id, { playedCardsCnt: 0, direction: GameLogic.UP });
    const respawning = await insertPlayer(game._id, { needsRespawn: true, playedCardsCnt: 0 });
    await insertCards(low._id, game._id, { chosenCards: [6, -1, -1, -1, -1] }); // turn-right
    await insertCards(high._id, game._id, { chosenCards: [24, -1, -1, -1, -1] }); // turn-left
    await insertCards(respawning._id, game._id, { chosenCards: [6, -1, -1, -1, -1] });
    const playOrder = [];
    vi.spyOn(GameLogic, 'playCard').mockImplementation(async (player) => {
      playOrder.push(player._id);
    });
    guardRecursion('nextPlayPhaseAsync');

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    // higher card id (24, turn-left) has higher priority and plays first
    expect(playOrder).toEqual([high._id, low._id]);
    expect(playOrder).not.toContain(respawning._id);
  });
});

describe('checkIfWeHaveAWinner (via CHECKPOINTS)', () => {
  // The fixture writes no `ranked`, so this is also a game from before the mark: its win
  // still counts.
  it('declares a winner once a player visits the final checkpoint, and calls buildHighscores', async () => {
    const board = stubBoard();
    board.checkpoints = [{ x: 0, y: 0, number: 1 }]; // single-checkpoint course
    board.getTile(0, 0).checkpoint = 1;
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
    });
    const winner = await insertPlayer(game._id, {
      name: 'winner',
      userId: 'winner_account',
      position: { x: 0, y: 0 },
      visited_checkpoints: 0,
    });
    const highscores = vi.fn().mockResolvedValue();
    setBuildHighscores(highscores);

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('winner');
    // The name is for the board; the userId is what server/highscores.ts groups on.
    expect(gameDoc.winnerUserId).toBe(winner.userId);
    expect(highscores).toHaveBeenCalled();
    const winnerDoc = await Players.findOneAsync(winner._id);
    expect(winnerDoc.visited_checkpoints).toBe(1);
    setBuildHighscores(async () => {});
  });

  it('names the winner of an unranked game but leaves the rankings alone', async () => {
    const board = stubBoard();
    board.checkpoints = [{ x: 0, y: 0, number: 1 }];
    board.getTile(0, 0).checkpoint = 1;
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
      ranked: false,
    });
    await insertPlayer(game._id, {
      name: 'solo',
      userId: 'solo_account',
      position: { x: 0, y: 0 },
      visited_checkpoints: 0,
    });
    const highscores = vi.fn().mockResolvedValue();
    setBuildHighscores(highscores);

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('solo');
    // Kept for the winner's current name; `ranked: false` is what leaves the win out.
    expect(gameDoc.winnerUserId).toBe('solo_account');
    expect(highscores).not.toHaveBeenCalled();
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('Player solo won the game!!');
    setBuildHighscores(async () => {});
  });

  // A late join cut off right after its insert leaves a seat marked `joining` in a started
  // game: no start point, no hand, all its lives. It is in no game, so it neither keeps the
  // last real robot from winning nor wins once the real ones are all out.
  it.each([
    ['names the one real robot still alive the winner', 3, 'alive'],
    ['ends with no winner when no real robot is alive', 0, 'Nobody'],
  ])('%s, beside a seat a cut-off join left', async (_case, lives, winner) => {
    stubBoard();
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
    });
    await insertPlayer(game._id, {
      name: 'alive',
      userId: 'alive',
      lives,
      position: { x: 2, y: 2 },
    });
    await insertPlayer(game._id, {
      name: 'out',
      userId: 'out',
      lives: 0,
      position: { x: 3, y: 3 },
    });
    await insertPlayer(game._id, {
      name: 'ghost',
      userId: 'ghost',
      joining: true,
      position: { x: -1, y: -1 },
    });
    setBuildHighscores(vi.fn().mockResolvedValue());
    guardRecursion('nextPlayPhaseAsync');

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe(winner);
    setBuildHighscores(async () => {});
  });

  // The single-player test above cannot catch this: the elimination branch needs
  // `players.length > 1` to be reachable at all.
  it('announces a multi-player checkpoint win once, not again as the last robot standing', async () => {
    const board = stubBoard();
    board.checkpoints = [{ x: 0, y: 0, number: 1 }];
    board.getTile(0, 0).checkpoint = 1;
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
    });
    // The winner is inserted first, so the `break` happens before the second player is
    // ever counted — which is the whole condition. Both are alive.
    const winner = await insertPlayer(game._id, {
      name: 'winner',
      userId: 'winner_account',
      position: { x: 0, y: 0 },
      visited_checkpoints: 0,
      lives: 3,
    });
    await insertPlayer(game._id, {
      name: 'runner_up',
      userId: 'runner_up_account',
      position: { x: 5, y: 5 },
      lives: 3,
    });
    const highscores = vi.fn().mockResolvedValue();
    setBuildHighscores(highscores);

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('winner');
    expect(gameDoc.winnerUserId).toBe(winner.userId);

    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages.filter((m) => m.includes('won the game'))).toEqual([
      'Player winner won the game!!',
    ]);
    // A full rebuild is idempotent, so a second call was invisible in the database and
    // only showed up as a doubled 'Building Highscores' in the server log.
    expect(highscores).toHaveBeenCalledTimes(1);
    setBuildHighscores(async () => {});
  });

  // Rules.pdf p.9: a powered-down robot is inert for the whole turn. Checkpoints are
  // touched at the end of every register, while the robot is still down, so it neither
  // scores the flag nor moves its archive onto it.
  it('a powered-down robot on a checkpoint neither scores it nor moves its archive', async () => {
    const board = stubBoard();
    board.checkpoints = [{ x: 0, y: 0, number: 1 }];
    board.getTile(0, 0).addCheckpoint(1);
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 5,
    });
    const player = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      start: { x: 3, y: 3 },
      visited_checkpoints: 0,
      powerState: GameLogic.OFF,
    });
    guardRecursion('nextPlayPhaseAsync');

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const doc = await Players.findOneAsync(player._id);
    expect(doc.visited_checkpoints).toBe(0);
    expect(doc.start).toEqual({ x: 3, y: 3 });
    expect((await Games.findOneAsync(game._id)).gamePhase).not.toBe(GameState.PHASE.ENDED);
  });

  it('declares "Nobody" the winner when every player has run out of lives', async () => {
    stubBoard();
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
    });
    await insertPlayer(game._id, { lives: 0 });
    await insertPlayer(game._id, { lives: 0 });

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('Nobody');
    // No winnerUserId: its absence is what keeps this game out of the ranking.
    expect(gameDoc.winnerUserId).toBeUndefined();
  });

  // A game with no `ranked`, as above: from before the mark, so the win counts.
  it('declares the last robot standing the winner when only one of several players has lives left', async () => {
    stubBoard();
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
    });
    const survivor = await insertPlayer(game._id, {
      name: 'survivor',
      userId: 'survivor_account',
      lives: 1,
    });
    await insertPlayer(game._id, { userId: 'other_account', lives: 0 });
    const highscores = vi.fn().mockResolvedValue();
    setBuildHighscores(highscores);

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe(survivor.name);
    expect(gameDoc.winnerUserId).toBe(survivor.userId);
    expect(highscores).toHaveBeenCalledTimes(1);
    setBuildHighscores(async () => {});
  });

  it('names the last robot standing in an unranked game but leaves the rankings alone', async () => {
    stubBoard();
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 1,
      ranked: false,
    });
    await insertPlayer(game._id, { name: 'survivor', userId: 'survivor_account', lives: 1 });
    await insertPlayer(game._id, { userId: 'other_account', lives: 0 });
    const highscores = vi.fn().mockResolvedValue();
    setBuildHighscores(highscores);

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('survivor');
    expect(gameDoc.winnerUserId).toBe('survivor_account');
    expect(highscores).not.toHaveBeenCalled();
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('Player survivor won the game!!');
    setBuildHighscores(async () => {});
  });

  it('loops back to REVEAL_CARDS (incrementing playPhaseCount) when nobody has won and fewer than 5 registers have played', async () => {
    stubBoard();
    const game = await insertGame({
      playPhase: GameState.PLAY_PHASE.CHECKPOINTS,
      playPhaseCount: 3,
    });
    await insertPlayer(game._id);
    guardRecursion('nextPlayPhaseAsync');

    const p = GameState.nextPlayPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.playPhaseCount).toBe(4);
  });
});

// Every write in the chain is a claim on the game's `step`; these pin what that buys.
describe('claims: one driver per game', () => {
  async function drive(fn) {
    const p = fn();
    await vi.runAllTimersAsync();
    await p;
  }

  it('two drivers entering PLAY together start it once', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    const updates = vi.spyOn(Games, 'updateAsync');

    await drive(() =>
      Promise.all([GameState.nextGamePhaseAsync(game._id), GameState.nextGamePhaseAsync(game._id)])
    );

    const playWrites = updates.mock.calls.filter(
      ([, modifier]) => modifier.$set?.gamePhase === GameState.PHASE.PLAY
    );
    expect(playWrites).toHaveLength(1);
    expect(GameState.nextPlayPhaseAsync).toHaveBeenCalledTimes(1);
    // announce + PLAY, once each; the loser wrote nothing.
    expect((await Games.findOneAsync(game._id)).step).toBe(2);
  });

  it('a driver whose first claim loses stops there and changes nothing', async () => {
    stubBoard();
    const game = await insertGame({ playPhase: GameState.PLAY_PHASE.REVEAL_CARDS });
    const player = await insertPlayer(game._id, { playedCardsCnt: 0, cards: [-2, -2, -2, -2, -2] });
    await insertCards(player._id, game._id, { chosenCards: [10, 11, 12, 13, 14] });
    // Another driver claims between this one's read and its first write.
    const read = Games.findOneAsync.bind(Games);
    vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
      const stale = await read(...args);
      await Games.updateAsync(stale._id, { $inc: { step: 1 } });
      return stale;
    });
    const dispatch = guardRecursion('nextPlayPhaseAsync');

    await drive(() => GameState.nextPlayPhaseAsync(game._id));

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.playPhase).toBe(GameState.PLAY_PHASE.REVEAL_CARDS); // MOVE_BOTS never landed
    expect(gameDoc.step).toBe(1); // only the other driver's claim
    expect((await Players.findOneAsync(player._id)).cards[0]).toBe(-2); // no reveal
    expect(dispatch).toHaveBeenCalledTimes(1); // and no recursion into the next phase
  });

  it('the PLAY -> RESPAWN handoff records that no robot has been picked yet', async () => {
    stubBoard();
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      waitingForRespawn: ['p_a', 'p_b'],
      respawnPlayerId: 'left over from the previous respawn',
    });
    guardRecursion('nextGamePhaseAsync');

    await drive(() => GameState.nextGamePhaseAsync(game._id));

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.RESPAWN);
    expect(gameDoc.waitingForRespawn).toEqual(['p_b', 'p_a']);
    expect(gameDoc.respawnPlayerId).toBeNull();
  });

  it('picking the next robot clears the previous options before its own are computed', async () => {
    stubBoard();
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      selectOptions: [{ x: 0, y: 0 }],
      respawnUserId: 'previous robot owner',
    });
    const dead = await insertPlayer(game._id, {
      needsRespawn: true,
      start: { x: 2, y: 2 },
      position: { x: 5, y: 6 },
    });
    await Games.updateAsync(game._id, { $set: { waitingForRespawn: [dead._id] } });
    vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue();

    await drive(() => GameState.nextGamePhaseAsync(game._id));

    expect(await Games.findOneAsync(game._id)).toMatchObject({
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
      respawnPlayerId: dead._id,
      waitingForRespawn: [],
      selectOptions: null,
      respawnUserId: null,
    });
  });
});

// The claim that enters a segment stores the players, cards and deck of that moment on the
// game document, and resumeAsync puts them back before it runs the segment again.
describe('segment snapshots', () => {
  async function drive(fn) {
    const p = fn();
    await vi.runAllTimersAsync();
    await p;
  }

  it('entering PLAY stores a play snapshot of the players, cards and deck', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const player = await insertPlayer(game._id, { damage: 3, powerState: GameLogic.DOWN });
    await insertCards(player._id, game._id, { handCards: [1, 2], chosenCards: [3, 4, 5, 6, 7] });
    await insertDeck(game._id, { cards: [8, 9] });
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();

    await drive(() => GameState.nextGamePhaseAsync(game._id));

    const { segmentSnapshot } = await Games.findOneAsync(game._id);
    expect(segmentSnapshot.segment).toBe(GameState.PHASE.PLAY);
    expect(segmentSnapshot.takenAt).toBeInstanceOf(Date);
    expect(segmentSnapshot.players).toHaveLength(1);
    expect(segmentSnapshot.players[0]).toMatchObject({
      _id: player._id,
      damage: 3,
      powerState: GameLogic.DOWN,
    });
    expect(segmentSnapshot.cards).toEqual([
      expect.objectContaining({ playerId: player._id, handCards: [1, 2] }),
    ]);
    expect(segmentSnapshot.deck).toMatchObject({ gameId: game._id, cards: [8, 9] });
  });

  it.each([
    [
      'IDLE (startGame)',
      { gamePhase: GameState.PHASE.IDLE },
      (game) => GameState.nextGamePhaseAsync(game._id),
    ],
    [
      'PLAY after repairs, nobody to respawn',
      { gamePhase: GameState.PHASE.PLAY, waitingForRespawn: [] },
      (game) => GameState.nextGamePhaseAsync(game._id),
    ],
    [
      'RESPAWN once the queue is empty',
      { gamePhase: GameState.PHASE.RESPAWN, waitingForRespawn: [] },
      (game) => GameState.nextGamePhaseAsync(game._id),
    ],
  ])('entering DEAL from %s stores a deal snapshot', async (_from, seed, enter) => {
    stubBoard();
    const game = await insertGame(seed);
    const player = await insertPlayer(game._id, { powerState: GameLogic.DOWN });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });
    guardRecursion('nextGamePhaseAsync');

    await drive(() => enter(game));

    const { segmentSnapshot } = await Games.findOneAsync(game._id);
    expect(segmentSnapshot.segment).toBe(GameState.PHASE.DEAL);
    expect(segmentSnapshot.players[0]).toMatchObject({
      _id: player._id,
      powerState: GameLogic.DOWN,
    });
  });

  it('a claim that does not enter a segment leaves the snapshot as it is', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      segmentSnapshot: { segment: GameState.PHASE.PLAY, players: [], cards: [], deck: null },
    });

    await game.setPlayPhaseAsync(GameState.PLAY_PHASE.MOVE_BOTS);
    await game.advanceAsync({ $set: { gamePhase: GameState.PHASE.ENDED } });

    expect((await Games.findOneAsync(game._id)).segmentSnapshot.segment).toBe(GameState.PHASE.PLAY);
  });
});

describe('resumeAsync', () => {
  const RESUME_CHAT = 'Server restarted — replaying this turn from the start';

  async function drive(fn) {
    const p = fn();
    await vi.runAllTimersAsync();
    await p;
  }

  // Everything the turn can change, minus the claim bookkeeping. Chat is left out: a
  // replayed turn repeats its lines, and the resume announces itself.
  async function finalState() {
    const games = (await Games.find().fetchAsync()).map(
      // eslint-disable-next-line no-unused-vars
      ({ step, lastStepAt, segmentSnapshot, ...rest }) => ({ ...rest })
    );
    const plain = (docs) => docs.map((doc) => ({ ...doc }));
    return {
      games,
      players: plain(await Players.find().fetchAsync()),
      cards: plain(await Cards.find().fetchAsync()),
      deck: plain(await Decks.find().fetchAsync()),
    };
  }

  // Two robots in one row, facing each other, every card in. Steps and turns move them
  // around, they push and shoot each other, nobody dies, no checkpoint is reached: the
  // turn ends in REPAIRS with positions, directions and damage all changed.
  async function seedFacingRobots() {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const a = await insertPlayer(game._id, {
      name: 'a',
      userId: 'a',
      position: { x: 1, y: 2 },
      direction: GameLogic.RIGHT,
      submitted: true,
      cards: [-2, -2, -2, -2, -2],
    });
    const b = await insertPlayer(game._id, {
      name: 'b',
      userId: 'b',
      position: { x: 4, y: 2 },
      direction: GameLogic.LEFT,
      submitted: true,
      cards: [-2, -2, -2, -2, -2],
    });
    // step, step, turn-left, u-turn, step / step, turn-right, step, turn-left, step
    await insertCards(a._id, game._id, {
      handCards: [60, 61, 62, 63],
      chosenCards: [48, 50, 24, 0, 52],
    });
    await insertCards(b._id, game._id, { handCards: [70, 71], chosenCards: [49, 7, 51, 25, 53] });
    await insertDeck(game._id, { cards: Array.from({ length: 20 }, (_, i) => i) });
    // The turn ends in playRepairs -> nextGamePhaseAsync, which would deal the next turn.
    guardRecursion('nextGamePhaseAsync');
    return game;
  }

  it('replays a turn cut off mid-register to the same end state as an uninterrupted run', async () => {
    // Reference: the whole turn, undisturbed.
    let game = await seedFacingRobots();
    await drive(() => GameState.nextGamePhaseAsync(game._id));
    const reference = await finalState();
    expect(reference.games[0]).toMatchObject({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.REPAIRS,
      playPhaseCount: 5,
    });
    // Sanity: the turn did something to compare.
    expect(reference.players.map((p) => p.position)).not.toEqual([
      { x: 1, y: 2 },
      { x: 4, y: 2 },
    ]);
    expect(reference.players.map((p) => p.damage)).toEqual([1, 2]);

    // Same seed, but the process dies as register 3's lasers fire: registers 1-2 have run
    // in full, register 3's moves have landed, and the game document already says
    // CHECKPOINTS (it is written before the lasers).
    resetFakeCollections();
    vi.restoreAllMocks();
    game = await seedFacingRobots();
    const realLasers = GameLogic.executeLasers;
    let laserPhases = 0;
    const lasers = vi.spyOn(GameLogic, 'executeLasers').mockImplementation(async (players) => {
      if (++laserPhases === 3) throw new Error('simulated crash: register 3 lasers');
      return realLasers(players);
    });
    const crashed = GameState.nextGamePhaseAsync(game._id).catch((err) => err);
    await vi.runAllTimersAsync();
    expect(await crashed).toEqual(new Error('simulated crash: register 3 lasers'));
    lasers.mockRestore();
    const frozen = await Games.findOneAsync(game._id);
    expect(frozen.playPhaseCount).toBe(3);
    expect(frozen.playPhase).toBe(GameState.PLAY_PHASE.CHECKPOINTS);

    await drive(() => GameState.resumeAsync(game._id));

    expect(await finalState()).toEqual(reference);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages.filter((m) => m === RESUME_CHAT)).toHaveLength(1);
  });

  it('re-deals a deal cut off half-way, losing no card', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PLAY, waitingForRespawn: [] });
    const a = await insertPlayer(game._id, { userId: 'a', submitted: true });
    const b = await insertPlayer(game._id, { userId: 'b', submitted: true });
    await insertCards(a._id, game._id, { handCards: [60, 61], chosenCards: [1, 2, 3, 4, 5] });
    await insertCards(b._id, game._id, { handCards: [70], chosenCards: [6, 7, 8, 9, 10] });
    const deckCards = Array.from({ length: 20 }, (_, i) => 100 + i);
    await insertDeck(game._id, { cards: deckCards });
    const everyCard = [...deckCards, 60, 61, 1, 2, 3, 4, 5, 70, 6, 7, 8, 9, 10].sort(
      (x, y) => x - y
    );
    // The process dies dealing the second hand: one hand is out, the deck is short. Which
    // robot got it is random — the deal shuffles the player order too.
    const realDeal = CardLogic.dealCardsAsync.bind(CardLogic);
    let deals = 0;
    const deal = vi.spyOn(CardLogic, 'dealCardsAsync').mockImplementation(async (g, p) => {
      if (++deals === 2) throw new Error('simulated crash: second hand');
      return realDeal(g, p);
    });
    const crashed = GameState.nextGamePhaseAsync(game._id).catch((err) => err);
    await vi.runAllTimersAsync();
    expect(await crashed).toEqual(new Error('simulated crash: second hand'));
    deal.mockRestore();
    expect((await Games.findOneAsync(game._id)).gamePhase).toBe(GameState.PHASE.DEAL);
    const handsAtCrash = (await Cards.find({ gameId: game._id }).fetchAsync()).map(
      (h) => h.handCards.length
    );
    // Every old hand went back into the deck first; then exactly one new hand came out.
    expect([...handsAtCrash].sort()).toEqual([0, 9]);

    await drive(() => GameState.resumeAsync(game._id));

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(gameDoc.programRound).toBe(2); // fixture seeds 1; dealt once
    const hands = await Cards.find({ gameId: game._id }).fetchAsync();
    expect(hands.map((h) => h.handCards.length)).toEqual([9, 9]);
    expect(hands.map((h) => h.chosenCards)).toEqual([
      [-1, -1, -1, -1, -1],
      [-1, -1, -1, -1, -1],
    ]);
    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.cards).toHaveLength(everyCard.length - 18);
    // Every card is somewhere, exactly once.
    expect([...deck.cards, ...hands.flatMap((h) => h.handCards)].sort((x, y) => x - y)).toEqual(
      everyCard
    );
    // No resume line for a deal: nobody saw the first one.
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).not.toContain(RESUME_CHAT);
  });

  it('rebuilds the deck from nothing when the very first deal is cut off', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    const a = await insertPlayer(game._id, { userId: 'a' });
    const b = await insertPlayer(game._id, { userId: 'b' });
    await insertCards(a._id, game._id);
    await insertCards(b._id, game._id);
    // No deck yet: the deal creates it, shuffles, hands `a` nine cards, then dies.
    const realDeal = CardLogic.dealCardsAsync.bind(CardLogic);
    let deals = 0;
    const deal = vi.spyOn(CardLogic, 'dealCardsAsync').mockImplementation(async (g, p) => {
      if (++deals === 2) throw new Error('simulated crash: second hand');
      return realDeal(g, p);
    });
    const crashed = GameState.nextGamePhaseAsync(game._id).catch((err) => err);
    await vi.runAllTimersAsync();
    expect(await crashed).toBeInstanceOf(Error);
    deal.mockRestore();
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 9);

    await drive(() => GameState.resumeAsync(game._id));

    // Restoring to "no deck" removed the half-dealt one; the replayed deal built a full
    // 8-player deck and dealt both hands from it. Nothing went missing.
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 18);
    expect((await Games.findOneAsync(game._id)).gamePhase).toBe(GameState.PHASE.PROGRAM);
  });

  it('skips a player who left after the snapshot instead of re-inserting them', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const stays = await insertPlayer(game._id, { userId: 'stays', damage: 0 });
    const leaves = await insertPlayer(game._id, { userId: 'leaves' });
    await insertCards(stays._id, game._id, { userId: 'stays' });
    await insertCards(leaves._id, game._id, { userId: 'leaves' });
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    await drive(() => GameState.nextGamePhaseAsync(game._id)); // PLAY, snapshot taken
    await Players.removeAsync(leaves._id);
    await Cards.removeAsync({ playerId: leaves._id });
    await Players.updateAsync(stays._id, { $set: { damage: 4 } }); // the crashed run's work

    await drive(() => GameState.resumeAsync(game._id));

    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId: game._id }).countAsync()).toBe(1);
    expect((await Players.findOneAsync(stays._id)).damage).toBe(0); // restored
  });

  it('resets the play-start fields and announces the replay once', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id);
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    await drive(() => GameState.nextGamePhaseAsync(game._id));
    await Games.updateAsync(game._id, {
      $set: {
        playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
        playPhaseCount: 4,
        cardsToPlay: [{ cardId: 1, playerId: player._id }],
        announceCard: { cardId: 1 },
        waitingForRespawn: [player._id],
      },
    });
    const { step } = await Games.findOneAsync(game._id);

    await drive(() => GameState.resumeAsync(game._id));

    expect(await Games.findOneAsync(game._id)).toMatchObject({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.IDLE,
      playPhaseCount: 1,
      cardsToPlay: [],
      announceCard: null,
      waitingForRespawn: [],
      step: step + 2, // the touch, then the play-start claim
    });
    expect(GameState.nextPlayPhaseAsync).toHaveBeenLastCalledWith(game._id);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages.filter((m) => m === RESUME_CHAT)).toHaveLength(1);
  });

  it('two sweepers on the same game: one touch wins, one replay runs', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id);
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    await drive(() => GameState.nextGamePhaseAsync(game._id));
    const { step } = await Games.findOneAsync(game._id);

    await drive(() =>
      Promise.all([GameState.resumeAsync(game._id), GameState.resumeAsync(game._id)])
    );

    expect((await Games.findOneAsync(game._id)).step).toBe(step + 2);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages.filter((m) => m === RESUME_CHAT)).toHaveLength(1);
  });

  it('refuses to restore from a snapshot for a different segment, and says so', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      segmentSnapshot: { segment: GameState.PHASE.DEAL, players: [], cards: [], deck: null },
    });
    const dispatch = vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();

    await drive(() => GameState.resumeAsync(game._id));

    expect(dispatch).not.toHaveBeenCalled();
    expect((await Games.findOneAsync(game._id)).step).toBe(0); // not even touched
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(game._id);
  });

  describe('outside the segments', () => {
    function spyDispatchers() {
      return {
        game: vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue(),
        play: vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue(),
        respawn: vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue(),
      };
    }

    it('RESPAWN with no robot picked yet picks one', async () => {
      const game = await insertGame({ gamePhase: GameState.PHASE.RESPAWN, respawnPlayerId: null });
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).toHaveBeenCalledWith(game._id);
      expect(d.respawn).not.toHaveBeenCalled();
      expect((await Games.findOneAsync(game._id)).step).toBe(1);
    });

    it('RESPAWN with a robot picked but no options yet computes them', async () => {
      const game = await insertGame({
        gamePhase: GameState.PHASE.RESPAWN,
        respawnPlayerId: 'p1',
        selectOptions: null,
      });
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.respawn).toHaveBeenCalledWith(game._id);
      expect(d.game).not.toHaveBeenCalled();
    });

    it('RESPAWN with options on the table is a human’s move: untouched', async () => {
      const game = await insertGame({
        gamePhase: GameState.PHASE.RESPAWN,
        respawnPlayerId: 'p1',
        selectOptions: [{ x: 1, y: 1 }],
      });
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).not.toHaveBeenCalled();
      expect(d.respawn).not.toHaveBeenCalled();
      expect((await Games.findOneAsync(game._id)).step).toBe(0);
    });

    // The player's move lasts as long as the robot's clock. Options still there after it
    // mean the timeout that should have answered died with its process.
    it.each([
      [
        'with a second left on the clock stays the player’s move',
        RESPAWN_SECONDS * 1000 - 1000,
        false,
      ],
      ['with the clock past gets the answer its lost timeout owed', RESPAWN_SECONDS * 1000, true],
    ])('RESPAWN with options on the table %s', async (_outcome, elapsedMs, resumed) => {
      const respawnClockAt = new Date(Date.now() - elapsedMs);
      const game = await insertGame({
        gamePhase: GameState.PHASE.RESPAWN,
        respawnPlayerId: 'p1',
        selectOptions: [{ x: 1, y: 1 }],
        respawnClockAt,
      });
      const d = spyDispatchers();
      const answer = vi.spyOn(GameState, 'autoRespawnIfTimedOutAsync').mockResolvedValue();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).not.toHaveBeenCalled();
      expect(d.respawn).not.toHaveBeenCalled();
      expect(answer).toHaveBeenCalledTimes(resumed ? 1 : 0);
      if (resumed) expect(answer).toHaveBeenCalledWith(game._id, respawnClockAt);
      expect((await Games.findOneAsync(game._id)).step).toBe(resumed ? 1 : 0);
    });

    it('PROGRAM with every living player submitted is kicked into the turn', async () => {
      // `timer: 0` is what a timeout leaves when it finds nobody left to submit — the
      // shape of a last submit whose claim lost to a concurrent one.
      const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, timer: 0 });
      await insertPlayer(game._id, { submitted: true });
      await insertPlayer(game._id, { submitted: false, lives: 0 }); // dead: does not count
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).toHaveBeenCalledWith(game._id);
      // The kick writes what the lost claim would have: a stale 0 would follow the game
      // into its next program phase, where every client auto-submits on sight of it.
      expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: -1, timerStartedAt: null });
    });

    // A late join cut off right after its insert leaves a seat marked `joining`: nobody
    // waits on it.
    it('PROGRAM with every living player submitted is kicked beside a seat a cut-off join left', async () => {
      const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, timer: 0 });
      await insertPlayer(game._id, { submitted: true });
      await insertPlayer(game._id, { joining: true, position: { x: -1, y: -1 } });
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).toHaveBeenCalledWith(game._id);
    });

    it('PROGRAM with someone still programming is untouched, however long it takes', async () => {
      const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
      await insertPlayer(game._id, { submitted: true });
      await insertPlayer(game._id, { submitted: false });
      const d = spyDispatchers();

      await drive(() => GameState.resumeAsync(game._id));

      expect(d.game).not.toHaveBeenCalled();
      expect((await Games.findOneAsync(game._id)).step).toBe(0);
    });

    it.each([GameState.PHASE.IDLE, GameState.PHASE.ENDED])(
      '%s: nothing to resume',
      async (gamePhase) => {
        const game = await insertGame({ gamePhase });
        const d = spyDispatchers();

        await drive(() => GameState.resumeAsync(game._id));

        expect(d.game).not.toHaveBeenCalled();
        expect(d.play).not.toHaveBeenCalled();
        expect((await Games.findOneAsync(game._id)).step).toBe(0);
      }
    );

    it('a game that no longer exists is not an error', async () => {
      await expect(GameState.resumeAsync('gone')).resolves.toBeUndefined();
    });
  });
});

describe('respawn phase: picking the next robot', () => {
  // Off-board parking spot for a dead robot on the 6x6 stub board.
  const PARKED = { x: 5, y: 6 };

  // A bounded second, not every timer: the options start the robot's respawn clock, and its
  // end would answer for the player.
  async function pickNext(gameId) {
    const p = GameState.nextGamePhaseAsync(gameId);
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    return Games.findOneAsync(gameId);
  }

  it('moves the robot to a free start tile and asks for a direction', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.RESPAWN });
    const dead = await insertPlayer(game._id, {
      needsRespawn: true,
      lives: 2,
      start: { x: 2, y: 2 },
      position: PARKED,
    });
    await Games.updateAsync(game._id, { $set: { waitingForRespawn: [dead._id] } });

    const gameDoc = await pickNext(game._id);

    expect(gameDoc.respawnPhase).toBe(GameState.RESPAWN_PHASE.CHOOSE_DIRECTION);
    expect(gameDoc.respawnPlayerId).toBe(dead._id);
    expect(gameDoc.selectOptions).toHaveLength(4);
    expect((await Players.findOneAsync(dead._id)).position).toEqual({ x: 2, y: 2 });
  });

  it('asks for a position instead when another robot holds the start tile', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.RESPAWN });
    const dead = await insertPlayer(game._id, {
      needsRespawn: true,
      lives: 2,
      start: { x: 2, y: 2 },
      position: PARKED,
    });
    await insertPlayer(game._id, { position: { x: 2, y: 2 } }); // the squatter
    await Games.updateAsync(game._id, { $set: { waitingForRespawn: [dead._id] } });

    const gameDoc = await pickNext(game._id);

    expect(gameDoc.respawnPhase).toBe(GameState.RESPAWN_PHASE.CHOOSE_POSITION);
    expect(gameDoc.selectOptions.length).toBeGreaterThan(0);
    expect((await Players.findOneAsync(dead._id)).position).toEqual(PARKED); // not moved
  });

  // A restart replays this step. The game document goes back to how it was before the
  // pick; the robot does not — the first run already put it on its own start tile.
  it('reaches the same decision when run again', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.RESPAWN });
    const dead = await insertPlayer(game._id, {
      needsRespawn: true,
      lives: 2,
      start: { x: 2, y: 2 },
      position: PARKED,
    });
    await Games.updateAsync(game._id, { $set: { waitingForRespawn: [dead._id] } });

    const first = await pickNext(game._id);
    expect(first.respawnPhase).toBe(GameState.RESPAWN_PHASE.CHOOSE_DIRECTION);

    await Games.updateAsync(game._id, {
      $set: {
        waitingForRespawn: [dead._id],
        respawnPlayerId: null,
        selectOptions: null,
        respawnUserId: null,
      },
    });
    const second = await pickNext(game._id);

    // Without the `_id` check the robot, now standing on its own start tile, would be
    // taken for a squatter and the second run would ask for a position instead.
    expect(second.respawnPhase).toBe(GameState.RESPAWN_PHASE.CHOOSE_DIRECTION);
    expect(second.selectOptions).toHaveLength(4);
    expect((await Players.findOneAsync(dead._id)).position).toEqual({ x: 2, y: 2 });
  });
});

describe('respawn phase: choosing a position', () => {
  it("offers every radius-1 tile (including the robot's own start tile) that isn't occupied or a void", async () => {
    const board = stubBoard();
    const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION });
    const player = await insertPlayer(game._id, { start: { x: 2, y: 2 } });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });
    board.getTile(2, 1).type = 'void'; // one of the 9 (3x3, center included) is a pit

    const p = GameState.nextRespawnPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    // radius 1 means the full 3x3 block around start, NOT excluding the start tile
    // itself (r=1's dx/dy loop has no r>1 guard) -> 9 candidates, minus 1 void.
    expect(gameDoc.selectOptions).toHaveLength(8);
    expect(gameDoc.selectOptions).toContainEqual({ x: 2, y: 2 }); // the start tile itself
    expect(gameDoc.selectOptions).not.toContainEqual({ x: 2, y: 1 });
  });

  it('expands outward ring by ring (house rule) when every radius-1 square, including the start tile, is blocked', async () => {
    const board = stubBoard();
    const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION });
    const player = await insertPlayer(game._id, { start: { x: 2, y: 2 } });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        board.getTile(2 + dx, 2 + dy).type = 'void';
      }
    }

    const p = GameState.nextRespawnPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.selectOptions.length).toBeGreaterThan(0);
    // every offered square is strictly radius >= 2 away (Chebyshev distance)
    for (const opt of gameDoc.selectOptions) {
      const dist = Math.max(Math.abs(opt.x - 2), Math.abs(opt.y - 2));
      expect(dist).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('respawn phase: choosing a direction', () => {
  it('offers all 4 directions when the robot respawned exactly on its start tile', async () => {
    stubBoard();
    const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION });
    const player = await insertPlayer(game._id, {
      start: { x: 2, y: 2 },
      position: { x: 2, y: 2 },
    });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });

    const p = GameState.nextRespawnPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.selectOptions).toHaveLength(4);
  });

  it('offers a direction only when its next 3 tiles are unoccupied, once the robot moved off its start tile', async () => {
    const board = stubBoard(10, 10);
    void board;
    const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION });
    const player = await insertPlayer(game._id, {
      start: { x: 5, y: 5 },
      position: { x: 5, y: 5 },
    });
    // A diagonal square: the one case the rule was applied to before it covered them all.
    await Players.updateAsync(player._id, { $set: { position: { x: 6, y: 6 } } });
    const blocker = await insertPlayer(game._id, { position: { x: 6, y: 4 } }); // 2 tiles UP
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });

    const p = GameState.nextRespawnPhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await p;

    const gameDoc = await Games.findOneAsync(game._id);
    // UP is blocked (a robot sits 2 tiles up); RIGHT/DOWN/LEFT have 3 clear tiles.
    expect(gameDoc.selectOptions).toHaveLength(3);
    expect(gameDoc.selectOptions.map((o) => o.dir)).not.toContain(GameLogic.UP);
    void blocker;
  });

  // Rules p.8, on any square but the archive. The robot re-enters at (5,4), straight above
  // its archive at (5,5), on a 10 x 10 board.
  describe('the line of sight', () => {
    const { UP, RIGHT, DOWN, LEFT } = GameLogic;
    const ARCHIVE = { x: 5, y: 5 };
    const ABOVE = { x: 5, y: 4 };

    async function facingsFor({ position = ABOVE, others = [], arrange = () => {} } = {}) {
      const board = stubBoard(10, 10);
      arrange(board);
      const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION });
      const player = await insertPlayer(game._id, { start: ARCHIVE, position });
      for (const at of others) await insertPlayer(game._id, { position: at });
      await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });

      const p = GameState.nextRespawnPhaseAsync(game._id);
      // Bounded: the options start the respawn clock.
      await vi.advanceTimersByTimeAsync(1000);
      await p;

      return (await Games.findOneAsync(game._id)).selectOptions.map((option) => option.dir);
    }

    it('keeps a robot straight above its archive from facing a robot 2 squares up', async () => {
      expect(await facingsFor({ others: [{ x: 5, y: 2 }] })).toEqual([RIGHT, DOWN, LEFT]);
    });

    it('lets a wall between them free that direction', async () => {
      const facings = await facingsFor({
        others: [{ x: 5, y: 2 }],
        // On the far side of the square next to the robot, so the line stops after one step.
        arrange: (board) => board.getTile(5, 3).addWall(UP),
      });

      expect(facings).toEqual([UP, RIGHT, DOWN, LEFT]);
    });

    it("lets a wall on the robot's own square free that direction too", async () => {
      const facings = await facingsFor({
        others: [{ x: 5, y: 3 }],
        arrange: (board) => board.getTile(5, 4).addWall(UP),
      });

      expect(facings).toEqual([UP, RIGHT, DOWN, LEFT]);
    });

    it('looks 3 squares far and no farther', async () => {
      expect(await facingsFor({ others: [{ x: 5, y: 1 }] })).toEqual([RIGHT, DOWN, LEFT]);
      expect(await facingsFor({ others: [{ x: 5, y: 0 }] })).toEqual([UP, RIGHT, DOWN, LEFT]);
    });

    it("ends the line at the board's edge, never looking off it", async () => {
      const log = vi.spyOn(console, 'log');

      // On the left edge, off its archive: LEFT has no square at all.
      const facings = await facingsFor({ position: { x: 0, y: 5 } });

      expect(facings).toContain(LEFT);
      expect(log.mock.calls.flat().join(' ')).not.toContain('No tile at');
    });

    it('offers all four when every line has a robot close, since the rule cannot be met', async () => {
      const facings = await facingsFor({
        others: [{ x: 5, y: 3 }, { x: 6, y: 4 }, ARCHIVE, { x: 4, y: 4 }],
      });

      expect(facings).toEqual([UP, RIGHT, DOWN, LEFT]);
    });
  });
});

// The squares come out nearest first, then clockwise from straight up. The order is more
// than tidiness: the first square on offer is where the robot lands when its clock runs out.
describe('respawn phase: the order of the squares on offer', () => {
  async function offered(start, arrange = () => {}) {
    const board = stubBoard();
    const game = await insertGame({ respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION });
    const player = await insertPlayer(game._id, { start, position: { x: 5, y: 6 } });
    await insertPlayer(game._id, { position: start }); // the robot that took the archive
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: player._id } });
    await arrange(board, game._id);

    const p = GameState.nextRespawnPhaseAsync(game._id);
    await vi.advanceTimersByTimeAsync(300);
    await p;

    return (await Games.findOneAsync(game._id)).selectOptions;
  }
  const squares = (...pairs) => pairs.map(([x, y]) => ({ x, y }));

  it('offers the eight squares around the archive up, right, down, left, then the corners', async () => {
    expect(await offered({ x: 2, y: 2 })).toEqual(
      squares([2, 1], [3, 2], [2, 3], [1, 2], [3, 1], [3, 3], [1, 3], [1, 1])
    );
  });

  it('skips a taken square, a pit and a square off the board, and keeps the order of the rest', async () => {
    // The archive is on the right edge, so right and both right corners are off the board.
    const options = await offered({ x: 5, y: 2 }, async (board, gameId) => {
      board.getTile(5, 3).type = 'void'; // down
      await insertPlayer(gameId, { position: { x: 4, y: 3 } }); // down-left
    });

    expect(options).toEqual(squares([5, 1], [4, 2], [4, 1])); // up, left, up-left
  });

  it('stays on ring 1 while it has one free square', async () => {
    const options = await offered({ x: 2, y: 2 }, (board) => {
      for (const [x, y] of [
        [2, 1],
        [3, 2],
        [2, 3],
        [1, 2],
        [3, 1],
        [3, 3],
        [1, 1],
      ]) {
        board.getTile(x, y).type = 'void';
      }
    });

    expect(options).toEqual(squares([1, 3]));
  });

  it('offers ring 2 in the same order once ring 1 is full', async () => {
    const options = await offered({ x: 2, y: 2 }, (board) => {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) board.getTile(2 + dx, 2 + dy).type = 'void';
      }
      board.getTile(4, 2).type = 'void'; // R2, so the walk has one to skip
    });

    expect(options).toEqual(
      squares(
        // U2, D2, L2
        [2, 0],
        [2, 4],
        [0, 2],
        // The eight between, from the one right of U2.
        [3, 0],
        [4, 1],
        [4, 3],
        [3, 4],
        [1, 4],
        [0, 3],
        [0, 1],
        [1, 0],
        // The corners, from up-right.
        [4, 0],
        [4, 4],
        [0, 4],
        [0, 0]
      )
    );
  });
});

// One clock per robot that reenters, for its square and its direction together. It starts
// with the robot's first options and the server answers when it ends. Every wait here is a
// bounded one: the clock is a real timeout, and running it out is what the tests are about.
describe('the respawn clock', () => {
  const { CHOOSE_POSITION, CHOOSE_DIRECTION } = GameState.RESPAWN_PHASE;
  const T0 = new Date('2026-12-04T12:00:00Z');
  const secondsAgo = (seconds) => new Date(T0.getTime() - seconds * 1000);
  const ARCHIVE = { x: 2, y: 2 };
  const PARKED = { x: 5, y: 6 };
  // Straight up from the archive: the first square on offer.
  const FIRST = { x: 2, y: 1 };
  const facings = (...dirs) => dirs.map((dir) => ({ x: 0, y: 0, dir }));

  beforeEach(() => vi.setSystemTime(T0));

  // A destroyed robot whose archive another robot has taken: parked while it owes a
  // square, standing on the first one while it owes a direction.
  async function reentering(respawnPhase, gameFields = {}, robotFields = {}) {
    stubBoard();
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPhase,
      ...gameFields,
    });
    const robot = await insertPlayer(game._id, {
      needsRespawn: true,
      lives: 2,
      start: ARCHIVE,
      position: respawnPhase === CHOOSE_POSITION ? PARKED : FIRST,
      direction: GameLogic.DOWN,
      ...robotFields,
    });
    await insertPlayer(game._id, { name: 'squatter', userId: 'user_2', position: ARCHIVE });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: robot._id } });
    return { gameId: game._id, robotId: robot._id };
  }

  const gameOf = ({ gameId }) => Games.findOneAsync(gameId);
  const robotOf = ({ robotId }) => Players.findOneAsync(robotId);
  const chatOf = async ({ gameId }) =>
    (await Chat.find({ gameId }).fetchAsync()).map((line) => line.message);
  // The robot is back in the race; what comes next is the phase machine's own business.
  const stopAfterReentry = () => vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

  async function prepareOptions(gameId) {
    const p = GameState.nextRespawnPhaseAsync(gameId);
    await vi.advanceTimersByTimeAsync(250);
    await p;
  }

  describe('starting, keeping and clearing it', () => {
    it.each([CHOOSE_POSITION, CHOOSE_DIRECTION])(
      'starts in the claim that puts the %s options on the table',
      async (respawnPhase) => {
        const entry = await reentering(respawnPhase);

        await prepareOptions(entry.gameId);

        const game = await gameOf(entry);
        expect(game.selectOptions.length).toBeGreaterThan(0);
        // The dispatcher's 250 ms after T0, in the same write as the options.
        expect(game.respawnClockAt).toEqual(new Date(T0.getTime() + 250));
        expect(game.step).toBe(1);
      }
    );

    it('keeps the clock a position choice started when the direction is offered', async () => {
      stopAfterReentry();
      const clockAt = secondsAgo(5);
      const entry = await reentering(CHOOSE_DIRECTION, { respawnClockAt: clockAt });

      await prepareOptions(entry.gameId);

      expect((await gameOf(entry)).respawnClockAt).toEqual(clockAt);
      // What is left of the clock, not a fresh one: 250 ms of it went on the dispatcher.
      await vi.advanceTimersByTimeAsync((RESPAWN_SECONDS - 5) * 1000 - 251);
      expect((await robotOf(entry)).needsRespawn).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect((await robotOf(entry)).needsRespawn).toBe(false);
    });

    it('takes a direction offered after the clock ran out at once', async () => {
      stopAfterReentry();
      const entry = await reentering(CHOOSE_DIRECTION, { respawnClockAt: secondsAgo(40) });

      await prepareOptions(entry.gameId);
      await vi.advanceTimersByTimeAsync(10);

      expect(await robotOf(entry)).toMatchObject({ direction: GameLogic.UP, needsRespawn: false });
      expect((await gameOf(entry)).respawnClockAt).toBeNull();
    });

    it('starts no timeout when the options claim is lost', async () => {
      const entry = await reentering(CHOOSE_POSITION);
      vi.spyOn(Game.prototype, 'advanceAsync').mockResolvedValue(false);

      await prepareOptions(entry.gameId);

      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the clock when the next robot is picked', async () => {
      const entry = await reentering(CHOOSE_POSITION, { respawnClockAt: secondsAgo(5) });
      await Games.updateAsync(entry.gameId, {
        $set: { respawnPlayerId: null, waitingForRespawn: [entry.robotId] },
      });
      vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue();

      const p = GameState.nextGamePhaseAsync(entry.gameId);
      await vi.advanceTimersByTimeAsync(250);
      await p;

      expect(await gameOf(entry)).toMatchObject({
        respawnPlayerId: entry.robotId,
        respawnClockAt: null,
      });
    });

    it('clears the clock on the way to the deal', async () => {
      const entry = await reentering(CHOOSE_DIRECTION, { respawnClockAt: secondsAgo(5) });
      await Games.updateAsync(entry.gameId, { $set: { respawnPlayerId: null } });
      guardRecursion('nextGamePhaseAsync');

      const p = GameState.nextGamePhaseAsync(entry.gameId);
      await vi.advanceTimersByTimeAsync(250);
      await p;

      expect(await gameOf(entry)).toMatchObject({
        gamePhase: GameState.PHASE.DEAL,
        respawnClockAt: null,
      });
    });
  });

  describe('running out', () => {
    it('places a robot whose player chose nothing on the first square, facing up, and says so', async () => {
      const drive = stopAfterReentry();
      const entry = await reentering(CHOOSE_POSITION);
      await prepareOptions(entry.gameId);
      expect((await gameOf(entry)).selectOptions[0]).toEqual(FIRST);

      // All but the last millisecond of the clock: still the player's move.
      await vi.advanceTimersByTimeAsync(RESPAWN_SECONDS * 1000 - 1);
      expect((await robotOf(entry)).position).toEqual(PARKED);
      expect(drive).not.toHaveBeenCalled();

      // The square when the clock runs out, then the direction as soon as it is offered.
      await vi.advanceTimersByTimeAsync(1 + 1000);

      expect(await robotOf(entry)).toMatchObject({
        position: FIRST,
        direction: GameLogic.UP,
        needsRespawn: false,
      });
      expect(await gameOf(entry)).toMatchObject({
        respawnPlayerId: null,
        respawnUserId: null,
        selectOptions: null,
        respawnClockAt: null,
      });
      expect(await chatOf(entry)).toEqual([
        'bot ran out of time and was placed at (2,1), facing up',
      ]);
      expect(drive).toHaveBeenCalledTimes(1);
    });

    it('faces a robot whose player chose only the square when the same clock runs out', async () => {
      stopAfterReentry();
      const entry = await reentering(CHOOSE_POSITION);
      await prepareOptions(entry.gameId);
      const clockAt = (await gameOf(entry)).respawnClockAt;

      // The player answers at 5 s, with the last square on offer rather than the first.
      await vi.advanceTimersByTimeAsync(5_000);
      const chosen = (await gameOf(entry)).selectOptions.at(-1);
      const answer = GameState.respawnAtAsync(
        await gameOf(entry),
        await robotOf(entry),
        chosen.x,
        chosen.y
      );
      await vi.advanceTimersByTimeAsync(250);
      await answer;
      expect((await gameOf(entry)).selectOptions).toHaveLength(4);

      await vi.advanceTimersByTimeAsync((RESPAWN_SECONDS - 5) * 1000 - 251);
      expect((await robotOf(entry)).needsRespawn).toBe(true);
      await vi.advanceTimersByTimeAsync(1);

      expect(new Date(Date.now() - RESPAWN_SECONDS * 1000)).toEqual(clockAt);
      expect(await robotOf(entry)).toMatchObject({
        position: chosen,
        direction: GameLogic.UP,
        needsRespawn: false,
      });
      expect(await chatOf(entry)).toEqual([
        `bot ran out of time and was placed at (${chosen.x},${chosen.y}), facing up`,
      ]);
    });

    const { UP, RIGHT, DOWN, LEFT } = GameLogic;
    it.each([
      ['up when it is on offer', facings(UP, RIGHT, DOWN, LEFT), UP, 'up'],
      ['up wherever it is listed', facings(LEFT, UP), UP, 'up'],
      ['right when up is blocked', facings(RIGHT, DOWN, LEFT), RIGHT, 'right'],
      ['the first one clockwise, not the first one listed', facings(LEFT, DOWN), DOWN, 'down'],
      ['left when it is all there is', facings(LEFT), LEFT, 'left'],
      ['up when nothing is on offer', [], UP, 'up'],
    ])('faces the robot %s', async (_rule, selectOptions, direction, word) => {
      stopAfterReentry();
      const clockAt = secondsAgo(30);
      const entry = await reentering(CHOOSE_DIRECTION, { respawnClockAt: clockAt, selectOptions });

      await GameState.autoRespawnIfTimedOutAsync(entry.gameId, clockAt);

      expect(await robotOf(entry)).toMatchObject({ direction, needsRespawn: false });
      expect(await chatOf(entry)).toEqual([
        `bot ran out of time and was placed at (2,1), facing ${word}`,
      ]);
    });

    // Each of these is a timeout that fires with nothing left for it to do.
    it.each([
      ['an earlier robot’s clock', {}, secondsAgo(90)],
      ['a game that has left the respawn phase', { gamePhase: GameState.PHASE.PROGRAM }, null],
      ['options that are not on the table', { selectOptions: null }, null],
      ['no clock on the game at all', { respawnClockAt: null }, secondsAgo(30)],
    ])('does nothing for %s', async (_case, gameFields, firedFor) => {
      const drive = stopAfterReentry();
      const clockAt = secondsAgo(30);
      const entry = await reentering(CHOOSE_DIRECTION, {
        respawnClockAt: clockAt,
        selectOptions: facings(GameLogic.UP),
        ...gameFields,
      });
      const before = await gameOf(entry);

      await GameState.autoRespawnIfTimedOutAsync(entry.gameId, firedFor ?? clockAt);

      expect(await gameOf(entry)).toEqual(before);
      expect(await robotOf(entry)).toMatchObject({ direction: GameLogic.DOWN, needsRespawn: true });
      expect(await chatOf(entry)).toEqual([]);
      expect(drive).not.toHaveBeenCalled();
    });

    it('does nothing for a game that is gone', async () => {
      await expect(
        GameState.autoRespawnIfTimedOutAsync('gone', secondsAgo(30))
      ).resolves.toBeUndefined();
    });

    it('does nothing once the player has answered both', async () => {
      const drive = stopAfterReentry();
      const entry = await reentering(CHOOSE_POSITION);
      await prepareOptions(entry.gameId);
      const square = (await gameOf(entry)).selectOptions[2];

      const position = GameState.respawnAtAsync(
        await gameOf(entry),
        await robotOf(entry),
        square.x,
        square.y
      );
      await vi.advanceTimersByTimeAsync(250);
      await position;
      await GameState.faceAsync(await gameOf(entry), await robotOf(entry), GameLogic.LEFT);
      const answered = await gameOf(entry);

      // Both timeouts of this clock, the square's and the direction's, fire when it runs out.
      await vi.advanceTimersByTimeAsync(RESPAWN_SECONDS * 1000 + 10_000);

      expect(await gameOf(entry)).toEqual(answered);
      expect(await robotOf(entry)).toMatchObject({ position: square, direction: GameLogic.LEFT });
      expect(await chatOf(entry)).toEqual([]);
      expect(drive).toHaveBeenCalledTimes(1);
    });

    it('says so in the log and in chat when the timeout fails', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const clockAt = secondsAgo(30);
      // No square on offer at all: nothing the timeout could place the robot on.
      const entry = await reentering(CHOOSE_POSITION, {
        respawnClockAt: clockAt,
        selectOptions: [],
      });

      GameState.scheduleRespawnTimeout(entry.gameId, clockAt, 0);
      await vi.advanceTimersByTimeAsync(0);

      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toContain(entry.gameId);
      expect(await chatOf(entry)).toEqual([
        'The reentry timer failed — please choose to continue.',
      ]);
      expect((await robotOf(entry)).position).toEqual(PARKED);
    });
  });

  // The player's method and the timeout give the same two answers, and nothing makes a
  // robot's write and the game's claim one write. Whichever lands second must change nothing.
  describe('racing the player', () => {
    const OTHER = { x: 3, y: 2 };
    const clockAt = secondsAgo(30);
    const bothSquares = { respawnClockAt: clockAt, selectOptions: [FIRST, OTHER] };

    // Let `first` run to its end right after the next read of the game, so that the caller
    // of that read goes on with a document that is already out of date.
    function afterTheNextGameRead(first) {
      const read = Games.findOneAsync.bind(Games);
      vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
        const stale = await read(...args);
        await first();
        return stale;
      });
    }

    it('the player’s square landing after the timeout’s claim moves nothing and claims nothing', async () => {
      const entry = await reentering(CHOOSE_POSITION, bothSquares);
      const dispatch = vi.spyOn(GameState, 'nextRespawnPhaseAsync');
      // The direction's own timeout would fire at once; what is on offer is what is read.
      vi.spyOn(GameState, 'scheduleRespawnTimeout').mockImplementation(() => {});
      const staleGame = await gameOf(entry);
      const staleRobot = await robotOf(entry);
      const announce = vi.fn();

      const timeout = GameState.autoRespawnIfTimedOutAsync(entry.gameId, clockAt);
      await vi.advanceTimersByTimeAsync(250);
      await timeout;
      const afterTimeout = await gameOf(entry);
      await GameState.respawnAtAsync(staleGame, staleRobot, OTHER.x, OTHER.y, announce);

      // One square: the timeout's. One claim for it, then the options claim.
      expect((await robotOf(entry)).position).toEqual(FIRST);
      expect(await gameOf(entry)).toEqual(afterTimeout);
      expect(afterTimeout.step).toBe(2);
      expect(announce).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledTimes(1);
      // And the directions are those of the square the robot really stands on.
      expect(afterTimeout.respawnPhase).toBe(CHOOSE_DIRECTION);
      expect(afterTimeout.selectOptions).toContainEqual({ x: 2, y: 0, dir: GameLogic.UP });
      expect(afterTimeout.selectOptions).toContainEqual({ x: 3, y: 1, dir: GameLogic.RIGHT });
    });

    it('the timeout’s square landing after the player’s claim moves nothing and claims nothing', async () => {
      const entry = await reentering(CHOOSE_POSITION, bothSquares);
      const dispatch = vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue();
      const game = await gameOf(entry);
      const robot = await robotOf(entry);
      afterTheNextGameRead(() => GameState.respawnAtAsync(game, robot, OTHER.x, OTHER.y));

      await GameState.autoRespawnIfTimedOutAsync(entry.gameId, clockAt);

      expect((await robotOf(entry)).position).toEqual(OTHER);
      expect((await gameOf(entry)).step).toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('the timeout’s direction landing after the player’s claim turns nothing and says nothing', async () => {
      const drive = stopAfterReentry();
      const entry = await reentering(CHOOSE_DIRECTION, {
        respawnClockAt: clockAt,
        selectOptions: facings(GameLogic.UP, GameLogic.LEFT),
      });
      const game = await gameOf(entry);
      const robot = await robotOf(entry);
      afterTheNextGameRead(() => GameState.faceAsync(game, robot, GameLogic.LEFT));

      await GameState.autoRespawnIfTimedOutAsync(entry.gameId, clockAt);

      expect(await robotOf(entry)).toMatchObject({
        direction: GameLogic.LEFT,
        needsRespawn: false,
      });
      expect((await gameOf(entry)).step).toBe(1);
      expect(await chatOf(entry)).toEqual([]);
      expect(drive).toHaveBeenCalledTimes(1);
    });

    // The player's write landed and their claim did not, so the timeout's claim is the one
    // that goes on. Its line names what the robot got, not what the timeout asked for.
    it('names the direction the robot really faces when the player’s write came first', async () => {
      stopAfterReentry();
      const entry = await reentering(CHOOSE_DIRECTION, {
        respawnClockAt: clockAt,
        selectOptions: facings(GameLogic.UP, GameLogic.LEFT),
      });
      await Players.updateAsync(entry.robotId, {
        $set: { direction: GameLogic.LEFT, needsRespawn: false },
      });

      await GameState.autoRespawnIfTimedOutAsync(entry.gameId, clockAt);

      expect((await robotOf(entry)).direction).toBe(GameLogic.LEFT);
      expect(await chatOf(entry)).toEqual([
        'bot ran out of time and was placed at (2,1), facing left',
      ]);
    });
  });
});

// A guest the owner let in takes a seat first thing in the deal, on the start point it would
// have had at the start of the game, and is dealt in with the rest. Every wait is a bounded
// second: past the phase delay, well short of the 30 s clock a deal can arm.
describe('the deal seats a guest the owner let in', () => {
  const { UP, RIGHT, LEFT } = GameLogic;
  // Five start points along the bottom row of the 6 x 6 stub board, all facing up.
  const STARTS = [0, 1, 2, 3, 4].map((x) => ({ x, y: 5, direction: UP }));

  afterEach(() => setInBootGrace(() => false));

  async function seed(gameOverrides = {}) {
    stubBoard().startpoints = STARTS.map((start) => ({ ...start }));
    const game = await insertGame({ gamePhase: GameState.PHASE.DEAL, ...gameOverrides });
    await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
    return game;
  }

  // A robot seated at the start, standing on its start point unless `fields` moves it.
  async function robot(gameId, robotId, fields = {}) {
    const { x, y, direction } = STARTS[robotId];
    const player = await insertPlayer(gameId, {
      name: `robot${robotId}`,
      userId: `robot${robotId}`,
      robotId: String(robotId),
      start: { x, y, direction },
      position: { x, y },
      direction,
      ...fields,
    });
    await insertCards(player._id, gameId, { userId: player.userId });
    return player;
  }

  // An account and its request. `loginAs` is not used: it makes every account online.
  async function guest(gameId, userId, options = {}) {
    const { online = true, status = 'approved', answeredAt = 1000, _id } = options;
    if (!(await Meteor.users.findOneAsync(userId))) {
      await Meteor.users.insertAsync({
        _id: userId,
        profile: { name: userId },
        status: { online },
      });
    }
    await JoinRequests.insertAsync({
      _id: _id ?? joinRequestId(gameId, userId),
      gameId,
      userId,
      name: userId,
      status,
      askedAt: 1,
      answeredAt: status === 'pending' ? null : answeredAt,
    });
  }

  async function deal(gameId) {
    const p = GameState.nextGamePhaseAsync(gameId);
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    return Games.findOneAsync(gameId);
  }

  // The next round's deal, entered by the claim the turn would take.
  async function dealAgain(gameId) {
    const game = await Games.findOneAsync(gameId);
    await game.advanceAsync({ $set: { gamePhase: GameState.PHASE.DEAL } });
    return deal(gameId);
  }

  const seatOf = (gameId, userId) => Players.findOneAsync({ gameId, userId });
  const requestsOf = (gameId) => JoinRequests.find({ gameId }).fetchAsync();
  const chatOf = async (gameId) =>
    (await Chat.find({ gameId }).fetchAsync()).map((line) => line.message);

  it('seats the guest on the lowest free start point after a leave', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await robot(game._id, 2); // robot 1 left
    await guest(game._id, 'gus');

    const gameDoc = await deal(game._id);

    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(await seatOf(game._id, 'gus')).toMatchObject({
      name: 'gus',
      robotId: '1',
      start: STARTS[1],
      position: { x: 1, y: 5 },
      direction: UP,
      lives: 3,
      damage: 0,
      visited_checkpoints: 0,
      submitted: false,
    });
    expect(await chatOf(game._id)).toContain('gus joined the game');
    // Seated, so the request is done with once the program phase is open.
    expect(await requestsOf(game._id)).toEqual([]);
  });

  it('gives every robot its own number, the oldest answer first', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await robot(game._id, 2);
    // Asked in this order, answered in the other.
    await guest(game._id, 'hal', { answeredAt: 2000 });
    await guest(game._id, 'gus', { answeredAt: 1000 });

    await deal(game._id);

    expect((await seatOf(game._id, 'gus')).robotId).toBe('1');
    expect((await seatOf(game._id, 'hal')).robotId).toBe('3');
    const robotIds = (await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.robotId);
    expect(new Set(robotIds).size).toBe(4);
  });

  it('puts the guest on the nearest free square when a robot stands on its start point', async () => {
    const game = await seed();
    await robot(game._id, 0, { position: { x: 1, y: 5 } }); // on start point 1
    await guest(game._id, 'gus');

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toMatchObject({
      robotId: '1',
      // Its archive is still the start point it was given.
      start: STARTS[1],
      // Straight up: the first square a reentering robot is offered.
      position: { x: 1, y: 4 },
    });
  });

  // Out of play by its flag, never by where it is: no other rule may count it.
  it('counts no robot waiting to reenter as standing on the start point', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await robot(game._id, 2, { position: { x: 1, y: 5 }, needsRespawn: true, lives: 2 });
    await guest(game._id, 'gus');

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toMatchObject({ robotId: '1', position: { x: 1, y: 5 } });
  });

  it('faces a robot seated off its start point away from any robot in sight', async () => {
    const game = await seed();
    await robot(game._id, 0, { position: { x: 1, y: 5 } }); // on start point 1
    await robot(game._id, 2, { position: { x: 1, y: 2 } }); // two squares above (1,4)
    await guest(game._id, 'gus');

    await deal(game._id);

    // Up has a robot two squares away; right is the first way that is clear.
    expect(await seatOf(game._id, 'gus')).toMatchObject({
      position: { x: 1, y: 4 },
      direction: RIGHT,
    });
  });

  it('faces the way its start point does when no way is clear', async () => {
    const game = await seed();
    BoardBox.getBoard('stub-board').startpoints[1].direction = LEFT;
    await robot(game._id, 0, { position: { x: 1, y: 5 } }); // on start point 1, below (1,4)
    await robot(game._id, 2, { position: { x: 1, y: 3 } }); // above
    await robot(game._id, 3, { position: { x: 2, y: 4 } }); // right
    await robot(game._id, 4, { position: { x: 0, y: 4 } }); // left
    await guest(game._id, 'gus');

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toMatchObject({
      position: { x: 1, y: 4 },
      direction: LEFT,
    });
  });

  it('deals the guest nine cards in the same deal, from the same deck', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus');

    await deal(game._id);

    const seat = await seatOf(game._id, 'gus');
    const rows = await Cards.find({ gameId: game._id }).fetchAsync();
    expect(rows.find((row) => row.playerId === seat._id)).toMatchObject({
      userId: 'gus',
      chosenCards: [-1, -1, -1, -1, -1],
    });
    expect(rows.find((row) => row.playerId === seat._id).handCards).toHaveLength(9);
    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.cards).toHaveLength(84 - 18);
    // Every card is somewhere, exactly once.
    expect([...deck.cards, ...rows.flatMap((row) => row.handCards)].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 84 }, (_, i) => i)
    );
  });

  it('counts the new player as owing in a timed round', async () => {
    const game = await seed({ timedRounds: true });
    // Announced a power-down, so the deal submits it: alone, nobody would owe anything.
    await robot(game._id, 0, { powerState: GameLogic.DOWN });
    await guest(game._id, 'gus');
    guardRecursion('nextGamePhaseAsync');

    const gameDoc = await deal(game._id);

    expect(gameDoc).toMatchObject({ gamePhase: GameState.PHASE.PROGRAM, timer: 1 });
    expect((await seatOf(game._id, 'gus')).submitted).toBe(false);
  });

  it('removes the request of a guest it seated in a timed game too', async () => {
    const game = await seed({ timedRounds: true });
    await robot(game._id, 0);
    await guest(game._id, 'gus');

    const gameDoc = await deal(game._id);

    expect(gameDoc.timer).toBe(1);
    expect(await seatOf(game._id, 'gus')).toBeDefined();
    expect(await requestsOf(game._id)).toEqual([]);
  });

  it('drops a guest who is offline at the deal, and says so', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus', { online: false });

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toBeUndefined();
    expect(await requestsOf(game._id)).toEqual([]);
    expect(await chatOf(game._id)).toContain('gus was not here and lost the seat');
  });

  it('passes an offline guest over inside the boot grace and seats them at the next deal', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus', { online: false });
    setInBootGrace(() => true);

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toBeUndefined();
    expect(await requestsOf(game._id)).toEqual([
      expect.objectContaining({ userId: 'gus', status: 'approved' }),
    ]);
    expect((await chatOf(game._id)).join('\n')).not.toContain('gus');

    // The browser is back; the grace has not run out, and need not have.
    await Meteor.users.updateAsync('gus', { $set: { 'status.online': true } });
    await dealAgain(game._id);

    expect((await seatOf(game._id, 'gus')).robotId).toBe('1');
    expect(await requestsOf(game._id)).toEqual([]);
  });

  // The guest gave the seat up between the read of the approved rows and the seat.
  it('seats no guest whose request went after the list was read', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus');
    const find = JoinRequests.find.bind(JoinRequests);
    vi.spyOn(JoinRequests, 'find').mockImplementationOnce((...args) => {
      const cursor = find(...args);
      return {
        fetchAsync: async () => {
          const rows = await cursor.fetchAsync();
          await JoinRequests.removeAsync(joinRequestId(game._id, 'gus'));
          return rows;
        },
      };
    });

    const gameDoc = await deal(game._id);

    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(await seatOf(game._id, 'gus')).toBeUndefined();
    expect(await Cards.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(0);
    expect(await chatOf(game._id)).not.toContain('gus joined the game');
  });

  it('tells a guest there is no seat left when every robot is taken, and drops the request', async () => {
    const game = await seed({ max_player: 2 });
    await robot(game._id, 0);
    await robot(game._id, 1);
    await guest(game._id, 'gus');

    await deal(game._id);

    expect(await seatOf(game._id, 'gus')).toBeUndefined();
    expect(await requestsOf(game._id)).toEqual([]);
    expect(await chatOf(game._id)).toContain('No seat left for gus');
  });

  // One row per user and game by its `_id`, so a second can only come from outside the methods.
  it('seats one robot for two approved rows of one user', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus');
    await guest(game._id, 'gus', { _id: 'a second row', answeredAt: 2000 });

    await deal(game._id);

    expect(await Players.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(1);
    expect(await requestsOf(game._id)).toEqual([]);
  });

  // A crash between the claim that opens PROGRAM and the cleanup leaves the request behind.
  it('skips a guest seated already whose request outlived the last deal, and removes it', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await robot(game._id, 1, { name: 'gus', userId: 'gus' });
    await guest(game._id, 'gus');

    await deal(game._id);

    expect(await Players.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(1);
    expect((await seatOf(game._id, 'gus')).robotId).toBe('1');
    expect(await chatOf(game._id)).not.toContain('gus joined the game');
    expect(await requestsOf(game._id)).toEqual([]);
  });

  it('leaves pending, denied, dismissed and left rows where they are', async () => {
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus');
    await guest(game._id, 'pen', { status: 'pending' });
    await guest(game._id, 'den', { status: 'denied' });
    await guest(game._id, 'dis', { status: 'dismissed' });
    await guest(game._id, 'lef', { status: 'left' });

    await deal(game._id);

    expect((await requestsOf(game._id)).map((row) => [row.userId, row.status])).toEqual([
      ['pen', 'pending'],
      ['den', 'denied'],
      ['dis', 'dismissed'],
      ['lef', 'left'],
    ]);
    for (const userId of ['pen', 'den', 'dis', 'lef']) {
      expect(await seatOf(game._id, userId)).toBeUndefined();
    }
  });

  // The unique index on cards `playerId` refuses a second insert for a seat, so the seat writes
  // its cards row as the join and the deal do, and a row written for it first stays the only one.
  it('keeps one cards row when one is written for the seat between its two rows', async () => {
    // The index server/indexes.ts makes at startup.
    await Cards.createIndexAsync({ playerId: 1 }, { unique: true });
    const game = await seed();
    await robot(game._id, 0);
    await guest(game._id, 'gus');
    const insert = Players.insertAsync.bind(Players);
    vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
      const id = await insert(doc);
      await writeCardsRowAsync(game._id, id, doc.userId);
      return id;
    });

    await deal(game._id);

    const seat = await seatOf(game._id, 'gus');
    const rows = await Cards.find({ playerId: seat._id }).fetchAsync();
    expect(rows).toHaveLength(1);
    expect(rows[0].handCards).toHaveLength(9);
  });

  it('changes nothing in the first deal of a game, which has no requests', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.IDLE });
    for (const userId of ['ann', 'bob']) {
      const player = await insertPlayer(game._id, { name: userId, userId });
      await insertCards(player._id, game._id, { userId });
    }
    const updates = vi.spyOn(Games, 'updateAsync');
    const seats = vi.spyOn(Players, 'insertAsync');
    const removals = vi.spyOn(JoinRequests, 'removeAsync');

    const gameDoc = await deal(game._id);

    // The two claims it always took, IDLE -> DEAL and DEAL -> PROGRAM, and no other write.
    expect(gameDoc).toMatchObject({ gamePhase: GameState.PHASE.PROGRAM, step: 2, ranked: true });
    expect(updates).toHaveBeenCalledTimes(2);
    expect(seats).not.toHaveBeenCalled();
    expect(removals).not.toHaveBeenCalled();
  });

  // Written by the claim that opens PROGRAM, from the rows there are then. A replay of the deal
  // restores the seats but not the game document, so the mark cannot come before that claim.
  describe('the ranked mark', () => {
    const rankedWrites = (updates) =>
      updates.mock.calls
        .map(([, modifier]) => modifier.$set)
        .filter(($set) => $set && 'ranked' in $set);
    const OPENS_PROGRAM = expect.objectContaining({
      gamePhase: GameState.PHASE.PROGRAM,
      ranked: true,
    });

    it('marks a solo game ranked when a late robot makes two, and keeps it when that one leaves', async () => {
      const game = await seed({ ranked: false });
      await robot(game._id, 0);
      await guest(game._id, 'gus');
      const updates = vi.spyOn(Games, 'updateAsync');

      const gameDoc = await deal(game._id);
      expect(gameDoc.ranked).toBe(true);
      // No claim of its own: the two claims of a deal, the second carrying the mark.
      expect(rankedWrites(updates)).toEqual([OPENS_PROGRAM]);
      expect(gameDoc.step).toBe(2);

      const live = await Games.findOneAsync(game._id);
      await removePlayerAsync(live, await seatOf(game._id, 'gus'), 'gus left the game');
      expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
      expect((await Games.findOneAsync(game._id)).ranked).toBe(true);
      // Alone again at the next deal: never turned off.
      expect((await dealAgain(game._id)).ranked).toBe(true);
      expect(rankedWrites(updates)).toEqual([OPENS_PROGRAM]);
    });

    it('writes no mark in a game that is ranked already', async () => {
      const game = await seed({ ranked: true });
      await robot(game._id, 0);
      await robot(game._id, 1);
      await guest(game._id, 'gus');
      const updates = vi.spyOn(Games, 'updateAsync');

      const gameDoc = await deal(game._id);

      expect(await seatOf(game._id, 'gus')).toBeDefined();
      expect(rankedWrites(updates)).toEqual([]);
      // The two claims of a deal: the announce, and the one that opens PROGRAM.
      expect(gameDoc.step).toBe(2);
    });

    it('leaves a solo game unranked when the deal seats nobody', async () => {
      const game = await seed({ ranked: false });
      await robot(game._id, 0);
      await guest(game._id, 'gus', { online: false });

      const gameDoc = await deal(game._id);

      expect(await seatOf(game._id, 'gus')).toBeUndefined();
      expect(gameDoc).toMatchObject({ gamePhase: GameState.PHASE.PROGRAM, ranked: false });
    });

    // Another driver took the game during the deal: the lost claim stops it, mark and all.
    it('writes no mark when the claim that opens PROGRAM is lost', async () => {
      const game = await seed({ ranked: false });
      await robot(game._id, 0);
      await guest(game._id, 'gus');
      let taken = false;
      // Just after the seat's cards row, inserted or upserted.
      for (const name of ['insertAsync', 'upsertAsync']) {
        const write = Cards[name].bind(Cards);
        vi.spyOn(Cards, name).mockImplementation(async (...args) => {
          const result = await write(...args);
          const userId = name === 'insertAsync' ? args[0].userId : args[1].$setOnInsert?.userId;
          if (!taken && userId === 'gus') {
            taken = true;
            await Games.updateAsync(game._id, { $inc: { step: 1 } });
          }
          return result;
        });
      }

      const gameDoc = await deal(game._id);

      expect(gameDoc).toMatchObject({ gamePhase: GameState.PHASE.DEAL, ranked: false });
      expect(await seatOf(game._id, 'gus')).toBeDefined();
    });

    it('leaves a game from before the mark without one', async () => {
      const game = await seed();
      await robot(game._id, 0);
      await guest(game._id, 'gus');

      const gameDoc = await deal(game._id);

      expect(await seatOf(game._id, 'gus')).toBeDefined();
      expect(gameDoc.ranked).toBeUndefined();
    });
  });
});
