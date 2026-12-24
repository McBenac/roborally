import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crashAtWrite, resetFakeCollections, writeCount } from '../setup.js';
import { insertGame, insertPlayer, insertCards, insertDeck } from '../helpers/fixtures.js';
import {
  autoSubmitIfTimedOut,
  CardLogic,
  forceSubmitStragglersAsync,
  scheduleAutoSubmit,
  startProgramTimerAsync,
  startTimerIfLastOwingAsync,
} from '../../both/cardlogic.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Games } from '../../collections/games.ts';
import { Players } from '../../collections/players.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('dealCardsAsync', () => {
  it('deals _MAX_NUMBER_OF_CARDS - damage cards, popped off the END of the deck', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 2 });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 20 }, (_, i) => i) }); // 0..19

    await CardLogic.dealCardsAsync(game, player);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toEqual([19, 18, 17, 16, 15, 14, 13]); // 9 - 2 = 7 cards
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.cards).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('throws when the deck runs out mid-deal instead of putting undefined in the hand', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0 });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [] });

    await expect(CardLogic.dealCardsAsync(game, player)).rejects.toThrow(
      `Deck exhausted for game ${game._id}`
    );
  });

  it('deals one extra card with the extra_memory option', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0, optionCards: { extra_memory: true } });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: Array.from({ length: 20 }, (_, i) => i) });

    await CardLogic.dealCardsAsync(game, player);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toHaveLength(10); // 9 + 1
  });

  // Two robots powered up at the same instant, or a guest seated while one powers up: both
  // deals read the same deck. Each card has to end up in exactly one place.
  it('gives two deals at the same time different cards, and takes both off the deck', async () => {
    const game = await insertGame();
    const a = await insertPlayer(game._id, { userId: 'a', damage: 0 });
    const b = await insertPlayer(game._id, { userId: 'b', damage: 0 });
    await insertCards(a._id, game._id, { userId: 'a' });
    await insertCards(b._id, game._id, { userId: 'b' });
    const everyCard = Array.from({ length: 30 }, (_, i) => i);
    await insertDeck(game._id, { cards: everyCard });

    await Promise.all([CardLogic.dealCardsAsync(game, a), CardLogic.dealCardsAsync(game, b)]);

    const handA = (await Cards.findOneAsync({ playerId: a._id })).handCards;
    const handB = (await Cards.findOneAsync({ playerId: b._id })).handCards;
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    expect(handA).toHaveLength(9);
    expect(handB).toHaveLength(9);
    expect(deck).toHaveLength(30 - 18);
    expect([...deck, ...handA, ...handB].sort((x, y) => x - y)).toEqual(everyCard);
  });

  // The seat went between the draw and the write (the owner removed the robot as it powered
  // up): the hand has no row to land in, and goes back to the deck.
  it('puts the hand back in the deck when the cards row is gone before it is written', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0 });
    await insertCards(player._id, game._id);
    const everyCard = Array.from({ length: 20 }, (_, i) => i);
    await insertDeck(game._id, { cards: everyCard });
    const update = Cards.updateAsync.bind(Cards);
    vi.spyOn(Cards, 'updateAsync').mockImplementationOnce(async (...args) => {
      await Cards.removeAsync({ playerId: player._id });
      return await update(...args);
    });

    await CardLogic.dealCardsAsync(game, player);

    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    expect([...deck].sort((x, y) => x - y)).toEqual(everyCard);
  });

  it('deals nothing when damage already meets or exceeds the max hand size', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 9 });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });

    await CardLogic.dealCardsAsync(game, player);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toEqual([]);
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.cards).toEqual([1, 2, 3]); // untouched
  });
});

describe('discardCardsAsync', () => {
  it('returns unused hand cards and not-locked chosen cards to the deck, resetting those slots', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0, cards: [1, 2, 3, 4, 5] });
    await insertCards(player._id, game._id, {
      handCards: [1, 2, 3],
      chosenCards: [10, 11, -1, -1, -1],
    });
    await insertDeck(game._id, { cards: [500] });

    await CardLogic.discardCardsAsync(game, player);

    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect([...deckDoc.cards].sort((a, b) => a - b)).toEqual([1, 2, 3, 10, 11, 500]);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toEqual([]);
    expect(cardsDoc.chosenCards).toEqual([-1, -1, -1, -1, -1]);

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.cards).toEqual([-1, -1, -1, -1, -1]);
    expect(playerDoc.playedCardsCnt).toBe(0);
    expect(playerDoc.chosenCardsCnt).toBe(0);
  });

  it('leaves cards locked by damage untouched (characterization of the "locked slot" rule)', async () => {
    const game = await insertGame();
    // lockedCnt() = max(0, CARD_SLOTS + damage - _MAX_NUMBER_OF_CARDS) = max(0, 5+5-9) = 1
    const player = await insertPlayer(game._id, {
      damage: 5,
      cards: [1, 2, 3, 4, CardLogic.COVERED],
    });
    await insertCards(player._id, game._id, {
      handCards: [],
      chosenCards: [-1, -1, -1, -1, 99], // slot 4 ("locked") holds card 99
    });
    await insertDeck(game._id, { cards: [] });

    await CardLogic.discardCardsAsync(game, player);

    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.cards).not.toContain(99); // the locked card never returns to the deck

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.chosenCards).toEqual([-1, -1, -1, -1, 99]); // locked slot preserved

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.cards).toEqual([-1, -1, -1, -1, CardLogic.COVERED]); // locked slot preserved
    expect(playerDoc.chosenCardsCnt).toBe(1); // === lockedCnt()
  });

  it('is a no-op (besides logging) when the player has no Cards doc yet', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id);
    await insertDeck(game._id, { cards: [7] });

    await expect(CardLogic.discardCardsAsync(game, player)).resolves.not.toThrow();
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.cards).toEqual([7]);
  });
});

describe('submitCardsAsync', () => {
  it('a powered-down player is submitted with damage reset to 0, without touching their cards', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { powerState: GameLogic.OFF, damage: 4 });
    const other = await insertPlayer(game._id); // keeps readyPlayerCnt below playerCnt
    await insertCards(player._id, game._id, { handCards: [1], chosenCards: [1, -1, -1, -1, -1] });

    await CardLogic.submitCardsAsync(player);

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.submitted).toBe(true);
    expect(playerDoc.damage).toBe(0);
    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.chosenCards).toEqual([1, -1, -1, -1, -1]); // untouched
    void other;
  });

  // "Continue power down" repairs every point, and a register is locked only by damage: the
  // card the last power-down left locked goes back to the deck with the damage. Kept, it
  // sat in a register no damage locked, and the next lock drew over it and lost it.
  it('staying powered down hands a locked register card back to the deck', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      powerState: GameLogic.OFF,
      optionalInstantPowerDown: true,
      damage: 5,
      cards: [-1, -1, -1, -1, 50],
      chosenCardsCnt: 1,
    });
    await insertCards(player._id, game._id, { chosenCards: [-1, -1, -1, -1, 50] });
    await insertDeck(game._id, { cards: [201, 202, 203] });

    expect(await CardLogic.markSubmittedAsync(player)).toBe(true);

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.damage).toBe(0);
    expect(playerDoc.cards).toEqual([-1, -1, -1, -1, -1]);
    expect(playerDoc.chosenCardsCnt).toBe(0);
    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.chosenCards).toEqual([-1, -1, -1, -1, -1]);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toEqual([201, 202, 203, 50]);

    // Five hits during the turn lock the last register again, with a card from the deck.
    const hit = await Players.findOneAsync(player._id);
    for (let i = 0; i < 5; i++) await hit.addDamageAsync(1);
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    const registers = (await Cards.findOneAsync({ playerId: player._id })).chosenCards;
    expect([...deck, ...registers.filter((c) => c >= 0)].sort((a, b) => a - b)).toEqual([
      50, 201, 202, 203,
    ]);
  });

  it('hands the locked card back once when two stay-down submits race', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      powerState: GameLogic.OFF,
      optionalInstantPowerDown: true,
      damage: 6,
      cards: [-1, -1, -1, 40, 50],
      chosenCardsCnt: 2,
    });
    await insertCards(player._id, game._id, { chosenCards: [-1, -1, -1, 40, 50] });
    await insertDeck(game._id, { cards: [201] });

    const marks = await Promise.all([
      CardLogic.markSubmittedAsync(player),
      CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id)),
    ]);

    expect(marks.filter(Boolean)).toHaveLength(1);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toEqual([201, 40, 50]);
    expect((await Cards.findOneAsync({ playerId: player._id })).chosenCards).toEqual([
      -1, -1, -1, -1, -1,
    ]);
  });

  it('replaces an illegal (not-in-hand) card with a random one from the remaining hand, and force-fills unsubmitted slots (characterization)', async () => {
    // The exhausted-hand branch is a genuine "shouldn't happen" — a full hand always
    // covers the unlocked slots exactly — so it reports through console.error, which
    // both/logging.ts leaves live in production. Assert on it rather than letting it
    // print: it is the only signal this path produces, and it belongs in the test
    // rather than in the suite's output.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0, cards: [0, 0, 0, 0, 0] });
    const other = await insertPlayer(game._id);
    // Only slot 0 was "submitted" (with a card not actually in hand); slots 1-4 are
    // still CardLogic.EMPTY, as if the player never finished programming.
    await insertCards(player._id, game._id, {
      handCards: [42],
      chosenCards: [999, -1, -1, -1, -1],
    });

    await CardLogic.submitCardsAsync(player);

    // One card in hand fills slot 0, leaving nothing for slots 1-4.
    expect(errors.mock.calls.map(([msg]) => msg)).toEqual([
      'No available cards to fill slot 1!',
      'No available cards to fill slot 2!',
      'No available cards to fill slot 3!',
      'No available cards to fill slot 4!',
    ]);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    // The only hand card (42) is deterministically picked to replace slot 0 — with a
    // single-card hand there's no randomness in *which* card gets picked.
    expect(cardsDoc.chosenCards[0]).toBe(42);
    expect(cardsDoc.handCards).toEqual([]); // the one hand card got consumed
    // Slots 1-4 had no hand cards left to fill them with, so they come back EMPTY.
    expect(cardsDoc.chosenCards.slice(1)).toEqual([-1, -1, -1, -1]);

    const playerDoc = await Players.findOneAsync(player._id);
    expect(playerDoc.cards[0]).toBe(CardLogic.RANDOM);
    expect(playerDoc.cards.slice(1)).toEqual([-1, -1, -1, -1]);
    void other;
  });

  // Regression: placing a card in a register does not remove it from the hand, so the
  // old single-pass verify let the random draw for an earlier EMPTY slot consume a card
  // programmed in a LATER slot — which was then evicted as "illegal" and replaced.
  // Observed live: program [-1, -1, 2, -1, -1], the slot-1 draw took card 2 out of the
  // hand, and the player's own pick got logged as `illegal card detected: 2!`.
  it('never steals a programmed card to random-fill an earlier empty slot', async () => {
    // Math.random pinned to 0 makes every draw take the first card of the pool — with
    // the programmed card first in hand, the old code stole it deterministically.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      damage: 0,
      cards: [-1, -1, CardLogic.COVERED, -1, -1],
    });
    const other = await insertPlayer(game._id); // keeps readyPlayerCnt below playerCnt
    await insertCards(player._id, game._id, {
      handCards: [2, 28, 76, 60, 10, 55],
      chosenCards: [-1, -1, 2, -1, -1],
    });

    await CardLogic.submitCardsAsync(player);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    // The player's pick stays in its register; the reserved card is never drawn, so
    // the four fills take the rest of the hand in order (Math.random = 0).
    expect(cardsDoc.chosenCards).toEqual([28, 76, 2, 60, 10]);
    expect(cardsDoc.handCards).toEqual([55]);

    const playerDoc = await Players.findOneAsync(player._id);
    // Slot 2 keeps its covered back — it was not re-marked as randomly assigned.
    expect(playerDoc.cards).toEqual([
      CardLogic.RANDOM,
      CardLogic.RANDOM,
      CardLogic.COVERED,
      CardLogic.RANDOM,
      CardLogic.RANDOM,
    ]);
    void other;
  });

  it('passes exactly-in-hand submitted cards through untouched', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { damage: 0, cards: [9, 9, 9, 9, 9] });
    const other = await insertPlayer(game._id);
    await insertCards(player._id, game._id, {
      handCards: [1, 2, 3],
      chosenCards: [3, 2, 1, -1, -1],
    });

    await CardLogic.submitCardsAsync(player);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.chosenCards.slice(0, 3)).toEqual([3, 2, 1]);
    const playerDoc = await Players.findOneAsync(player._id);
    // legal cards never touch `player.cards` — it's only overwritten on the
    // illegal/random-fill path.
    expect(playerDoc.cards[0]).toBe(9);
    void other;
  });

  it('starts the auto-submit timer when exactly one player is left unsubmitted, and that timer force-submits them', async () => {
    vi.useFakeTimers();
    const game = await insertGame();
    const first = await insertPlayer(game._id, { name: 'first' });
    const last = await insertPlayer(game._id, { name: 'last', damage: 0 });
    await insertCards(first._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    await insertCards(last._id, game._id, { handCards: [], chosenCards: [-1, -1, -1, -1, -1] });
    // Once the timer force-submits `last`, every living player has submitted, which
    // would otherwise cascade into a full GameState phase-machine run — out of scope
    // for this test, so stub the phase transition and just assert it gets triggered.
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    await CardLogic.submitCardsAsync(first);

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);

    // GameLogic.TIMER (30s) for the countdown, then the fixed 2500ms grace delay
    // inside autoSubmitIfTimedOut before it force-submits.
    await vi.advanceTimersByTimeAsync(GameLogic.TIMER * 1000 + 2500 + 10);

    const lastDoc = await Players.findOneAsync(last._id);
    expect(lastDoc.submitted).toBe(true);
    // last's forced submit makes readyPlayerCnt === playerCnt, so the phase advances.
    expect(nextPhase).toHaveBeenCalledWith(game._id);

    vi.useRealTimers();
  });

  it('lets the auto-submit timer of a removed game run out quietly', async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const game = await insertGame();
    const first = await insertPlayer(game._id, { name: 'first' });
    const last = await insertPlayer(game._id, { name: 'last' });
    // A legal submission: every chosen card is actually in hand, so this half of the
    // test contributes no console.error of its own.
    await insertCards(first._id, game._id, {
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    await insertCards(last._id, game._id, { handCards: [], chosenCards: [-1, -1, -1, -1, -1] });

    await CardLogic.submitCardsAsync(first); // arms the 30s timer

    // The game disappears before the timer fires: the last player left it, and the
    // pending setTimeout has no idea.
    await Games.removeAsync(game._id);

    await vi.advanceTimersByTimeAsync(GameLogic.TIMER * 1000 + 2500 + 10);

    expect(errors).not.toHaveBeenCalled();
    expect(await Chat.find().countAsync()).toBe(0);
    vi.useRealTimers();
  });

  it('tells the players when the auto-submit fails on a game that still exists', async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const game = await insertGame();
    const first = await insertPlayer(game._id, { name: 'first' });
    const last = await insertPlayer(game._id, { name: 'last' });
    await insertCards(first._id, game._id, {
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    await insertCards(last._id, game._id, { handCards: [], chosenCards: [-1, -1, -1, -1, -1] });

    await CardLogic.submitCardsAsync(first); // arms the timer

    // Break the force-submit the timer will attempt. Spying only now means the call
    // above still ran for real and armed the timer.
    vi.spyOn(CardLogic, 'markSubmittedAsync').mockRejectedValue(new Error('boom'));

    await vi.advanceTimersByTimeAsync(GameLogic.TIMER * 1000 + 2500 + 10);

    expect(errors.mock.calls.map(([message]) => message)).toContain(
      `autoSubmitIfTimedOut failed for game ${game._id}`
    );
    // Without this line the turn just stops and nobody knows why. The wording points at
    // the manual submit, which still works and re-drives the turn.
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain(
      'The programming timer failed — please submit your cards to continue.'
    );
    vi.useRealTimers();
  });

  it('resets the timer and advances the game phase once every living player has submitted', async () => {
    const game = await insertGame({ timer: 1, timerStartedAt: new Date() });
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    await CardLogic.submitCardsAsync(player);

    expect(nextPhase).toHaveBeenCalledWith(game._id);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
  });

  it('calls onSubmitted after the submission is written and before the turn runs', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const seen = [];

    await CardLogic.submitCardsAsync(player, () =>
      seen.push({
        submitted: Players.findOne(player._id).submitted,
        turnStarted: nextPhase.mock.calls.length > 0,
      })
    );

    expect(seen).toEqual([{ submitted: true, turnStarted: false }]);
    expect(nextPhase).toHaveBeenCalledWith(game._id);
  });

  it('a dead (0-lives) player never counts toward playerCnt/readyPlayerCnt', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id);
    const dead = await insertPlayer(game._id, { lives: 0, submitted: false });
    await insertCards(player._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    await CardLogic.submitCardsAsync(player);

    // only `player` is alive, and they just submitted -> readyPlayerCnt === playerCnt
    expect(nextPhase).toHaveBeenCalledWith(game._id);
    void dead;
  });
});

// Hand a caller a stale game instance: the real read happens, then another driver's
// claim lands before the caller gets to write. This is the race every claim closes.
// `$set` is what that other driver's claim wrote besides the step.
function claimBehindTheNextRead($set) {
  const read = Games.findOneAsync.bind(Games);
  vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
    const game = await read(...args);
    await Games.updateAsync(game._id, { ...($set ? { $set } : {}), $inc: { step: 1 } });
    return game;
  });
}

describe('submitCardsAsync: the turn is claimed, not just written', () => {
  afterEach(() => vi.useRealTimers());

  // The A/B race: the client's timer-0 playCards and the server's own auto-submit both
  // land for the same straggler after the 2.5 s grace. Both count everyone ready.
  it('two concurrent submits for the same last player start the turn once', async () => {
    vi.useFakeTimers();
    const game = await insertGame({ timer: 0 });
    const first = await insertPlayer(game._id, { submitted: true });
    const last = await insertPlayer(game._id);
    await insertCards(first._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    await insertCards(last._id, game._id, {
      handCards: [6, 7, 8, 9, 10],
      chosenCards: [6, 7, 8, 9, 10],
    });
    // Let PROGRAM -> announce -> PLAY run for real and stop at the first play phase: the
    // PLAY write is the one that must land exactly once.
    vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    const updates = vi.spyOn(Games, 'updateAsync');

    const both = Promise.all([CardLogic.submitCardsAsync(last), CardLogic.submitCardsAsync(last)]);
    await vi.runAllTimersAsync();
    await both;

    const playWrites = updates.mock.calls.filter(
      ([, modifier]) => modifier.$set?.gamePhase === GameState.PHASE.PLAY
    );
    expect(playWrites).toHaveLength(1);
    expect(GameState.nextPlayPhaseAsync).toHaveBeenCalledTimes(1);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PLAY);
    expect(gameDoc.timer).toBe(-1);
  });

  it('a lost timer claim arms no timer', async () => {
    vi.useFakeTimers();
    const game = await insertGame();
    const first = await insertPlayer(game._id);
    await insertPlayer(game._id); // still programming, so `first` would arm the timer
    await insertCards(first._id, game._id, {
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    claimBehindTheNextRead();

    await CardLogic.submitCardsAsync(first);

    expect(vi.getTimerCount()).toBe(0);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1); // untouched fixture value
    expect(gameDoc.timerStartedAt).toBeNull();
    // The submission itself stands: the claim only guards the turn, not the player.
    expect((await Players.findOneAsync(first._id)).submitted).toBe(true);
  });

  it('a lost end-of-programming claim leaves the turn to whoever won it', async () => {
    const game = await insertGame({ timer: 1, timerStartedAt: new Date() });
    const player = await insertPlayer(game._id);
    await insertCards(player._id, game._id, {
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    // The winner is another submit's drive, which stops the clock as it takes the turn.
    claimBehindTheNextRead({ timer: -1, timerStartedAt: null });

    await CardLogic.submitCardsAsync(player);

    expect(nextPhase).not.toHaveBeenCalled();
    expect((await Games.findOneAsync(game._id)).step).toBe(game.step + 1);
  });

  // Two last submits a moment apart: the first still counts the second as owing and arms
  // the clock, and that claim lands between the second's read and its own claim. Nobody
  // drove the turn until the resume sweep found it a minute later.
  it('drives the turn when the claim it lost was a clock armed for nobody', async () => {
    vi.useFakeTimers();
    const game = await insertGame();
    const ann = await insertPlayer(game._id, { name: 'ann', userId: 'ann' });
    const bob = await insertPlayer(game._id, { name: 'bob', userId: 'bob' });
    await insertCards(ann._id, game._id, { userId: 'ann', handCards: [1, 2, 3, 4, 5] });
    await insertCards(bob._id, game._id, { userId: 'bob', handCards: [6, 7, 8, 9, 10] });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    await CardLogic.markSubmittedAsync(ann);
    const seenByAnn = await Games.findOneAsync(game._id); // bob still owes
    await CardLogic.markSubmittedAsync(bob);
    const read = Games.findOneAsync.bind(Games);
    vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
      const stale = await read(...args);
      await startProgramTimerAsync(seenByAnn);
      return stale;
    });

    await CardLogic.driveAfterSubmitAsync(game._id);

    expect(nextPhase).toHaveBeenCalledTimes(1);
    expect(nextPhase).toHaveBeenCalledWith(game._id);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
    // The clock ann armed runs out on a turn already under way and does nothing.
    await vi.advanceTimersByTimeAsync(GameLogic.TIMER * 1000 + 2500 + 10);
    expect(nextPhase).toHaveBeenCalledTimes(1);
  });
});

describe('markSubmittedAsync: a submit cut short or sent twice keeps every card', () => {
  const HAND = [10, 11, 12, 13, 14, 15, 16, 17, 18];

  // Every card the player held, in hand or register: each id exactly once.
  async function heldCards(playerId) {
    const { handCards, chosenCards } = await Cards.findOneAsync({ playerId });
    return [...handCards, ...chosenCards].filter((c) => c >= 0).sort((a, b) => a - b);
  }

  async function seat(cards) {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { chosenCardsCnt: 5 });
    await insertPlayer(game._id, { userId: 'other' }); // still programming
    await insertCards(player._id, game._id, cards);
    return player;
  }

  // A full program, then the timeout's case: nothing programmed, five random registers.
  const PROGRAMS = [
    ['a full program', { handCards: HAND, chosenCards: [10, 11, 12, 13, 14] }],
    ['an empty program', { handCards: HAND, chosenCards: [-1, -1, -1, -1, -1] }],
  ];

  it.each(PROGRAMS)('a retry after a crash at any write keeps %s whole', async (_label, cards) => {
    // How many writes a clean submit makes: every one of them is a place to crash.
    const clean = await seat(cards);
    const before = writeCount();
    await CardLogic.markSubmittedAsync(clean);
    const writes = writeCount() - before;
    expect(writes).toBeGreaterThan(0);

    for (const when of ['before', 'after']) {
      for (let n = 1; n <= writes; n++) {
        resetFakeCollections();
        const player = await seat(cards);
        crashAtWrite(writeCount() + n, when);
        await expect(CardLogic.markSubmittedAsync(player)).rejects.toThrow();
        crashAtWrite(null);
        const cut = await Cards.findOneAsync({ playerId: player._id });

        // The reconnect's playCards, or the timeout's force-submit, reads the player again.
        await CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));

        const { chosenCards } = await Cards.findOneAsync({ playerId: player._id });
        expect(await heldCards(player._id)).toEqual(HAND);
        expect(chosenCards.every((c) => c >= 0)).toBe(true);
        // The registers the cut-short submit wrote are the ones the retry plays.
        if (when === 'after') expect(chosenCards).toEqual(cut.chosenCards);
        expect((await Players.findOneAsync(player._id)).submitted).toBe(true);
      }
    }
  });

  // Two tabs, or the client's timer-0 submit beside the server's: the second reads the
  // cards after the first has taken the registers out of the hand.
  it.each(PROGRAMS)(
    'a second submit behind the first one’s card write keeps %s whole',
    async (_label, cards) => {
      const player = await seat(cards);
      const write = Cards.updateAsync.bind(Cards);
      let second;
      vi.spyOn(Cards, 'updateAsync').mockImplementationOnce(async (...args) => {
        const written = await write(...args);
        second = await CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));
        return written;
      });

      const first = await CardLogic.markSubmittedAsync(player);

      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(await heldCards(player._id)).toEqual(HAND);
      const { chosenCards } = await Cards.findOneAsync({ playerId: player._id });
      expect(chosenCards.every((c) => c >= 0)).toBe(true);
    }
  );

  // The same two submits, but the second reads the hand before the first one's card write,
  // fills the empty registers with other cards, and writes after the first one's claim.
  it('a second submit that read the hand first leaves the submitted program alone', async () => {
    const player = await seat({ handCards: HAND, chosenCards: [-1, -1, -1, -1, -1] });
    // The first fills from the front of the hand: 10 to 14. The second from the back.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const write = Cards.updateAsync.bind(Cards);
    let secondAtWrite;
    const secondRead = new Promise((resolve) => (secondAtWrite = resolve));
    let releaseSecond;
    const firstClaimed = new Promise((resolve) => (releaseSecond = resolve));
    let second;
    let calls = 0;
    vi.spyOn(Cards, 'updateAsync').mockImplementation(async (...args) => {
      calls++;
      if (calls === 1) {
        random.mockReturnValue(0.99);
        second = CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));
        await secondRead;
      } else if (calls === 2) {
        secondAtWrite();
        await firstClaimed;
      }
      return await write(...args);
    });

    expect(await CardLogic.markSubmittedAsync(player)).toBe(true);
    releaseSecond();
    expect(await second).toBe(false);

    expect(await Cards.findOneAsync({ playerId: player._id })).toMatchObject({
      chosenCards: [10, 11, 12, 13, 14],
      handCards: [15, 16, 17, 18],
    });
  });

  it('only one of two concurrent submits for the same player takes it', async () => {
    const player = await seat({ handCards: HAND, chosenCards: [10, 11, 12, 13, 14] });

    const results = await Promise.all([
      CardLogic.markSubmittedAsync(player),
      CardLogic.markSubmittedAsync(player),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await heldCards(player._id)).toEqual(HAND);
  });
});

describe('autoSubmitIfTimedOut: the timer-0 write is pinned to its timer instance', () => {
  afterEach(() => vi.useRealTimers());

  it('flips the timer to 0 when handed the same instant as a different Date object', async () => {
    vi.useFakeTimers();
    const startedAt = new Date(Date.now() - 40_000);
    const game = await insertGame({ timer: 1, timerStartedAt: startedAt });
    // Everyone is in, so nothing is force-submitted and the 0 stays observable.
    const player = await insertPlayer(game._id, { submitted: true });
    await insertCards(player._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });

    // The cron sweep passes the Date it read back from the document, never the object
    // that was stored — the two must still count as the same timer.
    const running = autoSubmitIfTimedOut(game._id, new Date(startedAt.getTime()));
    await vi.advanceTimersByTimeAsync(2500);
    await running;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(0);
    expect(gameDoc.timerStartedAt).toBeNull();
  });

  it('writes nothing when a new timer instance was armed after its own check', async () => {
    vi.useFakeTimers();
    const startedAt = new Date(Date.now() - 40_000);
    const game = await insertGame({ timer: 1, timerStartedAt: startedAt });
    const player = await insertPlayer(game._id, { submitted: true });
    await insertCards(player._id, game._id, { handCards: [], chosenCards: [1, 2, 3, 4, 5] });
    // Between the read that passes the JS guard and the write: a later turn re-arms.
    const rearmedAt = new Date();
    const read = Games.findOneAsync.bind(Games);
    vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
      const stale = await read(...args);
      await Games.updateAsync(game._id, { $set: { timerStartedAt: rearmedAt } });
      return stale;
    });

    const running = autoSubmitIfTimedOut(game._id, startedAt);
    await vi.advanceTimersByTimeAsync(2500);
    await running;

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toEqual(rearmedAt);
  });
});

describe('autoSubmitIfTimedOut: one caller owns an expiry', () => {
  afterEach(() => vi.useRealTimers());

  it('leaves a game that ended with its clock still running alone', async () => {
    vi.useFakeTimers();
    const startedAt = new Date(Date.now() - 40_000);
    const game = await insertGame({
      gamePhase: GameState.PHASE.ENDED,
      timer: 1,
      timerStartedAt: startedAt,
    });
    const survivor = await insertPlayer(game._id);

    const running = autoSubmitIfTimedOut(game._id, startedAt);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect((await Players.findOneAsync(survivor._id)).submitted).toBe(false);
  });

  // The cron sweep beside the live setTimeout: both pass the read, one write lands.
  it('stops when another caller expired the same timer first', async () => {
    vi.useFakeTimers();
    const startedAt = new Date(Date.now() - 40_000);
    const game = await insertGame({ timer: 1, timerStartedAt: startedAt });
    const slow = await insertPlayer(game._id);
    await insertCards(slow._id, game._id, { handCards: [1, 2, 3, 4, 5] });
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const read = Games.findOneAsync.bind(Games);
    vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
      const stale = await read(...args);
      await Games.updateAsync(game._id, { $set: { timer: 0, timerStartedAt: null } });
      return stale;
    });

    const running = autoSubmitIfTimedOut(game._id, startedAt);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    // The other caller's grace is its own to finish: no second force-submit from here.
    expect((await Players.findOneAsync(slow._id)).submitted).toBe(false);
    expect((await Games.findOneAsync(game._id)).timer).toBe(0);
  });

  it('force-submits nobody when the next round opened during its grace', async () => {
    vi.useFakeTimers();
    const startedAt = new Date(Date.now() - 40_000);
    const game = await insertGame({ timer: 1, timerStartedAt: startedAt });
    const slow = await insertPlayer(game._id);
    await insertCards(slow._id, game._id, { handCards: [1, 2, 3, 4, 5] });
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    const running = autoSubmitIfTimedOut(game._id, startedAt);
    await vi.advanceTimersByTimeAsync(1000);
    // The turn played and the next round's clock has already run out too.
    await Games.updateAsync(game._id, { $inc: { programRound: 1 } });
    await vi.advanceTimersByTimeAsync(2500);
    await running;

    expect((await Players.findOneAsync(slow._id)).submitted).toBe(false);
    expect((await Games.findOneAsync(game._id)).timer).toBe(0);
  });
});

describe('driveAfterSubmitAsync', () => {
  // A `timer: -1` claim on a turn in play takes the game from its driver, and the phase
  // machine's PLAY case then deals in the middle of that turn.
  it('refuses a game that has left the program phase', async () => {
    const game = await insertGame({ gamePhase: GameState.PHASE.PLAY });
    await insertPlayer(game._id, { submitted: true });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    await CardLogic.driveAfterSubmitAsync(game._id);

    expect(nextPhase).not.toHaveBeenCalled();
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });
});

describe('forceSubmitStragglersAsync', () => {
  afterEach(() => vi.useRealTimers());

  // Nothing programmed and exactly five cards in hand: one verify fills every register
  // and empties the hand, so a second verify of the same player would find no card left.
  async function insertStraggler(gameId, name, overrides = {}) {
    const player = await insertPlayer(gameId, { name, userId: name, ...overrides });
    await insertCards(player._id, gameId, { userId: name, handCards: [1, 2, 3, 4, 5] });
    return player;
  }

  const allRandom = Array(GameLogic.CARD_SLOTS).fill(CardLogic.RANDOM);

  // Run `change` after the force has fetched its stragglers and before it reads the first
  // one again: the window in which that player's own submit or power-up can land.
  function betweenFetchAndMark(change) {
    const read = Players.findOneAsync.bind(Players);
    vi.spyOn(Players, 'findOneAsync').mockImplementationOnce(async (...args) => {
      await change();
      return read(...args);
    });
  }

  it('marks every straggler, drives the turn once and starts no second clock', async () => {
    vi.useFakeTimers();
    const game = await insertGame({ timer: 0 });
    await insertPlayer(game._id, { name: 'done', userId: 'done', submitted: true });
    const stragglers = [
      await insertStraggler(game._id, 'ann'),
      await insertStraggler(game._id, 'bob'),
      await insertStraggler(game._id, 'cy'),
    ];
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const drive = vi.spyOn(CardLogic, 'driveAfterSubmitAsync');

    await forceSubmitStragglersAsync(game._id, game.programRound);

    for (const { _id } of stragglers) {
      const playerDoc = await Players.findOneAsync(_id);
      expect(playerDoc.submitted).toBe(true);
      expect(playerDoc.cards).toEqual(allRandom);
    }
    expect(drive).toHaveBeenCalledTimes(1);
    expect(nextPhase).toHaveBeenCalledTimes(1);
    expect(nextPhase).toHaveBeenCalledWith(game._id);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
    // One claim, the `timer: -1` one: no clock was armed for the last straggler on the way.
    expect(gameDoc.step).toBe(game.step + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // One player whose submit throws, a cards row a write broke, must not keep the others
  // from being submitted, or the turn from going on.
  it('still submits the others and drives the turn when one player fails', async () => {
    const game = await insertGame({ timer: 0 });
    const broken = await insertStraggler(game._id, 'ann');
    const fine = await insertStraggler(game._id, 'bob');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const drive = vi.spyOn(CardLogic, 'driveAfterSubmitAsync');
    const mark = CardLogic.markSubmittedAsync.bind(CardLogic);
    vi.spyOn(CardLogic, 'markSubmittedAsync').mockImplementation(async (player) => {
      if (player._id === broken._id) throw new Error('simulated failure');
      return mark(player);
    });

    // Thrown once the others are done, for the caller to report.
    await expect(forceSubmitStragglersAsync(game._id, game.programRound)).rejects.toThrow(
      'simulated failure'
    );

    expect((await Players.findOneAsync(broken._id)).submitted).toBe(false);
    expect((await Players.findOneAsync(fine._id)).submitted).toBe(true);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(drive).toHaveBeenCalledTimes(1);
    // The turn waits on the player whose submit failed.
    expect(nextPhase).not.toHaveBeenCalled();
  });

  it('leaves a turn already in play alone when everyone submitted in time', async () => {
    const game = await insertGame({ gamePhase: GameState.PHASE.PLAY });
    await insertPlayer(game._id, { name: 'ann', userId: 'ann', submitted: true });
    await insertPlayer(game._id, { name: 'bob', userId: 'bob', submitted: true });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const drive = vi.spyOn(CardLogic, 'driveAfterSubmitAsync');

    await forceSubmitStragglersAsync(game._id, game.programRound);

    expect(drive).not.toHaveBeenCalled();
    expect(nextPhase).not.toHaveBeenCalled();
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });

  // The last submit's own drive is on its way; a second one from here would only race it.
  it('does not drive when nobody was left to mark', async () => {
    const game = await insertGame({ timer: 0 });
    await insertPlayer(game._id, { name: 'ann', userId: 'ann', submitted: true });
    await insertPlayer(game._id, { name: 'out', userId: 'out', lives: 0 });
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const drive = vi.spyOn(CardLogic, 'driveAfterSubmitAsync');

    await forceSubmitStragglersAsync(game._id, game.programRound);

    expect(drive).not.toHaveBeenCalled();
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });

  it.each([
    ['is no longer programming', { gamePhase: GameState.PHASE.PLAY, timer: 0 }],
    ['has a clock running again', { timer: 1, timerStartedAt: new Date() }],
    ['has no clock at all', { timer: -1 }],
  ])('submits for nobody when the game %s', async (_state, overrides) => {
    const game = await insertGame(overrides);
    const slow = await insertStraggler(game._id, 'slow');
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const mark = vi.spyOn(CardLogic, 'markSubmittedAsync');

    await forceSubmitStragglersAsync(game._id, game.programRound);

    expect(mark).not.toHaveBeenCalled();
    expect((await Players.findOneAsync(slow._id)).submitted).toBe(false);
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });

  // The callers sleep 2.5 s or await another game's whole turn first. By then this game
  // can be a round further on, with its own clock expired and its own grace still open.
  it('submits for nobody in the round after the one it was called for', async () => {
    const game = await insertGame({ timer: 0, programRound: 4 });
    const slow = await insertStraggler(game._id, 'slow');
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const mark = vi.spyOn(CardLogic, 'markSubmittedAsync');

    await forceSubmitStragglersAsync(game._id, 3);

    expect(mark).not.toHaveBeenCalled();
    expect((await Players.findOneAsync(slow._id)).submitted).toBe(false);
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });

  it('does not verify a straggler again who submitted between the fetch and the mark', async () => {
    const game = await insertGame({ timer: 0 });
    const quick = await insertStraggler(game._id, 'quick');
    await insertStraggler(game._id, 'slow');
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const mark = vi.spyOn(CardLogic, 'markSubmittedAsync');
    // quick's own timer-0 submit: the write half only, as if its drive is still to come.
    betweenFetchAndMark(() => CardLogic.markSubmittedAsync(quick));

    await forceSubmitStragglersAsync(game._id, game.programRound);

    expect(mark.mock.calls.map(([player]) => player.name)).toEqual(['quick', 'slow']);
    // A second verify would have found the registers' cards gone from the hand, called
    // them illegal and, with the hand empty, left every register EMPTY.
    const cardsDoc = await Cards.findOneAsync({ playerId: quick._id });
    expect([...cardsDoc.chosenCards].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect((await Players.findOneAsync(quick._id)).cards).toEqual(allRandom);
    expect(nextPhase).toHaveBeenCalledTimes(1);
  });

  it('marks a straggler who powered up between the fetch and the mark from the fresh document', async () => {
    const game = await insertGame({ timer: 0 });
    // Still down from last turn and asked whether to stay down: no hand until it powers up.
    const waking = await insertPlayer(game._id, {
      name: 'waking',
      userId: 'waking',
      powerState: GameLogic.OFF,
      optionalInstantPowerDown: true,
      damage: 4,
    });
    await insertCards(waking._id, game._id, { userId: 'waking' });
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    // What togglePowerDown does for it: power on, then the hand the deal held back.
    betweenFetchAndMark(async () => {
      await Players.updateAsync(waking._id, { $set: { powerState: GameLogic.ON } });
      await Cards.updateAsync({ playerId: waking._id }, { $set: { handCards: [1, 2, 3, 4, 5] } });
    });

    await forceSubmitStragglersAsync(game._id, game.programRound);

    const playerDoc = await Players.findOneAsync(waking._id);
    expect(playerDoc.submitted).toBe(true);
    // The stale document says powered down, and a powered-down submit repairs in full and
    // programs nothing.
    expect(playerDoc.damage).toBe(4);
    expect(playerDoc.cards).toEqual(allRandom);
    const cardsDoc = await Cards.findOneAsync({ playerId: waking._id });
    expect([...cardsDoc.chosenCards].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('scheduleAutoSubmit', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['a whole 90-second clock', 90_000, 90_000],
    ['the 10 s a clock has left', 10_000, 10_000],
  ])('ends the clock it was handed after %s', async (_label, delayMs, expected) => {
    vi.useFakeTimers();
    const startedAt = new Date();
    const game = await insertGame({ timer: 1, timerStartedAt: startedAt });
    // Everyone is in, so nothing is force-submitted and the 0 stays observable.
    await insertPlayer(game._id, { submitted: true });

    scheduleAutoSubmit(game._id, startedAt, delayMs);

    await vi.advanceTimersByTimeAsync(expected - 1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: 0, timerStartedAt: null });
    // Only the grace is left to run out.
    await vi.advanceTimersByTimeAsync(2500);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Two rules for the clock, one per mode. An untimed game arms it for the last player owing;
// a timed game has the one clock its deal started, and nothing here may start another.
describe('the clock outside the deal, by mode', () => {
  afterEach(() => vi.useRealTimers());

  // Three robots with full programs. Unless told otherwise `ann` has submitted, and `bob`
  // and `cy` have not.
  async function seedRound(gameOverrides, submitted = ['ann']) {
    const game = await insertGame(gameOverrides);
    const robots = {};
    for (const name of ['ann', 'bob', 'cy']) {
      robots[name] = await insertPlayer(game._id, {
        name,
        userId: name,
        submitted: submitted.includes(name),
      });
      await insertCards(robots[name]._id, game._id, {
        userId: name,
        handCards: [1, 2, 3, 4, 5],
        chosenCards: [1, 2, 3, 4, 5],
      });
    }
    return { game, ...robots };
  }

  it('an untimed game arms the clock only once a single player still owes', async () => {
    vi.useFakeTimers();
    const { game, ann, bob } = await seedRound({ timedRounds: false }, []);

    // Two still owe after this one.
    await CardLogic.submitCardsAsync(ann);
    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(vi.getTimerCount()).toBe(0);

    await CardLogic.submitCardsAsync(bob);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);
    expect(vi.getTimerCount()).toBe(1);
  });

  // The length the owner chose is a timed game's alone: the last-player clock is 30 s.
  it('an untimed game runs the last-player clock for 30 s whatever its stored length', async () => {
    vi.useFakeTimers();
    const { game, bob } = await seedRound({ timedRounds: false, roundSeconds: 90 });

    await CardLogic.submitCardsAsync(bob);
    expect((await Games.findOneAsync(game._id)).timer).toBe(1);

    await vi.advanceTimersByTimeAsync(GameLogic.TIMER * 1000 - 1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(0);
  });

  it.each([
    ['its clock is running', { timer: 1, timerStartedAt: new Date('2026-12-03T12:00:00Z') }],
    // The grace after the expiry, where the untimed rule hands the last one a fresh 30 s.
    ['its clock has expired', { timer: 0, timerStartedAt: null }],
    ['it has no clock at all', { timer: -1, timerStartedAt: null }],
  ])('a submit in a timed game arms nothing while %s', async (_label, clock) => {
    vi.useFakeTimers();
    const { game, bob } = await seedRound({ timedRounds: true, ...clock });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    // Leaves `cy` as the only one owing.
    await CardLogic.submitCardsAsync(bob);

    expect((await Players.findOneAsync(bob._id)).submitted).toBe(true);
    // Not one claim: the same clock, the same `step`.
    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(vi.getTimerCount()).toBe(0);
    expect(nextPhase).not.toHaveBeenCalled();
  });

  it('the last submit in a timed game stops the clock and starts the turn', async () => {
    const { game, bob, cy } = await seedRound({
      timedRounds: true,
      timer: 1,
      timerStartedAt: new Date(),
    });
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();

    await CardLogic.submitCardsAsync(bob);
    await CardLogic.submitCardsAsync(cy);

    expect(nextPhase).toHaveBeenCalledTimes(1);
    expect(nextPhase).toHaveBeenCalledWith(game._id);
    expect(await Games.findOneAsync(game._id)).toMatchObject({
      timer: -1,
      timerStartedAt: null,
      step: game.step + 1,
    });
  });

  // `leaveGame` and the drive read the count, and take 0 to mean "play the turn".
  it('startTimerIfLastOwingAsync still answers with the count in a timed game', async () => {
    const { game, bob, cy } = await seedRound({ timedRounds: true, timer: 0 });

    expect(await startTimerIfLastOwingAsync(game)).toBe(2);
    await Players.updateAsync(bob._id, { $set: { submitted: true } });
    expect(await startTimerIfLastOwingAsync(game)).toBe(1);
    await Players.updateAsync(cy._id, { $set: { submitted: true } });
    expect(await startTimerIfLastOwingAsync(game)).toBe(0);

    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });
});
