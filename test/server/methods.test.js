// Drives the real both/methods/ handlers through Meteor.callAsync against the
// in-memory collections — no reimplementation, no mocks except where a handler would
// otherwise run the whole phase machine (GameState) or the card submission pipeline
// (CardLogic), both of which have their own tests under test/both/.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import {
  collectionRules,
  loginAs,
  logout,
  registeredMethods,
  resetFakeCollections,
  unblockedMethods,
} from '../setup.js';
import { methodsConfig, simulatedMethods } from '../stubs/jam-method.js';
import { insertCards, insertDeck, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { BoardBox } from '../../both/board_box.ts';
import { CardLogic, scheduleAutoSubmit, startTimerIfLastOwingAsync } from '../../both/cardlogic.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { CHAT_GRACE_MS } from '../../both/methods/chat.ts';
import { removePlayerAsync } from '../../both/methods/games.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Game, Games } from '../../collections/games.ts';
import { Highscores } from '../../collections/highscores.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';

const call = (name, ...args) => Meteor.callAsync(name, ...args);

const messages = async (gameId) =>
  (await Chat.find(gameId ? { gameId } : undefined).fetchAsync()).map((c) => c.message);

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('method registration', () => {
  it('registers every method the client calls', () => {
    // Every module under both/methods/ is loaded for its side effects by the entry
    // point; if one of those imports is ever dropped, that whole surface silently stops
    // working — card selection, or chat, or the lobby.
    expect(registeredMethods()).toEqual([
      'addMessage',
      'adminAccountIds',
      'adminCreateUser',
      'adminDeleteGame',
      'adminDeleteUser',
      'adminEndGame',
      'adminLogoutUser',
      'adminRenameGame',
      'adminSendResetEmail',
      'adminSendVerificationEmail',
      'adminSetPassword',
      'adminUpdateUser',
      'answerJoinRequest',
      'cancelGame',
      'cancelJoinRequest',
      'createGame',
      'deselectAllCards',
      'deselectCard',
      'dismissPlayer',
      'isAdmin',
      'isEmailAvailable',
      'joinGame',
      'leaveGame',
      'playCards',
      'requestJoin',
      'resendVerificationEmail',
      'selectBoard',
      'selectCard',
      'selectRespawnDirection',
      'selectRespawnPosition',
      'setGameRobotShape',
      'setJoinRequests',
      'setMaxPlayers',
      'setRobotShape',
      'setTimedRounds',
      'startGame',
      'togglePowerDown',
      'updateProfile',
    ]);
  });

  it('configures jam:method before any method module defines a method', () => {
    // Both are read by `createMethod` in a method module's body, so a module that loaded
    // ahead of both/methods/config.ts would silently keep the package defaults — see the
    // header there. The 401 is what the deleted `if (!user) throw ...` preambles threw.
    expect(methodsConfig()).toMatchObject({ serverOnly: true });
    expect(methodsConfig().loggedOutError).toMatchObject({
      error: 401,
      reason: 'You need to login',
    });
  });

  // The exceptions to that global default, and the tripwire for it. These three are the
  // only methods with `serverOnly: false`, so the only ones the browser registers a stub
  // for — which is what fills a register slot before the round trip. A fourth name here
  // means some other method started writing to minimongo and reconciling; a missing one
  // means card selection quietly stopped being instant. Neither shows up as an error.
  it('simulates the three card-selection methods and nothing else', () => {
    expect(simulatedMethods()).toEqual(['deselectAllCards', 'deselectCard', 'selectCard']);
  });

  // The other half of "the browser writes through a method": no collection may permit a
  // direct client write. `Games` was the exception until `cancelGame` replaced the lobby's
  // `Games.remove(id)` — that rule let the owner delete a game document and orphan its
  // players, cards, deck and chat, and it is gone now. Five declare an all-false block;
  // `Games` and `JoinRequests` declare none, and a collection with no block at all is
  // denied by default, so both shapes pass; what fails is a callback that says yes. Rules
  // are registered at import time and survive resetFakeCollections, so this reads what the
  // seven modules actually declared.
  it('lets no collection be written from the client', () => {
    for (const collection of [Cards, Chat, Decks, Games, Highscores, JoinRequests, Players]) {
      for (const rules of collectionRules(collection).allow) {
        // Two arguments covers all three callbacks: `update` also takes the field names and
        // the modifier, and none of these reads past the document.
        for (const permit of Object.values(rules)) {
          expect(permit('u1', { _id: 'd1', userId: 'u1' })).toBe(false);
        }
      }
    }
  });
});

describe('createGame', () => {
  it('refuses an anonymous caller', async () => {
    logout();
    await expect(call('createGame', { name: 'a game' })).rejects.toMatchObject({ error: 401 });
    expect(await Games.find().countAsync()).toBe(0);
  });

  it('refuses an empty name', async () => {
    await loginAs();
    await expect(call('createGame', { name: '' })).rejects.toMatchObject({ error: 400 });
    await expect(call('createGame', { name: '   ' })).rejects.toMatchObject({ error: 400 });
    // No `{}` case: a missing name is the schema's to refuse, and the stub validates nothing.
  });

  it('refuses a name over 40 characters, and keeps one of 40 trimmed', async () => {
    await loginAs();

    await expect(call('createGame', { name: 'x'.repeat(41) })).rejects.toMatchObject({
      error: 400,
      reason: 'Name must be at most 40 characters long.',
    });
    expect(await Games.find().countAsync()).toBe(0);

    const gameId = await call('createGame', { name: `  ${'x'.repeat(40)}  ` });
    expect((await Games.findOneAsync(gameId)).name).toBe('x'.repeat(40));
  });

  it('creates an idle game owned by the caller and seats them', async () => {
    const user = await loginAs({ emails: [{ address: 'ben@example.com', verified: true }] });

    const gameId = await call('createGame', { name: 'a game' });

    const game = await Games.findOneAsync(gameId);
    expect(game).toMatchObject({
      name: 'a game',
      userId: user._id,
      author: 'ben', // getUsername() falls back to the local part of the address
      started: false,
      gamePhase: GameState.PHASE.IDLE,
      playPhase: GameState.PLAY_PHASE.IDLE,
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION,
      programRound: 0,
      boardName: 'default',
      timedRounds: false,
      roundSeconds: 30,
      waitingForRespawn: [],
      cardsToPlay: [],
      announce: false,
      step: 0,
      lastStepAt: null,
      // Seeded null rather than left absent, so the schema can require them.
      timerStartedAt: null,
      respawnPlayerId: null,
      respawnUserId: null,
      respawnClockAt: null,
      selectOptions: null,
      announceCard: null,
    });
    // createGame delegates the seating to joinGame rather than duplicating it.
    expect(await Players.find({ gameId }).countAsync()).toBe(1);
    expect(await messages(gameId)).toEqual(['Game created', 'ben joined the game']);
  });

  it('opens on the default board even when the name matches another board', async () => {
    await loginAs();

    for (const name of ['risky_exchange', 'dev_test', 'not a board']) {
      const gameId = await call('createGame', { name });

      const game = await Games.findOneAsync(gameId);
      expect(game.boardName, name).toBe('default');
      expect(game.min_player).toBe(BoardBox.getBoard('default').min_player);
      expect(game.max_player).toBe(BoardBox.getBoard('default').max_player);
    }
  });
});

describe('joinGame', () => {
  it('refuses an anonymous caller', async () => {
    logout();
    await expect(call('joinGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 401 });
  });

  it('refuses an unknown game id', async () => {
    await loginAs();
    await expect(call('joinGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 404 });
  });

  it('refuses a seat in a full game and in one that already started', async () => {
    await loginAs();
    const full = await Games.insertAsync({ boardName: 'default', started: false, max_player: 2 });
    await Players.insertAsync({ gameId: full, userId: 'a', name: 'a', position: { x: -1, y: -1 } });
    await Players.insertAsync({ gameId: full, userId: 'b', name: 'b', position: { x: -1, y: -1 } });

    await expect(call('joinGame', { gameId: full })).rejects.toMatchObject({
      error: 403,
      reason: 'Game is full.',
    });

    const started = await Games.insertAsync({ boardName: 'default', started: true, max_player: 8 });
    await expect(call('joinGame', { gameId: started })).rejects.toMatchObject({
      error: 403,
      reason: 'Game already started.',
    });
  });

  it('creates a player with three lives, off-board, and a matching Cards doc', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', started: false });

    await call('joinGame', { gameId: gameId });

    const player = await Players.findOneAsync({ gameId, userId: user._id });
    expect(player).toMatchObject({
      lives: 3,
      damage: 0,
      visited_checkpoints: 0,
      needsRespawn: false,
      powerState: GameLogic.ON,
      optionalInstantPowerDown: false,
      position: { x: -1, y: -1 },
      chosenCardsCnt: 0,
      optionCards: {},
      // Seeded null rather than left absent, so the schema can require it.
      ablativeCoat: null,
    });
    expect(player.cards).toEqual(Array(GameLogic.CARD_SLOTS).fill(CardLogic.EMPTY));

    const cards = await Cards.findOneAsync({ gameId, playerId: player._id });
    expect(cards.handCards).toEqual([]);
    expect(cards.chosenCards).toEqual(Array(GameLogic.CARD_SLOTS).fill(CardLogic.EMPTY));
  });

  it('seats a player with two lives on the dev-test board', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'dev_test',
      started: false,
    });

    await call('joinGame', { gameId: gameId });

    const player = await Players.findOneAsync({ gameId, userId: user._id });
    expect(player.lives).toBe(2);
  });

  it('is idempotent — joining twice does not seat a second robot', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', started: false });

    await call('joinGame', { gameId: gameId });
    await call('joinGame', { gameId: gameId });

    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId, userId: user._id }).countAsync()).toBe(1);
    // ...but it still announces the join a second time.
    expect(await messages(gameId)).toHaveLength(2);
  });
});

describe('leaveGame', () => {
  it('refuses an anonymous caller and an unknown game', async () => {
    logout();
    await expect(call('leaveGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 401 });
    await loginAs();
    await expect(call('leaveGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 404 });
  });

  // The last leave removes the game, and only the program phase has no driver whose next
  // read would find it gone.
  it.each([GameState.PHASE.DEAL, GameState.PHASE.PLAY, GameState.PHASE.RESPAWN])(
    'refuses to let a seated player quit outside the program phase (%s)',
    async (gamePhase) => {
      const user = await loginAs();
      const gameId = await Games.insertAsync({ boardName: 'default', started: true, gamePhase });
      await Players.insertAsync({ gameId, userId: user._id, name: 'ben' });

      await expect(call('leaveGame', { gameId: gameId })).rejects.toMatchObject({ error: 403 });
      expect(await Players.find({ gameId }).countAsync()).toBe(1);
      expect(await Games.findOneAsync(gameId)).toBeDefined();
    }
  );

  // Out of lives is a game played and lost: the seat stays to the end, whatever the phase.
  describe('a seated player out of lives', () => {
    async function outOfLives(gameFields, lives = 0) {
      const user = await loginAs({ profile: { name: 'ben' } });
      const game = await insertGame({ userId: 'olga', author: 'olga', ...gameFields });
      await insertPlayer(game._id, { userId: 'olga', name: 'olga', robotId: '0' });
      const ben = await insertPlayer(game._id, {
        userId: user._id,
        name: 'ben',
        robotId: '1',
        lives,
        optionCards: { extra_memory: true },
      });
      await insertCards(ben._id, game._id, { userId: user._id, handCards: [1, 2, 3] });
      await insertDeck(game._id, { cards: [50, 51] });
      return game;
    }

    const rowsOf = async (gameId) => ({
      game: await Games.findOneAsync(gameId),
      players: await Players.find({ gameId }).fetchAsync(),
      cards: await Cards.find({ gameId }).fetchAsync(),
      deck: await Decks.findOneAsync({ gameId }),
      requests: await JoinRequests.find({ gameId }).fetchAsync(),
      messages: await messages(gameId),
    });

    it.each([
      ['in the program phase', { gamePhase: GameState.PHASE.PROGRAM }],
      ['in another running phase', { gamePhase: GameState.PHASE.PLAY }],
      ['in an ended game', { gamePhase: GameState.PHASE.ENDED, winner: 'olga' }],
    ])('is refused %s, and nothing is written', async (_label, gameFields) => {
      const game = await outOfLives(gameFields);
      const before = await rowsOf(game._id);

      await expect(call('leaveGame', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'A player out of lives cannot leave the game.',
      });

      expect(await rowsOf(game._id)).toEqual(before);
    });

    it('is not a player with one life left, who still leaves', async () => {
      const game = await outOfLives({ gamePhase: GameState.PHASE.PROGRAM }, 1);

      await call('leaveGame', { gameId: game._id });

      expect((await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.name)).toEqual([
        'olga',
      ]);
      expect((await Decks.findOneAsync({ gameId: game._id })).cards.sort((a, b) => a - b)).toEqual([
        1, 2, 3, 50, 51,
      ]);
      expect(await messages(game._id)).toContain('ben left the game');
    });
  });

  it('lets a spectator leave a running game (they hold no robot)', async () => {
    await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      started: true,
      gamePhase: GameState.PHASE.PLAY,
    });

    await expect(call('leaveGame', { gameId: gameId })).resolves.not.toThrow();
  });

  // The endings count the players who are left. An onlooker's call used to reach them, so
  // any signed-in user could end a solo game, in any phase, and hand its player a ranked win.
  it.each([GameState.PHASE.PROGRAM, GameState.PHASE.PLAY])(
    'changes nothing when an onlooker calls it on a solo game (%s)',
    async (gamePhase) => {
      await loginAs();
      const game = await insertGame({ gamePhase });
      await insertPlayer(game._id, { userId: 'solo', name: 'solo' });

      await call('leaveGame', { gameId: game._id });

      const gameDoc = await Games.findOneAsync(game._id);
      expect(gameDoc.gamePhase).toBe(gamePhase);
      expect(gameDoc.winner).toBeUndefined();
      expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
      expect(await messages(game._id)).toEqual([]);
      expect(await Highscores.find().countAsync()).toBe(0);
    }
  );

  // As a plain update the ending left `step` alone, and a driver holding an older copy of
  // the game could still claim, and write the game back to a live phase. The removal is
  // held back here so the ending it follows can be read.
  it('ends a game everyone left under the claim before it removes it', async () => {
    const user = await loginAs();
    const game = await insertGame();
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    const driver = await Games.findOneAsync(game._id);
    const remove = vi.spyOn(Game.prototype, 'removeWithChildrenAsync').mockResolvedValue();

    await call('leaveGame', { gameId: game._id });

    expect(remove).toHaveBeenCalledTimes(1);
    expect(await driver.advanceAsync({ $set: { gamePhase: GameState.PHASE.PLAY } })).toBe(false);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.step).toBe(game.step + 1);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.ENDED);
    expect(gameDoc.winner).toBe('Nobody');
    expect(gameDoc.winnerUserId).toBeUndefined();
  });

  it('leaves the winner of a finished game alone, whoever leaves it afterwards', async () => {
    const user = await loginAs();
    const game = await insertGame({
      gamePhase: GameState.PHASE.ENDED,
      winner: 'ben',
      winnerUserId: user._id,
      stopped: 1,
    });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertPlayer(game._id, { userId: 'other', name: 'other' });

    await call('leaveGame', { gameId: game._id });

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.winner).toBe('ben');
    expect(gameDoc.winnerUserId).toBe(user._id);
    expect(gameDoc.stopped).toBe(1);
  });

  it('returns held hand and chosen cards to the deck before removing the player', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      started: true,
      gamePhase: GameState.PHASE.PROGRAM,
    });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben' });
    // Still programming, so the leave drives nothing on.
    await Players.insertAsync({
      gameId,
      userId: 'other',
      name: 'other',
      lives: 3,
      submitted: false,
    });
    await Cards.insertAsync({
      gameId,
      userId: user._id,
      // Placing a card in a register leaves it in the hand, so 11 and 12 are in both lists;
      // 21 sits in a locked register, which holds a card the hand does not.
      handCards: [11, 12, 13],
      // EMPTY (-1) slots must not be returned as if they were cards.
      chosenCards: [11, CardLogic.EMPTY, 12, CardLogic.EMPTY, 21],
    });
    await Decks.insertAsync({ gameId, cards: [1], optionCards: [], discardedOptionCards: [] });

    await call('leaveGame', { gameId: gameId });

    const deck = await Decks.findOneAsync({ gameId });
    // Each card once: a programmed card counted from the hand and from its register would
    // be in the deck twice, and two robots could later be dealt the same one.
    expect([...deck.cards].sort((a, b) => a - b)).toEqual([1, 11, 12, 13, 21]);
    expect(await Cards.find({ gameId, userId: user._id }).countAsync()).toBe(0);
    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(0);
  });

  // Another player powers up while this one leaves: the deal has read the deck when the
  // leave puts its cards back, and neither write may undo the other.
  it('returns the cards of a leave beside a deal, and the deal still takes its own', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const leaver = await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    const other = await insertPlayer(game._id, { userId: 'other', name: 'other', damage: 0 });
    await insertCards(leaver._id, game._id, {
      userId: user._id,
      handCards: [20, 21, 22],
      chosenCards: [20, -1, -1, -1, -1],
    });
    await insertCards(other._id, game._id, { userId: 'other', handCards: [] });
    await insertDeck(game._id, { cards: Array.from({ length: 12 }, (_, i) => i) });

    const readDeck = Decks.findOneAsync.bind(Decks);
    vi.spyOn(Decks, 'findOneAsync').mockImplementationOnce(async (selector) => {
      const deck = await readDeck(selector);
      await call('leaveGame', { gameId: game._id });
      return deck;
    });

    await CardLogic.dealCardsAsync(game, other);

    const hand = (await Cards.findOneAsync({ playerId: other._id })).handCards;
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    expect(hand).toHaveLength(9);
    expect([...deck, ...hand].sort((a, b) => a - b)).toEqual([
      ...Array.from({ length: 12 }, (_, i) => i),
      20,
      21,
      22,
    ]);
  });

  it("sends a leaver's option cards to the discard pile, announced in chat", async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      started: true,
      gamePhase: GameState.PHASE.PROGRAM,
    });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      optionCards: { extra_memory: true },
    });
    await Players.insertAsync({
      gameId,
      userId: 'other',
      name: 'other',
      lives: 3,
      submitted: false,
    });
    await Decks.insertAsync({ gameId, cards: [], optionCards: [], discardedOptionCards: [] });

    await call('leaveGame', { gameId: gameId });

    const deck = await Decks.findOneAsync({ gameId });
    expect(deck.discardedOptionCards).toEqual(['extra_memory']);
    expect(await messages(gameId)).toContain('ben discarded option card Extra Memory');
    expect(await Players.find({ gameId, userId: user._id }).countAsync()).toBe(0);
  });

  // A leave that ended the game gave its last player a ranked win for one click.
  it('lets the one player left play on: no winner, no rankings rebuild', async () => {
    const user = await loginAs({ profile: { name: 'ben' } });
    const game = await insertGame({ userId: 'other', author: 'survivor' });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await Meteor.users.insertAsync({ _id: 'other', profile: { name: 'survivor' } });
    await insertPlayer(game._id, { userId: 'other', name: 'survivor' });

    await call('leaveGame', { gameId: game._id });

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(gameDoc.winner).toBeUndefined();
    expect(gameDoc.winnerUserId).toBeUndefined();
    expect(gameDoc.stopped).toBeUndefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    expect(await messages(game._id)).toEqual(['ben left the game']);
    expect(await Highscores.find().countAsync()).toBe(0);
  });

  it('removes a started game with its rows when the last player leaves', async () => {
    const user = await loginAs();
    const game = await insertGame();
    const player = await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertCards(player._id, game._id, { userId: user._id, handCards: [1, 2] });
    await Decks.insertAsync({
      gameId: game._id,
      cards: [],
      optionCards: [],
      discardedOptionCards: [],
    });
    await Chat.insertAsync({ gameId: game._id, message: 'Game started', submitted: Date.now() });

    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    for (const rows of [Players, Cards, Decks, Chat]) {
      expect(await rows.find({ gameId: game._id }).countAsync()).toBe(0);
    }
    // A game nobody won moves neither list.
    expect(await Highscores.find().countAsync()).toBe(0);
  });

  // The card panel counts down and auto-submits on `timer` alone, whatever the phase.
  it('keeps the clock of the one player left, then removes the game at the second leave', async () => {
    const armedAt = new Date(Date.now() - 10_000);
    const game = await insertGame({ timer: 1, timerStartedAt: armedAt });
    await insertPlayer(game._id, { userId: 'ben', name: 'ben', submitted: true });
    await insertPlayer(game._id, { userId: 'other', name: 'survivor' });

    await loginAs('ben');
    await call('leaveGame', { gameId: game._id });

    // The same clock the survivor was already racing, as for any leave.
    expect(await Games.findOneAsync(game._id)).toMatchObject({
      gamePhase: GameState.PHASE.PROGRAM,
      timer: 1,
      timerStartedAt: armedAt,
    });

    await loginAs('other');
    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // The game goes while its clock is still pending, which is now an ordinary event.
  it('lets the clock of a game everyone left run out quietly', async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const user = await loginAs();
      const armedAt = new Date();
      const game = await insertGame({ timedRounds: true, timer: 1, timerStartedAt: armedAt });
      await insertPlayer(game._id, { userId: user._id, name: 'ben' });
      scheduleAutoSubmit(game._id, armedAt, game.roundSeconds * 1000);

      await call('leaveGame', { gameId: game._id });
      await vi.advanceTimersByTimeAsync(game.roundSeconds * 1000 + 2500 + 10);

      expect(await Games.findOneAsync(game._id)).toBeUndefined();
      expect(errors).not.toHaveBeenCalled();
      expect(await Chat.find().countAsync()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // Leaving is the third way the set of players who still owe an answer can shrink, next
  // to the deal and a submit. Nothing else is coming for the players left behind: the
  // submit that would have started the clock or driven the turn on walked out with them.
  it('starts the programming clock when the leaver was the last but one still to answer', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertPlayer(game._id, { userId: 'done', name: 'done', submitted: true });
    await insertPlayer(game._id, { userId: 'waiting', name: 'waiting' });

    await call('leaveGame', { gameId: game._id });

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(1);
    expect(gameDoc.timerStartedAt).toBeInstanceOf(Date);
  });

  it('drives the turn on when the leaver was the last one still to answer', async () => {
    const user = await loginAs();
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertPlayer(game._id, { userId: 'a', name: 'a', submitted: true });
    await insertPlayer(game._id, { userId: 'b', name: 'b', submitted: true });

    await call('leaveGame', { gameId: game._id });

    expect(nextPhase).toHaveBeenCalledWith(game._id);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1);
  });

  it('leaves the clock alone while two players still owe an answer', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertPlayer(game._id, { userId: 'x', name: 'x' });
    await insertPlayer(game._id, { userId: 'y', name: 'y' });

    await call('leaveGame', { gameId: game._id });

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timer).toBe(-1);
    expect(gameDoc.timerStartedAt).toBeNull();
  });

  it('does not restart a running clock when an already-submitted player leaves', async () => {
    const user = await loginAs();
    const armedAt = new Date(Date.now() - 20_000);
    const game = await insertGame({
      gamePhase: GameState.PHASE.PROGRAM,
      timer: 1,
      timerStartedAt: armedAt,
    });
    await insertPlayer(game._id, { userId: user._id, name: 'ben', submitted: true });
    await insertPlayer(game._id, { userId: 'done', name: 'done', submitted: true });
    await insertPlayer(game._id, { userId: 'waiting', name: 'waiting' });

    await call('leaveGame', { gameId: game._id });

    // Still one player owed, so the rule matches — but the clock they are already racing
    // must keep running, not hand them another 30 s because somebody else quit.
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.timerStartedAt).toEqual(armedAt);
  });

  // A timed game has one clock per round, started by its deal. A leave that leaves one
  // player owing is where an untimed game arms its clock — also inside the grace of an
  // expired one, which would hand that player a fresh 30 s.
  it.each([
    ['running', { timer: 1, timerStartedAt: new Date('2026-12-03T12:00:00Z') }],
    ['expired', { timer: 0, timerStartedAt: null }],
  ])('starts no clock in a timed game whose own clock is %s', async (_label, clock) => {
    vi.useFakeTimers();
    try {
      const user = await loginAs();
      const game = await insertGame({ timedRounds: true, userId: 'done', ...clock });
      await insertPlayer(game._id, { userId: user._id, name: 'ben' });
      await insertPlayer(game._id, { userId: 'done', name: 'done', submitted: true });
      await insertPlayer(game._id, { userId: 'waiting', name: 'waiting' });

      await call('leaveGame', { gameId: game._id });

      // Not one claim: the same clock, the same `step`.
      expect(await Games.findOneAsync(game._id)).toEqual(game);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drives a timed game on when the leaver was the last one still to answer', async () => {
    const user = await loginAs();
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await insertGame({ timedRounds: true, timer: 1, timerStartedAt: new Date() });
    await insertPlayer(game._id, { userId: user._id, name: 'ben' });
    await insertPlayer(game._id, { userId: 'a', name: 'a', submitted: true });
    await insertPlayer(game._id, { userId: 'b', name: 'b', submitted: true });

    await call('leaveGame', { gameId: game._id });

    expect(nextPhase).toHaveBeenCalledWith(game._id);
    expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: -1, timerStartedAt: null });
  });

  // A removal starts from a read that can be a beat old: a clock that ran out can have
  // driven the turn into PLAY since. Everyone living has submitted there, and a claim would
  // take the turn from its driver and deal in the middle of it.
  it('leaves a turn alone that moved past programming while the removal ran', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const stale = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, userId: 'a' });
    const leaver = await insertPlayer(stale._id, { userId: 'gone', name: 'gone' });
    await insertPlayer(stale._id, { userId: 'a', name: 'a', submitted: true });
    await insertPlayer(stale._id, { userId: 'b', name: 'b', submitted: true });
    await Games.updateAsync(stale._id, {
      $set: { gamePhase: GameState.PHASE.PLAY },
      $inc: { step: 1 },
    });
    const moved = await Games.findOneAsync(stale._id);

    await removePlayerAsync(stale, leaver, 'gone left the game');

    expect(nextPhase).not.toHaveBeenCalled();
    expect(await Games.findOneAsync(stale._id)).toEqual(moved);
  });

  // A leave beside the job's removal of the other last player, landing after this one
  // counted a player still there: the other takes the game, and this one must neither throw
  // nor leave its chat line behind.
  it('lets a removal beside it take the game, with nothing left behind', async () => {
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const seats = [];
    for (const userId of ['a', 'b']) {
      const player = await insertPlayer(game._id, { userId, name: userId });
      await insertCards(player._id, game._id, { userId, handCards: [1, 2] });
      seats.push(player);
    }
    await insertDeck(game._id);
    const read = Games.findOneAsync.bind(Games);
    // The first read of the game after the count, where the hand-on and the drive-on start.
    vi.spyOn(Games, 'findOneAsync').mockImplementationOnce(async (...args) => {
      await removePlayerAsync(game, seats[1], 'b left the game');
      return read(...args);
    });

    await removePlayerAsync(game, seats[0], 'a left the game');

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    for (const rows of [Players, Cards, Decks, Chat]) {
      expect(await rows.find({ gameId: game._id }).countAsync()).toBe(0);
    }
  });

  it('leaves an unstarted game without touching the deck or ending it', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', started: false });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben' });

    await call('leaveGame', { gameId: gameId });

    const game = await Games.findOneAsync(gameId);
    expect(game.gamePhase).toBeUndefined();
    expect(game.winner).toBeUndefined();
    expect(await Players.find({ gameId }).countAsync()).toBe(0);
  });
});

describe('cancelGame', () => {
  it('refuses an anonymous caller and an unknown game', async () => {
    logout();
    await expect(call('cancelGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 401 });
    await loginAs();
    await expect(call('cancelGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 404 });
  });

  it('removes the game and every row that belongs to it', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: user._id,
      started: false,
    });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben' });
    await Cards.insertAsync({ gameId, userId: user._id, handCards: [], chosenCards: [] });
    await Decks.insertAsync({ gameId, cards: [], optionCards: [], discardedOptionCards: [] });
    await Chat.insertAsync({ gameId, message: 'ben joined the game', submitted: Date.now() });

    await call('cancelGame', { gameId });

    expect(await Games.findOneAsync(gameId)).toBeUndefined();
    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Decks.find({ gameId }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId }).countAsync()).toBe(0);
  });

  it('refuses a caller who does not own the game, and removes nothing', async () => {
    await loginAs('me');
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: 'them',
      started: false,
    });
    await Players.insertAsync({ gameId, userId: 'them', name: 'them' });

    await expect(call('cancelGame', { gameId })).rejects.toMatchObject({ error: 403 });
    expect(await Games.findOneAsync(gameId)).toBeDefined();
    expect(await Players.find({ gameId }).countAsync()).toBe(1);
  });

  // Narrower than the allow rule it replaces, and unreachable from the UI: both pages that
  // render the Cancel button send a started game to its board before they render.
  it('refuses a started game — leaving is the way out of one', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: user._id,
      started: true,
    });

    await expect(call('cancelGame', { gameId })).rejects.toMatchObject({ error: 409 });
    expect(await Games.findOneAsync(gameId)).toBeDefined();
  });
});

describe('selectBoard', () => {
  it('refuses a board name that is not in the catalog', async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });

    await expect(
      call('selectBoard', { boardName: 'no such board', gameId: gameId })
    ).rejects.toMatchObject({
      error: 404,
    });
    expect((await Games.findOneAsync(gameId)).boardName).toBe('default');
  });

  it('refuses a hidden board', async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });

    await expect(
      call('selectBoard', { boardName: 'moving_targets', gameId: gameId })
    ).rejects.toMatchObject({ error: 404 });
    expect((await Games.findOneAsync(gameId)).boardName).toBe('default');
  });

  it('accepts a dev board in development and refuses it in production', async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });

    await call('selectBoard', { boardName: 'dev_test', gameId: gameId });
    expect((await Games.findOneAsync(gameId)).boardName).toBe('dev_test');

    Meteor.isDevelopment = false;
    try {
      await expect(
        call('selectBoard', { boardName: 'test', gameId: gameId })
      ).rejects.toMatchObject({ error: 404 });
    } finally {
      Meteor.isDevelopment = true;
    }
    expect((await Games.findOneAsync(gameId)).boardName).toBe('dev_test');
  });

  it('refuses an unknown game id', async () => {
    await loginAs();
    await expect(
      call('selectBoard', { boardName: 'checkmate', gameId: 'nope' })
    ).rejects.toMatchObject({ error: 404 });
  });

  it('switches the board and copies its player limits onto the game', async () => {
    const owner = await loginAs({ profile: { name: 'Ben' } });
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });

    await call('selectBoard', { boardName: 'checkmate', gameId: gameId });

    const board = BoardBox.getBoard('checkmate');
    const game = await Games.findOneAsync(gameId);
    expect(game).toMatchObject({
      boardName: 'checkmate',
      min_player: board.min_player,
      max_player: board.max_player,
    });
    expect(await messages(gameId)).toEqual(['Ben selected board checkmate']);
  });

  // `test` seats 4 and every board on the page seats 8.
  it("keeps the owner's lower number on a board that seats more", async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: owner._id,
      seatCap: 4,
      max_player: 4,
    });

    await call('selectBoard', { boardName: 'checkmate', gameId });

    expect(await Games.findOneAsync(gameId)).toMatchObject({ seatCap: 4, max_player: 4 });
  });

  it("gives the owner's number back after a board that seats fewer", async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: owner._id,
      seatCap: 6,
      max_player: 6,
    });

    await call('selectBoard', { boardName: 'test', gameId });
    expect(await Games.findOneAsync(gameId)).toMatchObject({ seatCap: 6, max_player: 4 });

    await call('selectBoard', { boardName: 'checkmate', gameId });
    expect(await Games.findOneAsync(gameId)).toMatchObject({ seatCap: 6, max_player: 6 });
  });

  it('refuses a caller who does not own the game, and a game already started', async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });
    const started = await Games.insertAsync({
      boardName: 'default',
      userId: owner._id,
      started: true,
    });

    await loginAs();
    await expect(
      call('selectBoard', { boardName: 'checkmate', gameId: gameId })
    ).rejects.toMatchObject({ error: 403, reason: 'Only the owner can change the board.' });

    await loginAs(owner._id);
    await expect(
      call('selectBoard', { boardName: 'checkmate', gameId: started })
    ).rejects.toMatchObject({ error: 409, reason: 'Game already started.' });

    expect((await Games.findOneAsync(gameId)).boardName).toBe('default');
  });

  it('refuses a board that seats fewer players than are already sitting down', async () => {
    const owner = await loginAs();
    // `bloodbath_chess` seats 8; nine players are already in.
    const gameId = await Games.insertAsync({ boardName: 'default', userId: owner._id });
    for (let i = 0; i < 9; i++) {
      await Players.insertAsync({
        gameId,
        userId: `u${i}`,
        name: `u${i}`,
        position: { x: 0, y: 0 },
      });
    }

    await expect(
      call('selectBoard', { boardName: 'bloodbath_chess', gameId: gameId })
    ).rejects.toMatchObject({ error: 403, reason: '9 players are seated; that board seats 8.' });
    expect((await Games.findOneAsync(gameId)).boardName).toBe('default');
  });

  // Regression guard. selectBoard used to skip the login check every other method makes,
  // so an anonymous call got as far as writing the new board before getUsername(undefined)
  // threw a bare TypeError — a write, then the wrong error, from an unauthenticated caller.
  it('refuses an anonymous caller without touching the game', async () => {
    logout();
    const gameId = await Games.insertAsync({ boardName: 'default' });

    await expect(
      call('selectBoard', { boardName: 'checkmate', gameId: gameId })
    ).rejects.toMatchObject({ error: 401 });
    expect((await Games.findOneAsync(gameId)).boardName).toBe('default');
  });
});

describe('setTimedRounds', () => {
  it('refuses an anonymous caller', async () => {
    logout();
    const gameId = await Games.insertAsync({ boardName: 'default', timedRounds: false });

    await expect(
      call('setTimedRounds', { gameId, timedRounds: true, roundSeconds: 30 })
    ).rejects.toMatchObject({ error: 401 });
    expect((await Games.findOneAsync(gameId)).timedRounds).toBe(false);
  });

  it('refuses an unknown game id', async () => {
    await loginAs();
    await expect(
      call('setTimedRounds', { gameId: 'nope', timedRounds: true, roundSeconds: 30 })
    ).rejects.toMatchObject({ error: 404 });
  });

  it('refuses a caller who does not own the game, and a game already started', async () => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({ userId: owner._id, timedRounds: false });
    const started = await Games.insertAsync({
      userId: owner._id,
      started: true,
      timedRounds: false,
    });

    await loginAs();
    await expect(
      call('setTimedRounds', { gameId, timedRounds: true, roundSeconds: 30 })
    ).rejects.toMatchObject({
      error: 403,
      reason: 'Only the owner can change the game options.',
    });

    await loginAs(owner._id);
    await expect(
      call('setTimedRounds', { gameId: started, timedRounds: true, roundSeconds: 30 })
    ).rejects.toMatchObject({ error: 409, reason: 'Game already started.' });

    expect((await Games.findOneAsync(gameId)).timedRounds).toBe(false);
    expect((await Games.findOneAsync(started)).timedRounds).toBe(false);
    expect(await messages()).toEqual([]);
  });

  it.each([45, 0, -30, 120])('refuses a round of %i seconds', async (roundSeconds) => {
    const owner = await loginAs();
    const gameId = await Games.insertAsync({
      userId: owner._id,
      timedRounds: false,
      roundSeconds: 30,
    });

    await expect(
      call('setTimedRounds', { gameId, timedRounds: true, roundSeconds })
    ).rejects.toMatchObject({ error: 400, reason: 'Rounds must be 15, 30, 60 or 90 seconds.' });
    expect(await Games.findOneAsync(gameId)).toMatchObject({
      timedRounds: false,
      roundSeconds: 30,
    });
    expect(await messages(gameId)).toEqual([]);
  });

  // The start's one line lists the options; a change in the lobby says nothing.
  it('turns the option on, changes its length, and turns it off, with no chat line', async () => {
    const owner = await loginAs({ profile: { name: 'Ben' } });
    const gameId = await Games.insertAsync({
      userId: owner._id,
      timedRounds: false,
      roundSeconds: 30,
    });
    const options = async () => {
      const { timedRounds, roundSeconds } = await Games.findOneAsync(gameId);
      return { timedRounds, roundSeconds };
    };

    await call('setTimedRounds', { gameId, timedRounds: true, roundSeconds: 30 });
    expect(await options()).toEqual({ timedRounds: true, roundSeconds: 30 });

    await call('setTimedRounds', { gameId, timedRounds: true, roundSeconds: 90 });
    expect(await options()).toEqual({ timedRounds: true, roundSeconds: 90 });

    // Off keeps the length, so turning it on again comes back to it.
    await call('setTimedRounds', { gameId, timedRounds: false, roundSeconds: 90 });
    expect(await options()).toEqual({ timedRounds: false, roundSeconds: 90 });

    expect(await messages(gameId)).toEqual([]);
  });

  // Nobody sees the length of a game that is not timed.
  it('stores a new length while the option is off without a chat line', async () => {
    const owner = await loginAs({ profile: { name: 'Ben' } });
    const gameId = await Games.insertAsync({
      userId: owner._id,
      timedRounds: false,
      roundSeconds: 30,
    });

    await call('setTimedRounds', { gameId, timedRounds: false, roundSeconds: 60 });

    expect((await Games.findOneAsync(gameId)).roundSeconds).toBe(60);
    expect(await messages(gameId)).toEqual([]);
  });

  // A double click or a second tab sends the values the game already has.
  it('writes nothing and says nothing when neither value changes', async () => {
    const owner = await loginAs({ profile: { name: 'Ben' } });
    const gameId = await Games.insertAsync({
      userId: owner._id,
      timedRounds: true,
      roundSeconds: 60,
    });
    const update = vi.spyOn(Games, 'updateAsync');

    await call('setTimedRounds', { gameId, timedRounds: true, roundSeconds: 60 });

    expect(update).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });
});

describe('setMaxPlayers', () => {
  // A lobby on `default` (1 to 8), the caller its owner, with `seated` players in it.
  async function lobby(overrides = {}, seated = 0) {
    await loginAs({ _id: 'ben', profile: { name: 'Ben' } });
    const gameId = await Games.insertAsync({
      boardName: 'default',
      userId: 'ben',
      started: false,
      max_player: 8,
      ...overrides,
    });
    for (let i = 0; i < seated; i++) {
      await Players.insertAsync({
        gameId,
        userId: `u${i}`,
        name: `u${i}`,
        position: { x: 0, y: 0 },
      });
    }
    return gameId;
  }
  const seats = async (gameId) => {
    const { seatCap, max_player } = await Games.findOneAsync(gameId);
    return { seatCap, max_player };
  };

  it('refuses an anonymous caller and an unknown game', async () => {
    const gameId = await lobby();

    logout();
    await expect(call('setMaxPlayers', { gameId, maxPlayers: 4 })).rejects.toMatchObject({
      error: 401,
    });
    await loginAs();
    await expect(call('setMaxPlayers', { gameId: 'nope', maxPlayers: 4 })).rejects.toMatchObject({
      error: 404,
    });
  });

  it('refuses a caller who does not own the game, and a game already started', async () => {
    const gameId = await lobby();
    const started = await lobby({ started: true });

    await loginAs();
    await expect(call('setMaxPlayers', { gameId, maxPlayers: 4 })).rejects.toMatchObject({
      error: 403,
      reason: 'Only the owner can change the game options.',
    });

    await loginAs('ben');
    await expect(call('setMaxPlayers', { gameId: started, maxPlayers: 4 })).rejects.toMatchObject({
      error: 409,
      reason: 'Game already started.',
    });
    expect(await seats(gameId)).toEqual({ seatCap: undefined, max_player: 8 });
    expect(await seats(started)).toEqual({ seatCap: undefined, max_player: 8 });
    expect(await messages()).toEqual([]);
  });

  it('refuses a board the catalog lost', async () => {
    const gameId = await lobby({ boardName: 'gone_board' });

    await expect(call('setMaxPlayers', { gameId, maxPlayers: 4 })).rejects.toMatchObject({
      error: 409,
      reason: 'Board not available',
    });
    expect(await messages(gameId)).toEqual([]);
  });

  it.each([0, 9, 2.5, -1])('refuses %s seats on a board of 1 to 8', async (maxPlayers) => {
    const gameId = await lobby();

    await expect(call('setMaxPlayers', { gameId, maxPlayers })).rejects.toMatchObject({
      error: 400,
      reason: 'Max players must be 1 to 8.',
    });
    expect(await seats(gameId)).toEqual({ seatCap: undefined, max_player: 8 });
    expect(await messages(gameId)).toEqual([]);
  });

  it('refuses fewer seats than there are players seated', async () => {
    const gameId = await lobby({}, 3);

    await expect(call('setMaxPlayers', { gameId, maxPlayers: 2 })).rejects.toMatchObject({
      error: 403,
      reason: '3 players are seated.',
    });
    expect(await seats(gameId)).toEqual({ seatCap: undefined, max_player: 8 });
    expect(await messages(gameId)).toEqual([]);
  });

  it('writes the number into both fields, as low as the seated count, with no chat line', async () => {
    const gameId = await lobby({}, 3);

    await call('setMaxPlayers', { gameId, maxPlayers: 3 });
    expect(await seats(gameId)).toEqual({ seatCap: 3, max_player: 3 });

    await call('setMaxPlayers', { gameId, maxPlayers: 5 });
    expect(await seats(gameId)).toEqual({ seatCap: 5, max_player: 5 });

    expect(await messages(gameId)).toEqual([]);
  });

  // Bounded by `max_player` instead, a number once lowered could never go up again.
  it("raises the number again up to the board's own maximum", async () => {
    const gameId = await lobby({ seatCap: 4, max_player: 4 });

    await call('setMaxPlayers', { gameId, maxPlayers: 8 });

    expect(await seats(gameId)).toEqual({ seatCap: 8, max_player: 8 });
  });

  it("bounds the number by the game's board", async () => {
    const gameId = await lobby({ boardName: 'test', max_player: 4 });

    await expect(call('setMaxPlayers', { gameId, maxPlayers: 5 })).rejects.toMatchObject({
      error: 400,
      reason: 'Max players must be 1 to 4.',
    });
  });

  it('writes nothing and says nothing when the number is the one the owner set', async () => {
    const gameId = await lobby({ seatCap: 4, max_player: 4 });
    const update = vi.spyOn(Games, 'updateAsync');

    await call('setMaxPlayers', { gameId, maxPlayers: 4 });

    expect(update).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  // `max_player` already reads the number in both cases, but the owner never set it.
  it.each([
    ['the board’s own number', {}, 8],
    ['a smaller board’s number', { seatCap: 6, max_player: 4, boardName: 'test' }, 4],
  ])('judges "unchanged" on seatCap, not max_player: %s', async (_, overrides, maxPlayers) => {
    const gameId = await lobby(overrides);

    await call('setMaxPlayers', { gameId, maxPlayers });

    expect(await seats(gameId)).toEqual({ seatCap: maxPlayers, max_player: maxPlayers });
  });
});

describe('setJoinRequests', () => {
  async function lobby(overrides = {}) {
    const owner = await loginAs({ _id: 'olga', profile: { name: 'olga' } });
    return Games.insertAsync({
      boardName: 'default',
      userId: owner._id,
      started: false,
      ...overrides,
    });
  }
  const closed = async (gameId) => (await Games.findOneAsync(gameId)).joinRequestsClosed;

  it('refuses an anonymous caller and an unknown game', async () => {
    const gameId = await lobby();

    logout();
    await expect(call('setJoinRequests', { gameId, closed: true })).rejects.toMatchObject({
      error: 401,
    });
    await loginAs();
    await expect(call('setJoinRequests', { gameId: 'nope', closed: true })).rejects.toMatchObject({
      error: 404,
    });
  });

  // After the start the owner's strip has the one switch, and it only closes.
  it('refuses a caller who does not own the game, and a game already started', async () => {
    const gameId = await lobby();
    const started = await lobby({ started: true });

    await loginAs();
    await expect(call('setJoinRequests', { gameId, closed: true })).rejects.toMatchObject({
      error: 403,
      reason: 'Only the owner can change the game options.',
    });

    await loginAs('olga');
    await expect(call('setJoinRequests', { gameId: started, closed: true })).rejects.toMatchObject({
      error: 409,
      reason: 'Game already started.',
    });
    expect(await closed(gameId)).toBeUndefined();
    expect(await closed(started)).toBeUndefined();
    expect(await messages()).toEqual([]);
  });

  it('turns requests off and on again, with no chat line', async () => {
    const gameId = await lobby();

    await call('setJoinRequests', { gameId, closed: true });
    expect(await closed(gameId)).toBe(true);

    await call('setJoinRequests', { gameId, closed: false });
    expect(await closed(gameId)).toBe(false);

    expect(await messages(gameId)).toEqual([]);
  });

  // Absent is open, so allowing a game that never had the field changes nothing.
  it.each([
    [{}, false],
    [{ joinRequestsClosed: false }, false],
    [{ joinRequestsClosed: true }, true],
  ])('writes nothing and says nothing when it is already so (%o)', async (overrides, value) => {
    const gameId = await lobby(overrides);
    const update = vi.spyOn(Games, 'updateAsync');

    await call('setJoinRequests', { gameId, closed: value });

    expect(update).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  it('keeps a game closed in the lobby closed to requests once it has started', async () => {
    const gameId = await lobby({ gamePhase: GameState.PHASE.IDLE });
    await call('setJoinRequests', { gameId, closed: true });
    // What the claim that starts the game writes; it leaves the field alone.
    await Games.updateAsync(gameId, {
      $set: { started: true, gamePhase: GameState.PHASE.PROGRAM, max_player: 8, deckSize: 84 },
    });
    await insertPlayer(gameId, { userId: 'olga', name: 'olga', robotId: '0' });

    await loginAs({ _id: 'gus', profile: { name: 'gus' } });
    await expect(call('requestJoin', { gameId })).rejects.toMatchObject({
      error: 409,
      reason: 'Join requests are disabled.',
    });
    expect(await JoinRequests.find({ gameId }).countAsync()).toBe(0);
  });
});

describe('setGameRobotShape', () => {
  async function lobby(overrides = {}) {
    const owner = await loginAs({ _id: 'olga', profile: { name: 'olga' } });
    return Games.insertAsync({
      boardName: 'default',
      userId: owner._id,
      started: false,
      ...overrides,
    });
  }
  const stored = async (gameId) => {
    const game = await Games.findOneAsync(gameId);
    return 'robotShape' in game ? game.robotShape : 'absent';
  };

  it('refuses an anonymous caller and an unknown game', async () => {
    const gameId = await lobby();

    logout();
    await expect(call('setGameRobotShape', { gameId, shape: 'dart' })).rejects.toMatchObject({
      error: 401,
    });
    await loginAs();
    await expect(
      call('setGameRobotShape', { gameId: 'nope', shape: 'dart' })
    ).rejects.toMatchObject({ error: 404, reason: 'Game id not found!' });
    expect(await stored(gameId)).toBe('absent');
  });

  it('refuses a caller who does not own the game, and a game already started', async () => {
    const gameId = await lobby();
    const started = await lobby({ started: true });

    await loginAs();
    await expect(call('setGameRobotShape', { gameId, shape: 'dart' })).rejects.toMatchObject({
      error: 403,
      reason: 'Only the owner can change the game options.',
    });

    await loginAs('olga');
    await expect(
      call('setGameRobotShape', { gameId: started, shape: 'dart' })
    ).rejects.toMatchObject({ error: 409, reason: 'Game already started.' });
    expect(await stored(gameId)).toBe('absent');
    expect(await stored(started)).toBe('absent');
    expect(await messages()).toEqual([]);
  });

  // The client picks a picture folder from the list, so nothing else may be stored.
  it.each(['tank', 'Dart', ' dart', 'robots/dart', 'players choose'])(
    'refuses a shape not on the list (%j), writing nothing',
    async (shape) => {
      const gameId = await lobby({ robotShape: 'rover' });

      await expect(call('setGameRobotShape', { gameId, shape })).rejects.toMatchObject({
        error: 400,
        reason: 'Unknown robot shape.',
      });
      expect(await stored(gameId)).toBe('rover');
      expect(await messages()).toEqual([]);
    }
  );

  it('refuses a shape that is not a string', async () => {
    const gameId = await lobby();

    await expect(call('setGameRobotShape', { gameId, shape: null })).rejects.toMatchObject({
      error: 400,
    });
    expect(await stored(gameId)).toBe('absent');
  });

  it('checks the owner and the start before the shape', async () => {
    const gameId = await lobby();
    const started = await lobby({ started: true });

    await expect(
      call('setGameRobotShape', { gameId: started, shape: 'tank' })
    ).rejects.toMatchObject({ error: 409 });
    await loginAs();
    await expect(call('setGameRobotShape', { gameId, shape: 'tank' })).rejects.toMatchObject({
      error: 403,
    });
  });

  it('sets a shape, changes it, and lets the players choose again, with no chat line', async () => {
    const gameId = await lobby();

    await call('setGameRobotShape', { gameId, shape: 'dart' });
    expect(await stored(gameId)).toBe('dart');

    await call('setGameRobotShape', { gameId, shape: 'rover' });
    expect(await stored(gameId)).toBe('rover');

    // '' is "players choose", which is the field absent.
    await call('setGameRobotShape', { gameId, shape: '' });
    expect(await stored(gameId)).toBe('absent');

    expect(await messages(gameId)).toEqual([]);
  });

  it.each(['plow', 'dart', 'drop', 'rover'])('stores %s', async (shape) => {
    const gameId = await lobby();

    await call('setGameRobotShape', { gameId, shape });

    expect(await stored(gameId)).toBe(shape);
  });

  // Absent is "players choose", so choosing it for a game without the field changes nothing.
  it.each([
    [{}, ''],
    [{ robotShape: 'drop' }, 'drop'],
  ])('writes nothing and says nothing when it is already so (%o)', async (overrides, shape) => {
    const gameId = await lobby(overrides);
    const update = vi.spyOn(Games, 'updateAsync');

    await call('setGameRobotShape', { gameId, shape });

    expect(update).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });
});

describe('startGame', () => {
  it('refuses to start with more players than the board seats', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'default',
      max_player: 1,
    });
    await Players.insertAsync({ gameId, userId: 'a', name: 'a', position: { x: -1, y: -1 } });
    await Players.insertAsync({ gameId, userId: 'b', name: 'b', position: { x: -1, y: -1 } });

    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({
      error: 403,
      reason: 'Too many players.',
    });
  });

  // Any signed-in caller could start a game, a running one too: every robot went back to a
  // start point and the phase machine was driven a second time.
  it('refuses a caller who does not own the game, and a game already started', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const owner = await loginAs();
    const lobby = await insertGame({
      userId: owner._id,
      gamePhase: GameState.PHASE.IDLE,
      started: false,
    });
    await insertPlayer(lobby._id, { userId: owner._id, name: 'owner' });
    const running = await insertGame({ userId: owner._id });
    const robot = await insertPlayer(running._id, {
      userId: owner._id,
      name: 'owner',
      position: { x: 4, y: 4 },
    });

    await expect(call('startGame', { gameId: running._id })).rejects.toMatchObject({
      error: 409,
      reason: 'Game already started.',
    });
    expect((await Players.findOneAsync(robot._id)).position).toEqual({ x: 4, y: 4 });

    await loginAs('stranger');
    await expect(call('startGame', { gameId: lobby._id })).rejects.toMatchObject({
      error: 403,
      reason: 'Only the owner can start the game.',
    });
    expect(nextPhase).not.toHaveBeenCalled();
    expect(await messages(lobby._id)).toEqual([]);
  });

  it('refuses a board the catalog no longer has', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'gone_board',
      min_player: 1,
      max_player: 8,
    });
    await Players.insertAsync({ gameId, userId: 'a', name: 'a', position: { x: -1, y: -1 } });

    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({
      error: 409,
      reason: 'Board not available',
    });
  });

  it('refuses to start with fewer players than the board needs', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'default',
      min_player: 2,
      max_player: 8,
    });
    await Players.insertAsync({ gameId, userId: 'a', name: 'a', position: { x: -1, y: -1 } });

    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({
      error: 403,
      reason: 'Not enough players.',
    });
  });

  it('refuses more players than any deck covers, whatever the board declares', async () => {
    const user = await loginAs();
    // A board seating 20 would still deal off the end of the 126-card deck.
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'default',
      min_player: 1,
      max_player: 20,
    });
    for (let i = 0; i <= CardLogic.MAX_PLAYERS; i++) {
      await Players.insertAsync({
        gameId,
        userId: `u${i}`,
        name: `u${i}`,
        position: { x: -1, y: -1 },
      });
    }

    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({
      error: 403,
      reason: 'Too many players for a deck.',
    });
  });

  // A board change racing setMaxPlayers can leave `max_player` above the start points; the
  // loop over them would throw past the last one. `test` has four.
  it('refuses more players than the board has start points', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'test',
      min_player: 1,
      max_player: 8,
    });
    for (let i = 0; i < 5; i++) {
      await Players.insertAsync({
        gameId,
        userId: `u${i}`,
        name: `u${i}`,
        position: { x: -1, y: -1 },
      });
    }

    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({
      error: 403,
      reason: 'Too many players for the board.',
    });
    expect(nextPhase).not.toHaveBeenCalled();
    expect((await Players.find({ gameId }).fetchAsync()).map((p) => p.robotId)).toEqual(
      Array(5).fill(undefined)
    );
  });

  it('refuses an anonymous caller and an unknown game', async () => {
    const gameId = await Games.insertAsync({ boardName: 'default', max_player: 8 });

    logout();
    await expect(call('startGame', { gameId: gameId })).rejects.toMatchObject({ error: 401 });

    await loginAs();
    await expect(call('startGame', { gameId: 'nope' })).rejects.toMatchObject({ error: 404 });
  });

  it('places every robot on a start point and advances the phase', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      userId: user._id,
      boardName: 'default',
      max_player: 8,
      gamePhase: GameState.PHASE.IDLE,
    });
    await Players.insertAsync({ gameId, userId: 'a', name: 'a', position: { x: -1, y: -1 } });
    await Players.insertAsync({ gameId, userId: 'b', name: 'b', position: { x: -1, y: -1 } });

    await call('startGame', { gameId: gameId });

    const board = BoardBox.getBoard('default');
    const players = await Players.find({ gameId }).fetchAsync();
    players.forEach((player, i) => {
      const start = board.startpoints[i];
      expect(player.position).toEqual({ x: start.x, y: start.y });
      expect(player.direction).toBe(start.direction);
      expect(player.start).toEqual(start);
      // `for...in` over the array is deliberate (see the note in methods.js): robotId is
      // persisted as the *string* index, and existing documents rely on that.
      expect(player.robotId).toBe(String(i));
    });
    // A game with no option field at all: every option reads as its default.
    expect(await messages(gameId)).toEqual([
      'Game started — Timed rounds: Off, Max players: 8, Robots: Player profile, Join requests: Allowed',
    ]);
    expect(nextPhase).toHaveBeenCalledWith(gameId);
  });

  // The lobby is gone once the game starts, and no option change says anything in the chat,
  // so the start's one line is where the options are on record: the lobby's labels and answers.
  describe('lists the options in its chat line', () => {
    async function startedWith(options) {
      vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const user = await loginAs();
      const game = await insertGame({
        userId: user._id,
        gamePhase: GameState.PHASE.IDLE,
        started: false,
        ...options,
      });
      await insertPlayer(game._id, { userId: 'a', name: 'a' });

      await call('startGame', { gameId: game._id });

      return messages(game._id);
    }
    const line = (...options) => [`Game started — ${options.join(', ')}`];
    const DEFAULTS = {
      rounds: 'Timed rounds: Off',
      seats: 'Max players: 8',
      robots: 'Robots: Player profile',
      requests: 'Join requests: Allowed',
    };
    const lineWith = (changed) => line(...Object.values({ ...DEFAULTS, ...changed }));

    it('says every option once, in the order of the lobby, when none was changed', async () => {
      expect(await startedWith({})).toEqual(lineWith({}));
    });

    it.each([15, 30, 60, 90])('says the length of %i-second rounds', async (n) => {
      expect(await startedWith({ timedRounds: true, roundSeconds: n })).toEqual(
        lineWith({ rounds: `Timed rounds: ${n} seconds` })
      );
    });

    // Off keeps the stored length, which nobody sees.
    it('says Off for an untimed game, whatever length it keeps', async () => {
      expect(await startedWith({ timedRounds: false, roundSeconds: 90 })).toEqual(lineWith({}));
    });

    it('says the number of seats every reader uses, max_player', async () => {
      expect(await startedWith({ seatCap: 3, max_player: 3 })).toEqual(
        lineWith({ seats: 'Max players: 3' })
      );
    });

    it.each([
      ['plow', 'Plow'],
      ['dart', 'Dart'],
      ['drop', 'Drop'],
      ['rover', 'Rover'],
    ])("names the owner's shape %s by its display name", async (robotShape, name) => {
      expect(await startedWith({ robotShape })).toEqual(lineWith({ robots: `Robots: ${name}` }));
    });

    // The lobby reads such a value as unset, and so does every robot.
    it('says Player profile for a shape that is no longer one', async () => {
      expect(await startedWith({ robotShape: 'tank' })).toEqual(lineWith({}));
    });

    it('says Disabled when the owner closed join requests', async () => {
      expect(await startedWith({ joinRequestsClosed: true })).toEqual(
        lineWith({ requests: 'Join requests: Disabled' })
      );
      expect(await startedWith({ joinRequestsClosed: false })).toEqual(lineWith({}));
    });

    it('says all four as the owner set them', async () => {
      expect(
        await startedWith({
          timedRounds: true,
          roundSeconds: 60,
          seatCap: 4,
          max_player: 4,
          robotShape: 'rover',
          joinRequestsClosed: true,
        })
      ).toEqual([
        'Game started — Timed rounds: 60 seconds, Max players: 4, Robots: Rover, Join requests: Disabled',
      ]);
    });
  });

  // A double-clicked start. Both calls place the robots (the same positions, twice) and
  // both drive the phase machine; only one of them can claim IDLE -> DEAL, so the hands
  // are dealt once.
  it('two concurrent starts deal one hand each', async () => {
    vi.useFakeTimers();
    try {
      const user = await loginAs();
      const game = await insertGame({
        userId: user._id,
        gamePhase: GameState.PHASE.IDLE,
        started: false,
        max_player: 8,
      });
      const a = await insertPlayer(game._id, { userId: 'a', name: 'a' });
      const b = await insertPlayer(game._id, { userId: 'b', name: 'b' });
      await insertCards(a._id, game._id, { userId: 'a' });
      await insertCards(b._id, game._id, { userId: 'b' });
      const updates = vi.spyOn(Games, 'updateAsync');

      const both = Promise.all([
        call('startGame', { gameId: game._id }),
        call('startGame', { gameId: game._id }),
      ]);
      await vi.runAllTimersAsync();
      await both;

      // IDLE -> DEAL is the very first claim, so both drivers attempt it; the selector
      // lets exactly one of them modify the document.
      const dealAttempts = updates.mock.calls
        .map((args, i) => [args, updates.mock.results[i].value])
        .filter(([[, modifier]]) => modifier.$set?.gamePhase === GameState.PHASE.DEAL);
      expect(dealAttempts).toHaveLength(2);
      const modified = await Promise.all(dealAttempts.map(([, result]) => result));
      expect(modified.filter((n) => n === 1)).toHaveLength(1);
      const gameDoc = await Games.findOneAsync(game._id);
      expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
      expect(gameDoc.programRound).toBe(2); // fixture seeds 1; one deal
      for (const player of [a, b]) {
        expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toHaveLength(9);
      }
      // The 8-player deck is 84 cards; two hands of nine came off it, once.
      expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 18);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A seat in a started game: a guest asks, the owner answers, the robot enters at the deal.
describe('join requests', () => {
  const { PENDING, APPROVED, DENIED, DISMISSED, LEFT } = JOIN_REQUEST_STATUS;
  const ALREADY_ASKED = 'You already asked to join this game.';
  const NOT_WAITING = 'That request is not waiting for an answer.';

  const as = (name) => loginAs({ _id: name, profile: { name } });

  // A started game on `default` that olga owns and sits in on robot 0, with an 84-card deck.
  // The caller is olga.
  async function ownedGame(overrides = {}) {
    await as('olga');
    const game = await insertGame({ userId: 'olga', author: 'olga', deckSize: 84, ...overrides });
    await insertPlayer(game._id, { userId: 'olga', name: 'olga', robotId: '0' });
    return game;
  }

  async function seat(gameId, name, robotId) {
    await as(name);
    return insertPlayer(gameId, { userId: name, name, robotId });
  }

  // Written as the methods write it, for a request the test does not walk through them.
  const insertRequest = (gameId, userId, status = PENDING) =>
    JoinRequests.insertAsync({
      _id: joinRequestId(gameId, userId),
      gameId,
      userId,
      name: userId,
      status,
      askedAt: 1,
      answeredAt: status === PENDING ? null : 2,
    });

  const requestOf = (gameId, userId) => JoinRequests.findOneAsync(joinRequestId(gameId, userId));

  const answer = (gameId, userId, approve, stopRequests = false) =>
    call('answerJoinRequest', { gameId, userId, approve, stopRequests });

  describe('requestJoin', () => {
    it('refuses an anonymous caller and an unknown game', async () => {
      logout();
      await expect(call('requestJoin', { gameId: 'nope' })).rejects.toMatchObject({ error: 401 });
      await as('gus');
      await expect(call('requestJoin', { gameId: 'nope' })).rejects.toMatchObject({ error: 404 });
    });

    it('refuses a game that has not started, and one that is over', async () => {
      const lobby = await ownedGame({ started: false, gamePhase: GameState.PHASE.IDLE });
      const over = await ownedGame({ gamePhase: GameState.PHASE.ENDED, winner: 'olga' });
      await as('gus');

      await expect(call('requestJoin', { gameId: lobby._id })).rejects.toMatchObject({
        error: 409,
        reason: 'Game has not started.',
      });
      await expect(call('requestJoin', { gameId: over._id })).rejects.toMatchObject({
        error: 409,
        reason: 'Game is over.',
      });
      expect(await JoinRequests.find().countAsync()).toBe(0);
    });

    // `game.board()` throws on a name the catalog no longer has.
    it('refuses a board the catalog lost, before anything builds it', async () => {
      const game = await ownedGame({ boardName: 'gone_board' });
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: 'Board not available',
      });
    });

    it('refuses a caller who has a seat', async () => {
      const game = await ownedGame();

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'You already have a seat in this game.',
      });
      expect(await JoinRequests.find().countAsync()).toBe(0);
    });

    it.each([PENDING, APPROVED, DENIED, DISMISSED, LEFT])(
      'refuses a caller who has a request already (%s)',
      async (status) => {
        const game = await ownedGame();
        await insertRequest(game._id, 'gus', status);
        await as('gus');

        await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
          error: 409,
          reason: ALREADY_ASKED,
        });
        expect((await requestOf(game._id, 'gus')).status).toBe(status);
        expect(await messages(game._id)).toEqual([]);
      }
    );

    // A second tab asking in the same instant reads no row, as the first has not written
    // yet; the fixed `_id` is what refuses it.
    it('refuses a second request that slipped past the read, through the fixed _id', async () => {
      const game = await ownedGame();
      await as('gus');
      await call('requestJoin', { gameId: game._id });
      vi.spyOn(JoinRequests, 'findOneAsync').mockResolvedValueOnce(undefined);

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: ALREADY_ASKED,
      });
      expect(await JoinRequests.find({ gameId: game._id }).countAsync()).toBe(1);
      expect(await messages(game._id)).toEqual(['gus asked to join']);
    });

    it('lets any other failure of the insert through as it is', async () => {
      const game = await ownedGame();
      await as('gus');
      const failure = new Error('connection lost');
      vi.spyOn(JoinRequests, 'insertAsync').mockRejectedValueOnce(failure);

      await expect(call('requestJoin', { gameId: game._id })).rejects.toBe(failure);
      expect(await messages(game._id)).toEqual([]);
    });

    it('refuses a game closed to requests', async () => {
      const game = await ownedGame({ joinRequestsClosed: true });
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: 'Join requests are disabled.',
      });
    });

    it('refuses a full game', async () => {
      const game = await ownedGame({ max_player: 2 });
      await seat(game._id, 'bob', '1');
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'Game is full.',
      });
    });

    it('counts an approved request as a seat', async () => {
      const game = await ownedGame({ max_player: 3 });
      await seat(game._id, 'bob', '1');
      await insertRequest(game._id, 'cat', APPROVED);
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'Game is full.',
      });
    });

    // No selectable board seats more than eight, so the deck's term binds only on this one.
    it('seats no more than nine on an 84-card deck', async () => {
      const game = await ownedGame({ boardName: 'crowd_chess', max_player: 12 });
      expect(BoardBox.getBoard('crowd_chess').startpoints).toHaveLength(12);
      for (let i = 1; i < 9; i++) await seat(game._id, `p${i}`, String(i));
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'Game is full.',
      });

      await Games.updateAsync(game._id, { $set: { deckSize: 126 } });
      await call('requestJoin', { gameId: game._id });
      expect((await requestOf(game._id, 'gus')).status).toBe(PENDING);
    });

    it('lets no more guests wait than there are free seats', async () => {
      const game = await ownedGame({ max_player: 3 });
      for (const guest of ['ann', 'ben']) {
        await as(guest);
        await call('requestJoin', { gameId: game._id });
      }

      await as('cat');
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'Every free seat has a request.',
      });

      // A denial frees its place for another guest.
      await as('olga');
      await answer(game._id, 'ann', false);
      await as('cat');
      await call('requestJoin', { gameId: game._id });

      // So does a withdrawal.
      await as('dan');
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
      });
      await as('ben');
      await call('cancelJoinRequest', { gameId: game._id });
      await as('dan');
      await call('requestJoin', { gameId: game._id });

      const pending = await JoinRequests.find({ gameId: game._id, status: PENDING }).fetchAsync();
      expect(pending.map((r) => r.userId)).toEqual(['cat', 'dan']);
    });

    // Nobody could answer.
    it('refuses while the owner is offline', async () => {
      const game = await ownedGame();
      await Meteor.users.updateAsync('olga', { $set: { 'status.online': false } });
      await as('gus');

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: 'The game owner is offline.',
      });
      expect(await JoinRequests.find().countAsync()).toBe(0);
    });

    it.each([GameState.PHASE.PROGRAM, GameState.PHASE.PLAY, GameState.PHASE.RESPAWN])(
      'writes a pending request and says so in the chat (%s)',
      async (gamePhase) => {
        const game = await ownedGame({ gamePhase });
        await as('gus');

        await call('requestJoin', { gameId: game._id });

        const row = await requestOf(game._id, 'gus');
        expect(row).toEqual({
          _id: `${game._id}:gus`,
          gameId: game._id,
          userId: 'gus',
          name: 'gus',
          status: PENDING,
          askedAt: expect.any(Number),
          answeredAt: null,
        });
        expect(await messages(game._id)).toEqual(['gus asked to join']);
        // A request changes nothing in the turn.
        expect(await Games.findOneAsync(game._id)).toEqual(game);
      }
    );
  });

  describe('cancelJoinRequest', () => {
    it('refuses an anonymous caller and an unknown game', async () => {
      logout();
      await expect(call('cancelJoinRequest', { gameId: 'nope' })).rejects.toMatchObject({
        error: 401,
      });
      await as('gus');
      await expect(call('cancelJoinRequest', { gameId: 'nope' })).rejects.toMatchObject({
        error: 404,
      });
    });

    it.each([PENDING, APPROVED])('withdraws a %s request, with a chat line', async (status) => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus', status);
      await as('gus');

      await call('cancelJoinRequest', { gameId: game._id });

      expect(await requestOf(game._id, 'gus')).toBeUndefined();
      expect(await messages(game._id)).toEqual(['gus withdrew the request to join']);
    });

    // Removing it would let the guest ask again.
    it.each([DENIED, DISMISSED, LEFT])('never removes a %s row', async (status) => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus', status);
      await as('gus');

      await expect(call('cancelJoinRequest', { gameId: game._id })).rejects.toMatchObject({
        error: 404,
      });
      expect((await requestOf(game._id, 'gus')).status).toBe(status);
      expect(await messages(game._id)).toEqual([]);
    });

    // No rate limit, so a chat line per call would be a way to flood the room.
    it('answers 404 with no chat line when there is nothing to withdraw', async () => {
      const game = await ownedGame();
      await as('gus');

      await expect(call('cancelJoinRequest', { gameId: game._id })).rejects.toMatchObject({
        error: 404,
        reason: 'No request to withdraw.',
      });
      expect(await messages(game._id)).toEqual([]);
    });

    it('refuses a caller who has a seat already', async () => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus', APPROVED);
      await seat(game._id, 'gus', '1');

      await expect(call('cancelJoinRequest', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
      });
      expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
      expect(await messages(game._id)).toEqual([]);
    });
  });

  describe('answerJoinRequest', () => {
    it('refuses an anonymous caller and an unknown game', async () => {
      logout();
      await expect(answer('nope', 'gus', true)).rejects.toMatchObject({ error: 401 });
      await as('olga');
      await expect(answer('nope', 'gus', true)).rejects.toMatchObject({ error: 404 });
    });

    it('refuses anybody but the owner', async () => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus');
      await seat(game._id, 'bob', '1');

      await expect(answer(game._id, 'gus', true)).rejects.toMatchObject({
        error: 403,
        reason: 'Only the owner can answer a join request.',
      });
      expect((await requestOf(game._id, 'gus')).status).toBe(PENDING);
    });

    it('refuses a game that has not started, one that is over, and a board the catalog lost', async () => {
      const cases = [
        [{ started: false, gamePhase: GameState.PHASE.IDLE }, 'Game has not started.'],
        [{ gamePhase: GameState.PHASE.ENDED, winner: 'Nobody' }, 'Game is over.'],
        [{ boardName: 'gone_board' }, 'Board not available'],
      ];
      for (const [overrides, reason] of cases) {
        const game = await ownedGame(overrides);
        await insertRequest(game._id, 'gus');

        await expect(answer(game._id, 'gus', true)).rejects.toMatchObject({ error: 409, reason });
        expect((await requestOf(game._id, 'gus')).status).toBe(PENDING);
      }
    });

    it.each([APPROVED, DENIED, DISMISSED, LEFT, 'no'])(
      'refuses a request that is not waiting (%s)',
      async (status) => {
        const game = await ownedGame();
        if (status !== 'no') await insertRequest(game._id, 'gus', status);

        await expect(answer(game._id, 'gus', false)).rejects.toMatchObject({
          error: 409,
          reason: NOT_WAITING,
        });
        expect(await messages(game._id)).toEqual([]);
      }
    );

    // olga's robot has no archive in this fixture, so the seat waits for the deal.
    it('approves: the status, the time and a chat line', async () => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus');

      await answer(game._id, 'gus', true);

      expect(await requestOf(game._id, 'gus')).toMatchObject({
        status: APPROVED,
        answeredAt: expect.any(Number),
      });
      expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      // Nobody is seated before the deal.
      expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    });

    it('denies without a word, and the denied guest cannot ask again', async () => {
      const game = await ownedGame();
      await as('gus');
      await call('requestJoin', { gameId: game._id });
      await as('olga');

      await answer(game._id, 'gus', false);

      expect(await requestOf(game._id, 'gus')).toMatchObject({
        status: DENIED,
        answeredAt: expect.any(Number),
      });
      await as('gus');
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: ALREADY_ASKED,
      });
      expect(await messages(game._id)).toEqual(['gus asked to join']);
    });

    // Unreachable through the request limit but for two answers in the same instant.
    it('refuses an approval past the seat limit', async () => {
      const game = await ownedGame({ max_player: 3 });
      await insertRequest(game._id, 'cat', APPROVED);
      await insertRequest(game._id, 'gus');
      await insertRequest(game._id, 'dan');

      await answer(game._id, 'gus', true);
      await expect(answer(game._id, 'dan', true)).rejects.toMatchObject({
        error: 403,
        reason: 'Game is full.',
      });
      expect((await requestOf(game._id, 'dan')).status).toBe(PENDING);
      // A denial needs no seat.
      await answer(game._id, 'dan', false);
      expect((await requestOf(game._id, 'dan')).status).toBe(DENIED);
    });

    // The second answer read the row before the first one wrote it.
    it('writes once for a double click', async () => {
      const game = await ownedGame();
      await insertRequest(game._id, 'gus');
      const stale = await requestOf(game._id, 'gus');
      await answer(game._id, 'gus', true);
      const first = await requestOf(game._id, 'gus');
      vi.spyOn(JoinRequests, 'findOneAsync').mockResolvedValueOnce(stale);

      await answer(game._id, 'gus', false, true);

      expect(await requestOf(game._id, 'gus')).toEqual(first);
      expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      expect((await Games.findOneAsync(game._id)).joinRequestsClosed).toBeUndefined();
    });

    describe('the switch that stops requests', () => {
      it('waits while another request is still waiting', async () => {
        const game = await ownedGame();
        await insertRequest(game._id, 'gus');
        await insertRequest(game._id, 'dan');

        await answer(game._id, 'gus', true, true);

        expect((await Games.findOneAsync(game._id)).joinRequestsClosed).toBeUndefined();
        expect(await messages(game._id)).not.toContain('olga disabled join requests');

        await answer(game._id, 'dan', false, true);
        expect((await Games.findOneAsync(game._id)).joinRequestsClosed).toBe(true);
      });

      it.each([true, false])(
        'closes the game with the last answer (approve: %s), and nobody can ask after',
        async (approve) => {
          const game = await ownedGame();
          await insertRequest(game._id, 'gus');

          await answer(game._id, 'gus', approve, true);

          const gameDoc = await Games.findOneAsync(game._id);
          expect(gameDoc.joinRequestsClosed).toBe(true);
          // Not a claim: the turn never reads the field.
          expect(gameDoc.step).toBe(game.step);
          expect(await messages(game._id)).toContain('olga disabled join requests');

          await as('dan');
          await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
            error: 409,
            reason: 'Join requests are disabled.',
          });
        }
      );

      it('never closes the game while it is off', async () => {
        const game = await ownedGame();
        await insertRequest(game._id, 'gus');

        await answer(game._id, 'gus', true, false);

        expect((await Games.findOneAsync(game._id)).joinRequestsClosed).toBeUndefined();
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });
    });

    // While the players program, a guest who is here takes the seat at once, with a hand, and
    // the clock makes room: a timed round starts over, an untimed last-player clock stops.
    describe('while the players program', () => {
      const SEATED_LINES = ['olga approved gus', 'gus joined the game'];

      const STARTS = BoardBox.getBoard('default').startpoints;

      // A seated robot standing on its archive, at start point `index` unless `square` says
      // the archive has moved since.
      const onArchive = (gameId, userId, index, square = STARTS[index]) =>
        Players.updateAsync(
          { gameId, userId },
          {
            $set: {
              start: { x: square.x, y: square.y, direction: STARTS[index].direction },
              position: { x: square.x, y: square.y },
            },
          }
        );

      // olga's game with a full deck, olga on her archive, and gus online with a request
      // waiting.
      async function programming(overrides = {}) {
        const game = await ownedGame(overrides);
        await onArchive(game._id, 'olga', 0);
        await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
        await Meteor.users.insertAsync({
          _id: 'gus',
          profile: { name: 'gus' },
          status: { online: true },
        });
        await insertRequest(game._id, 'gus');
        return game;
      }

      const seatOf = (gameId) => Players.findOneAsync({ gameId, userId: 'gus' });

      it('seats a guest who is here at once, on the lowest free robot, with a hand', async () => {
        const game = await programming();

        await answer(game._id, 'gus', true);

        const start = STARTS[1];
        const seat = await seatOf(game._id);
        expect(seat).toMatchObject({
          robotId: '1',
          start: { x: start.x, y: start.y, direction: start.direction },
          position: { x: start.x, y: start.y },
          lives: 3,
          damage: 0,
          submitted: false,
        });
        expect((await Cards.findOneAsync({ playerId: seat._id })).handCards).toHaveLength(9);
        expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 9);
        // Seated, so the request is done with.
        expect(await requestOf(game._id, 'gus')).toBeUndefined();
        expect(await messages(game._id)).toEqual(SEATED_LINES);
        // A claim: the seat counts before any drive that comes after it.
        expect(await Games.findOneAsync(game._id)).toMatchObject({
          step: game.step + 1,
          timer: -1,
          timerStartedAt: null,
        });
      });

      it("stops an untimed game's last-player clock: two players now owe cards", async () => {
        const game = await programming({ timer: 1, timerStartedAt: new Date(Date.now() - 10_000) });
        await seat(game._id, 'bob', '1');
        await onArchive(game._id, 'bob', 1);
        await Players.updateAsync(
          { gameId: game._id, userId: 'bob' },
          { $set: { submitted: true } }
        );
        await as('olga');

        await answer(game._id, 'gus', true);

        expect((await seatOf(game._id)).robotId).toBe('2');
        expect(await Games.findOneAsync(game._id)).toMatchObject({
          timer: -1,
          timerStartedAt: null,
        });
        expect(await messages(game._id)).toEqual([
          'olga approved gus',
          'gus joined the game — the clock stops',
        ]);
      });

      it('starts a timed round over, for everybody, at its full length', async () => {
        vi.useFakeTimers();
        try {
          const game = await programming({
            timedRounds: true,
            roundSeconds: 60,
            timer: 1,
            timerStartedAt: new Date(Date.now() - 40_000),
          });

          await answer(game._id, 'gus', true);

          expect(await Games.findOneAsync(game._id)).toMatchObject({
            timer: 1,
            timerStartedAt: new Date(Date.now()),
          });
          expect(await messages(game._id)).toEqual([
            'olga approved gus',
            'gus joined the game — the clock starts over',
          ]);
          // The new clock runs its whole 60 s, then expires.
          await vi.advanceTimersByTimeAsync(59_999);
          expect((await Games.findOneAsync(game._id)).timer).toBe(1);
          await vi.advanceTimersByTimeAsync(1);
          expect((await Games.findOneAsync(game._id)).timer).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it('marks a game started alone ranked: two players at the same time', async () => {
        const game = await programming({ ranked: false });

        await answer(game._id, 'gus', true);

        expect((await Games.findOneAsync(game._id)).ranked).toBe(true);
      });

      it.each([
        ['a guest who is not here', {}, { online: false }],
        ['a clock that has run out', { timer: 0 }, {}],
        ['a turn about to start, with nobody else owing cards', { owner: { submitted: true } }, {}],
        ['a turn in play', { gamePhase: GameState.PHASE.PLAY }, {}],
      ])('leaves the seat to the deal for %s', async (_case, overrides, guest) => {
        const { owner, ...gameFields } = overrides;
        const game = await programming(gameFields);
        if (owner) await Players.updateAsync({ gameId: game._id, userId: 'olga' }, { $set: owner });
        if (guest.online === false) {
          await Meteor.users.updateAsync('gus', { $set: { 'status.online': false } });
        }

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
        expect((await Games.findOneAsync(game._id)).step).toBe(game.step);
      });

      it('leaves the seat to the deal while a robot is off its archive', async () => {
        const game = await programming();
        await seat(game._id, 'bob', '1');
        // bob drove one square off his start point last turn.
        await onArchive(game._id, 'bob', 1);
        await Players.updateAsync(
          { gameId: game._id, userId: 'bob' },
          { $set: { position: { x: STARTS[1].x, y: STARTS[1].y - 1 } } }
        );
        await as('olga');

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      it('counts an archive that has moved to a flag or a repair site', async () => {
        const game = await programming();
        await onArchive(game._id, 'olga', 0, { x: 5, y: 5 });

        await answer(game._id, 'gus', true);

        expect(await messages(game._id)).toEqual(SEATED_LINES);
      });

      it('passes over a robot out of lives and one waiting to reenter, wherever they are parked', async () => {
        const game = await programming();
        await seat(game._id, 'bob', '1');
        await Players.updateAsync(
          { gameId: game._id, userId: 'bob' },
          { $set: { lives: 0, position: { x: 0, y: 12 } } }
        );
        await seat(game._id, 'cat', '2');
        await Players.updateAsync(
          { gameId: game._id, userId: 'cat' },
          { $set: { needsRespawn: true, position: { x: 1, y: 12 } } }
        );
        await as('olga');

        await answer(game._id, 'gus', true);

        expect((await seatOf(game._id)).robotId).toBe('3');
        expect(await messages(game._id)).toEqual(SEATED_LINES);
      });

      // olga's archive moved to robot 1's start point, and she stands on it: gus would enter
      // on the square beside her.
      it("leaves the seat to the deal when a robot stands on the new robot's start point", async () => {
        const game = await programming();
        await onArchive(game._id, 'olga', 0, STARTS[1]);

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      it('takes the seat back when its claim cannot be made, and leaves it to the deal', async () => {
        const game = await programming();
        vi.spyOn(Game.prototype, 'advanceAsync').mockResolvedValue(false);

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect(await Cards.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(0);
        // No cards came off the deck for a seat that went again.
        expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84);
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      // The last other player's submit lands between the seat and its claim, and its drive
      // claims first: the turn may be on its way, so the seat goes, and the count is made again.
      it('takes the seat back when the last other player submits before its claim', async () => {
        const game = await programming();
        const drive = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
        const realAdvance = Game.prototype.advanceAsync;
        vi.spyOn(Game.prototype, 'advanceAsync').mockImplementationOnce(async function () {
          await Players.updateAsync(
            { gameId: game._id, userId: 'olga' },
            { $set: { submitted: true } }
          );
          await realAdvance.call(this, { $set: { timer: -1, timerStartedAt: null } });
          return false;
        });

        await answer(game._id, 'gus', true);
        await vi.waitFor(() => expect(drive).toHaveBeenCalledWith(game._id));

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      // An untimed last-player clock that runs out between the seat and its claim: the late
      // player's random cards drive the turn, so nothing here hands that player a new clock.
      it('takes the seat back when the clock runs out before its claim', async () => {
        const game = await programming({ timer: 1, timerStartedAt: new Date(Date.now() - 10_000) });
        await seat(game._id, 'bob', '1');
        await onArchive(game._id, 'bob', 1);
        await Players.updateAsync(
          { gameId: game._id, userId: 'bob' },
          { $set: { submitted: true } }
        );
        await as('olga');
        vi.spyOn(Game.prototype, 'advanceAsync').mockImplementationOnce(async function () {
          await Games.updateAsync(game._id, { $set: { timer: 0, timerStartedAt: null } });
          return false;
        });

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: 0, step: game.step });
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
      });

      // As a submit drives on: the mark, then the count.
      async function submit(gameId, userId) {
        await Players.updateAsync({ gameId, userId }, { $set: { submitted: true } });
        await CardLogic.driveAfterSubmitAsync(gameId);
      }

      it('arms the 30 s clock of an untimed game once the new robot is the last one owing', async () => {
        vi.useFakeTimers();
        try {
          const game = await programming();
          await seat(game._id, 'bob', '1');
          await onArchive(game._id, 'bob', 1);
          await as('olga');

          await answer(game._id, 'gus', true);
          await submit(game._id, 'olga');
          expect((await Games.findOneAsync(game._id)).timer).toBe(-1);
          await submit(game._id, 'bob');

          expect(await Games.findOneAsync(game._id)).toMatchObject({
            timer: 1,
            timerStartedAt: new Date(Date.now()),
          });
        } finally {
          vi.useRealTimers();
        }
      });

      // olga, the last other player owing, submits between the claim's count and its write.
      // Her drive read the game before the claim, so it sees her clock still running and arms
      // none; the seat counts again after its claim and arms the clock for gus.
      it('arms the clock for the new robot when the last other player submits during its claim', async () => {
        vi.useFakeTimers();
        try {
          const game = await programming({
            timer: 1,
            timerStartedAt: new Date(Date.now() - 10_000),
          });
          await seat(game._id, 'bob', '1');
          await onArchive(game._id, 'bob', 1);
          await Players.updateAsync(
            { gameId: game._id, userId: 'bob' },
            { $set: { submitted: true } }
          );
          await as('olga');
          const realAdvance = Game.prototype.advanceAsync;
          let stale;
          vi.spyOn(Game.prototype, 'advanceAsync').mockImplementationOnce(
            async function (modifier) {
              await Players.updateAsync(
                { gameId: game._id, userId: 'olga' },
                { $set: { submitted: true } }
              );
              stale = await Games.findOneAsync(game._id);
              return realAdvance.call(this, modifier);
            }
          );

          await answer(game._id, 'gus', true);
          // The rest of olga's drive, on its stale read.
          expect(await startTimerIfLastOwingAsync(stale)).toBe(1);

          expect((await seatOf(game._id)).submitted).toBe(false);
          expect(await Games.findOneAsync(game._id)).toMatchObject({
            timer: 1,
            timerStartedAt: new Date(Date.now()),
          });
        } finally {
          vi.useRealTimers();
        }
      });

      // The clock runs out after the seat's insert, and bob's tab sends what is on the table;
      // its drive counts the new robot and waits for it. The seat goes again, and with nobody
      // owing the force-submit has no one to submit and would drive nothing, so the seat does.
      it('drives the turn on when its seat goes again after the clock ran out and nobody owes', async () => {
        const game = await programming({
          timedRounds: true,
          roundSeconds: 30,
          timer: 1,
          timerStartedAt: new Date(Date.now() - 30_000),
        });
        await seat(game._id, 'bob', '1');
        await onArchive(game._id, 'bob', 1);
        await Players.updateAsync(
          { gameId: game._id, userId: 'olga' },
          { $set: { submitted: true } }
        );
        await as('olga');
        const drive = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
        const realInsert = Players.insertAsync.bind(Players);
        vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
          const id = await realInsert(doc);
          await Games.updateAsync(game._id, { $set: { timer: 0, timerStartedAt: null } });
          await submit(game._id, 'bob');
          return id;
        });

        await answer(game._id, 'gus', true);
        await vi.waitFor(() => expect(drive).toHaveBeenCalledWith(game._id));

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      it('leaves the seat to the deal, without an error, when seating throws', async () => {
        const game = await programming();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(GameState, 'seatInProgramAsync').mockRejectedValue(new Error('boom'));

        await answer(game._id, 'gus', true);

        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      // The seat is claimed, so it counts as owing cards, and then the hand fails to come.
      // Kept, it would sit out the round with nothing to program while the others wait on
      // it; the chat line says the deal seats it, so that is where it goes.
      it('takes the seat back when the hand fails after the claim, and leaves it to the deal', async () => {
        const game = await programming();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(CardLogic, 'dealCardsAsync').mockRejectedValueOnce(new Error('boom'));

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect(await Cards.find({ gameId: game._id, userId: 'gus' }).countAsync()).toBe(0);
        expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84);
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
        expect(await messages(game._id)).toEqual(['olga approved gus — joins at the next deal']);
      });

      // The same failed hand in olga's game alone: nobody played beside her, so the game stays
      // unranked, and the clock is the one she had before the guest came.
      it.each([
        ['an untimed game', {}],
        [
          'a timed round',
          {
            timedRounds: true,
            roundSeconds: 60,
            timer: 1,
            timerStartedAt: new Date(Date.now() - 40_000),
          },
        ],
      ])(
        'leaves the ranking and the clock of %s as they were when the hand fails after the claim',
        async (_case, fields) => {
          vi.useFakeTimers();
          try {
            const game = await programming({ ranked: false, ...fields });
            vi.spyOn(console, 'error').mockImplementation(() => {});
            vi.spyOn(CardLogic, 'dealCardsAsync').mockRejectedValueOnce(new Error('boom'));

            await answer(game._id, 'gus', true);

            expect(await seatOf(game._id)).toBeUndefined();
            expect(await Games.findOneAsync(game._id)).toMatchObject({
              ranked: false,
              timer: game.timer,
              timerStartedAt: game.timerStartedAt,
            });
          } finally {
            vi.useRealTimers();
          }
        }
      );

      it('never seats the same robot twice for two approvals at the same instant', async () => {
        const game = await programming();
        // The other tab's guest took robot 1 between this seat's read and its claim.
        const realInsert = Players.insertAsync.bind(Players);
        vi.spyOn(Players, 'insertAsync').mockImplementationOnce(async (doc) => {
          const id = await realInsert(doc);
          await realInsert({ ...doc, userId: 'dan', name: 'dan' });
          return id;
        });

        await answer(game._id, 'gus', true);

        expect(await seatOf(game._id)).toBeUndefined();
        expect((await requestOf(game._id, 'gus')).status).toBe(APPROVED);
      });
    });
  });

  // Whoever held a seat in a started game is out of it for good once they leave: back through
  // a request, they would come back with a new robot.
  describe('a seated player who leaves', () => {
    // The seat was taken as `gus-before`; the account is `gus` now.
    async function gusSeated(overrides) {
      const game = await ownedGame(overrides);
      await seat(game._id, 'pat', '1');
      await as('gus');
      await insertPlayer(game._id, { userId: 'gus', name: 'gus-before', robotId: '2' });
      return game;
    }

    it('is kept out for good: a request is refused, and a withdrawal removes nothing', async () => {
      const game = await gusSeated();

      await call('leaveGame', { gameId: game._id });

      // Every required field, so the validator takes the upsert's insert.
      expect(await requestOf(game._id, 'gus')).toEqual({
        _id: joinRequestId(game._id, 'gus'),
        gameId: game._id,
        userId: 'gus',
        name: 'gus',
        status: LEFT,
        askedAt: expect.any(Number),
        answeredAt: expect.any(Number),
      });
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: ALREADY_ASKED,
      });
      await expect(call('cancelJoinRequest', { gameId: game._id })).rejects.toMatchObject({
        error: 404,
      });
      expect((await requestOf(game._id, 'gus')).status).toBe(LEFT);
      expect(await JoinRequests.find({ gameId: game._id, status: PENDING }).countAsync()).toBe(0);
    });

    // So `requestJoin` never finds the user with neither a seat nor the row.
    it('writes the row before the seat goes', async () => {
      const game = await gusSeated();
      const remove = Players.removeAsync.bind(Players);
      let rowAtRemoval;
      vi.spyOn(Players, 'removeAsync').mockImplementation(async (selector) => {
        rowAtRemoval = await requestOf(game._id, 'gus');
        return remove(selector);
      });

      await call('leaveGame', { gameId: game._id });

      expect(rowAtRemoval).toMatchObject({ status: LEFT });
    });

    // A crash between the claim that opens PROGRAM and the deal's cleanup leaves the approved
    // row of a guest who is seated. The next deal would seat that player again after a leave.
    it('turns the approved request a crash left behind into the row, and no other row', async () => {
      const game = await gusSeated();
      await insertRequest(game._id, 'wes');
      await insertRequest(game._id, 'dee', DENIED);
      await insertRequest(game._id, 'ann', APPROVED);
      await insertRequest(game._id, 'gus', APPROVED);

      await call('leaveGame', { gameId: game._id });

      expect((await requestOf(game._id, 'gus')).status).toBe(LEFT);
      expect((await requestOf(game._id, 'wes')).status).toBe(PENDING);
      expect((await requestOf(game._id, 'dee')).status).toBe(DENIED);
      expect((await requestOf(game._id, 'ann')).status).toBe(APPROVED);
    });

    it('keeps a user out whose row said dismissed', async () => {
      const game = await gusSeated();
      await insertRequest(game._id, 'gus', DISMISSED);

      await call('leaveGame', { gameId: game._id });

      expect([DISMISSED, LEFT]).toContain((await requestOf(game._id, 'gus')).status);
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
        error: 409,
        reason: ALREADY_ASKED,
      });
    });

    // A lobby seat is no robot yet, and a row would refuse a request once the game starts.
    it('writes nothing for a lobby leave, and the user can sit down again', async () => {
      const game = await ownedGame({ started: false, gamePhase: GameState.PHASE.IDLE });
      await as('gus');
      await insertPlayer(game._id, { userId: 'gus', name: 'gus' });

      await call('leaveGame', { gameId: game._id });
      expect(await requestOf(game._id, 'gus')).toBeUndefined();
      await call('joinGame', { gameId: game._id });

      expect(await Players.findOneAsync({ gameId: game._id, userId: 'gus' })).toBeDefined();
    });

    it('writes nothing once the game is over', async () => {
      const game = await gusSeated({ gamePhase: GameState.PHASE.ENDED, winner: 'olga' });

      await call('leaveGame', { gameId: game._id });

      expect(await requestOf(game._id, 'gus')).toBeUndefined();
    });

    it('names the row after the seat when the account is gone', async () => {
      const game = await ownedGame();
      await seat(game._id, 'pat', '1');
      const ghost = await insertPlayer(game._id, { userId: 'ghost', name: 'casper', robotId: '2' });

      await removePlayerAsync(game, ghost, 'casper disconnected and left the game');

      expect(await requestOf(game._id, 'ghost')).toMatchObject({ name: 'casper', status: LEFT });
    });
  });

  // Out of lives is a game played and lost: the seat stays, and with it the refusal to ask.
  describe('a player out of lives', () => {
    it('cannot leave, and so cannot ask for a seat again', async () => {
      const game = await ownedGame();
      await seat(game._id, 'bob', '1');
      await as('cat');
      await insertPlayer(game._id, { userId: 'cat', name: 'cat', robotId: '2', lives: 0 });
      const seated = { error: 403, reason: 'You already have a seat in this game.' };

      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject(seated);
      await expect(call('leaveGame', { gameId: game._id })).rejects.toMatchObject({
        error: 403,
        reason: 'A player out of lives cannot leave the game.',
      });
      await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject(seated);

      expect(await Players.findOneAsync({ gameId: game._id, userId: 'cat' })).toBeDefined();
      expect(await JoinRequests.find({ gameId: game._id }).countAsync()).toBe(0);
      expect(await messages(game._id)).toEqual([]);
    });
  });
});

// An owner gone from a started game hands it on, so somebody at the table can still answer a
// request. The abandoned-game job's removal does the same: see test/server/cron.test.js.
describe('the owner hands a started game on', () => {
  const as = (name) => loginAs({ _id: name, profile: { name } });

  // olga owns it on robot 0; bob holds robot 2 and cat robot 1. The caller is olga.
  async function threePlayerGame({ game: gameFields = {}, bob = {}, cat = {} } = {}) {
    for (const name of ['bob', 'cat']) await as(name);
    await as('olga');
    const game = await insertGame({ userId: 'olga', author: 'olga', deckSize: 84, ...gameFields });
    await insertPlayer(game._id, { userId: 'olga', name: 'olga', robotId: '0' });
    await insertPlayer(game._id, { userId: 'bob', name: 'bob', robotId: '2', ...bob });
    await insertPlayer(game._id, { userId: 'cat', name: 'cat', robotId: '1', ...cat });
    return game;
  }

  it('to the living player with the lowest robot, and only that one answers requests', async () => {
    const game = await threePlayerGame();

    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'cat', author: 'cat' });
    expect(await messages(game._id)).toEqual(['olga left the game', 'cat is now the game owner']);

    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'gus'),
      gameId: game._id,
      userId: 'gus',
      name: 'gus',
      status: JOIN_REQUEST_STATUS.PENDING,
      askedAt: 1,
      answeredAt: null,
    });
    const answer = { gameId: game._id, userId: 'gus', approve: true, stopRequests: false };
    await expect(call('answerJoinRequest', answer)).rejects.toMatchObject({ error: 403 });
    await as('cat');
    await call('answerJoinRequest', answer);
    expect((await JoinRequests.findOneAsync(joinRequestId(game._id, 'gus'))).status).toBe(
      JOIN_REQUEST_STATUS.APPROVED
    );
  });

  it('passing over a player out of lives', async () => {
    const game = await threePlayerGame({ cat: { lives: 0 } });

    await call('leaveGame', { gameId: game._id });

    expect((await Games.findOneAsync(game._id)).userId).toBe('bob');
  });

  it('to the lowest robot of all when nobody left is living', async () => {
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await threePlayerGame({ bob: { lives: 0 }, cat: { lives: 0 } });

    await call('leaveGame', { gameId: game._id });

    expect((await Games.findOneAsync(game._id)).userId).toBe('cat');
  });

  // As strings, '10' would come before '9'.
  it('comparing robot numbers as numbers', async () => {
    const game = await threePlayerGame({
      game: { boardName: 'crowd_chess', max_player: 12 },
      bob: { robotId: '10' },
      cat: { robotId: '9' },
    });

    await call('leaveGame', { gameId: game._id });

    expect((await Games.findOneAsync(game._id)).userId).toBe('cat');
  });

  it('not when the last player leaves: the game goes', async () => {
    await as('olga');
    const game = await insertGame({ userId: 'olga', author: 'olga' });
    await insertPlayer(game._id, { userId: 'olga', name: 'olga', robotId: '0' });
    const updates = vi.spyOn(Games, 'updateAsync');

    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(updates.mock.calls.filter(([, modifier]) => modifier.$set?.userId)).toEqual([]);
  });

  // The owner's way out of the lobby is Cancel game.
  it('not from the lobby', async () => {
    const game = await threePlayerGame({
      game: { started: false, gamePhase: GameState.PHASE.IDLE },
    });

    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'olga', author: 'olga' });
    expect(await messages(game._id)).toEqual(['olga left the game']);
  });

  it('not when anybody else leaves', async () => {
    const game = await threePlayerGame();
    await as('bob');

    await call('leaveGame', { gameId: game._id });

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'olga', author: 'olga' });
    expect(await messages(game._id)).toEqual(['bob left the game']);
  });

  // Each removal holds the game its own leaveGame read, owned by olga. bob's option cards keep
  // his seat there while olga's hand-on looks for the next owner, and his own removal never
  // sees him as the owner.
  it('to a player still seated when two leave at once', async () => {
    const game = await threePlayerGame({
      bob: { robotId: '1', optionCards: { extra_memory: true, ramming_gear: true } },
      cat: { robotId: '2' },
    });
    await insertDeck(game._id);
    const seatOf = (userId) => Players.findOneAsync({ gameId: game._id, userId });
    const olga = await seatOf('olga');
    const bob = await seatOf('bob');

    await Promise.all([
      removePlayerAsync(game, olga, 'olga left the game'),
      removePlayerAsync(game, bob, 'bob left the game'),
    ]);

    expect((await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.userId)).toEqual([
      'cat',
    ]);
    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'cat', author: 'cat' });
    expect(await messages(game._id)).toContain('cat is now the game owner');
  });

  // bob's removal finds olga's seat gone and hands on from her too, but its write lands after
  // olga's hand-on gave the game to bob, and matches nothing. Only olga's hand-on, checking the
  // seat it chose, is left to move the game on from bob.
  it('again when the player it went to leaves before the hand-on is through', async () => {
    const game = await threePlayerGame({ bob: { robotId: '1' }, cat: { robotId: '2' } });
    const seatOf = (userId) => Players.findOneAsync({ gameId: game._id, userId });
    const olga = await seatOf('olga');
    const bob = await seatOf('bob');
    const update = Games.updateAsync.bind(Games);
    let bobAtWrite = () => {};
    const bobWriting = new Promise((resolve) => (bobAtWrite = resolve));
    let olgaWrote = () => {};
    const olgaWritten = new Promise((resolve) => (olgaWrote = resolve));
    let bobLeaving;
    vi.spyOn(Games, 'updateAsync')
      // olga's hand-on, to bob: bob leaves meanwhile and reaches his own hand-on's write.
      .mockImplementationOnce(async (...args) => {
        bobLeaving = removePlayerAsync(game, bob, 'bob left the game');
        await bobWriting;
        const handed = await update(...args);
        olgaWrote();
        return handed;
      })
      // bob's hand-on, from olga to cat, chosen before olga's write and written after it.
      .mockImplementationOnce(async (...args) => {
        bobAtWrite();
        await olgaWritten;
        return update(...args);
      });

    await removePlayerAsync(game, olga, 'olga left the game');
    await bobLeaving;

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'cat', author: 'cat' });
    expect(await messages(game._id)).toEqual([
      'olga left the game',
      'bob left the game',
      'cat is now the game owner',
    ]);
  });
});

// The owner removes another player: that player's leave, at the moments they could have left,
// with an ending of its own, and a dismissed row that keeps them out of the game.
describe('dismissPlayer', () => {
  const { APPROVED, DISMISSED } = JOIN_REQUEST_STATUS;
  const as = (name) => loginAs({ _id: name, profile: { name } });
  const dismiss = (gameId, userId) => call('dismissPlayer', { gameId, userId });
  const requestOf = (gameId, userId) => JoinRequests.findOneAsync(joinRequestId(gameId, userId));
  const seatOf = (gameId, userId) => Players.findOneAsync({ gameId, userId });

  // olga owns it on robot 0, bob holds robot 1 and cat robot 2; `cat: null` leaves cat out.
  // The caller is olga.
  async function ownedGame({ game: gameFields = {}, olga = {}, bob = {}, cat = {} } = {}) {
    for (const name of ['bob', 'cat']) await as(name);
    await as('olga');
    const game = await insertGame({ userId: 'olga', author: 'olga', deckSize: 84, ...gameFields });
    await insertPlayer(game._id, { userId: 'olga', name: 'olga', robotId: '0', ...olga });
    await insertPlayer(game._id, { userId: 'bob', name: 'bob', robotId: '1', ...bob });
    if (cat) await insertPlayer(game._id, { userId: 'cat', name: 'cat', robotId: '2', ...cat });
    return game;
  }

  // A refusal writes nothing at all.
  async function expectUnchanged(game) {
    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(3);
    expect(await JoinRequests.find().countAsync()).toBe(0);
    expect(await messages(game._id)).toEqual([]);
  }

  describe('refuses', () => {
    it('an anonymous caller and an unknown game', async () => {
      logout();
      await expect(dismiss('nope', 'bob')).rejects.toMatchObject({ error: 401 });
      await as('olga');
      await expect(dismiss('nope', 'bob')).rejects.toMatchObject({
        error: 404,
        reason: 'Game id not found!',
      });
    });

    it('anybody but the owner', async () => {
      const game = await ownedGame();
      await as('bob');

      await expect(dismiss(game._id, 'cat')).rejects.toMatchObject({
        error: 403,
        reason: 'Only the owner can remove a player.',
      });
      await expectUnchanged(game);
    });

    it("the owner's own seat", async () => {
      const game = await ownedGame();

      await expect(dismiss(game._id, 'olga')).rejects.toMatchObject({
        error: 403,
        reason: 'The owner cannot be removed.',
      });
      await expectUnchanged(game);
    });

    it('a user with no seat', async () => {
      const game = await ownedGame();

      await expect(dismiss(game._id, 'gus')).rejects.toMatchObject({
        error: 404,
        reason: 'That player is not in this game.',
      });
      await expectUnchanged(game);
    });

    // Out already, and the row is that player's game played.
    it('a player with no lives left', async () => {
      const game = await ownedGame({ cat: { lives: 0 } });

      await expect(dismiss(game._id, 'cat')).rejects.toMatchObject({
        error: 403,
        reason: 'That player has no lives left.',
      });
      await expectUnchanged(game);
    });

    it('a game that is over', async () => {
      const game = await ownedGame({
        game: { gamePhase: GameState.PHASE.ENDED, winner: 'Nobody', stopped: 1 },
      });

      await expect(dismiss(game._id, 'cat')).rejects.toMatchObject({
        error: 409,
        reason: 'Game is over.',
      });
      await expectUnchanged(game);
    });

    // When that player could not leave either.
    it.each([GameState.PHASE.DEAL, GameState.PHASE.PLAY, GameState.PHASE.RESPAWN])(
      'a started game outside the program phase (%s)',
      async (gamePhase) => {
        const game = await ownedGame({ game: { gamePhase } });

        await expect(dismiss(game._id, 'cat')).rejects.toMatchObject({
          error: 403,
          reason: 'You can only remove a player during the program phase',
        });
        await expectUnchanged(game);
      }
    );
  });

  it('removes a player from the lobby, who cannot join again', async () => {
    const game = await ownedGame({ game: { started: false, gamePhase: GameState.PHASE.IDLE } });
    const bob = await seatOf(game._id, 'bob');
    await insertCards(bob._id, game._id, { userId: 'bob' });

    await dismiss(game._id, 'bob');

    expect(await seatOf(game._id, 'bob')).toBeUndefined();
    expect(await Cards.find({ gameId: game._id, userId: 'bob' }).countAsync()).toBe(0);
    expect(await messages(game._id)).toEqual(['olga removed bob from the game']);
    // Every required field, so the validator takes the upsert's insert.
    expect(await requestOf(game._id, 'bob')).toEqual({
      _id: `${game._id}:bob`,
      gameId: game._id,
      userId: 'bob',
      name: 'bob',
      status: DISMISSED,
      askedAt: expect.any(Number),
      answeredAt: expect.any(Number),
    });
    // Nothing ends in a lobby, and the owner stays the owner.
    expect(await Games.findOneAsync(game._id)).toEqual(game);

    await as('bob');
    await expect(call('joinGame', { gameId: game._id })).rejects.toMatchObject({
      error: 403,
      reason: 'The owner removed you from this game.',
    });
    expect(await seatOf(game._id, 'bob')).toBeUndefined();
  });

  it("names the account's current name, in the chat and on the row", async () => {
    const game = await ownedGame({ game: { started: false, gamePhase: GameState.PHASE.IDLE } });
    await Meteor.users.updateAsync('bob', { $set: { 'profile.name': 'Bobby' } });

    await dismiss(game._id, 'bob');

    expect(await messages(game._id)).toEqual(['olga removed Bobby from the game']);
    expect((await requestOf(game._id, 'bob')).name).toBe('Bobby');
  });

  it('returns the cards and drives the turn on when the removed player was the last one owing', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await ownedGame({ olga: { submitted: true }, bob: { submitted: true } });
    const cat = await seatOf(game._id, 'cat');
    await insertCards(cat._id, game._id, {
      userId: 'cat',
      handCards: [11, 12],
      chosenCards: [20, CardLogic.EMPTY, CardLogic.EMPTY, CardLogic.EMPTY, CardLogic.EMPTY],
    });
    await insertDeck(game._id, { cards: [1] });

    await dismiss(game._id, 'cat');

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect([...deck.cards].sort((a, b) => a - b)).toEqual([1, 11, 12, 20]);
    expect(await Cards.find({ gameId: game._id, userId: 'cat' }).countAsync()).toBe(0);
    expect(await seatOf(game._id, 'cat')).toBeUndefined();
    expect(nextPhase).toHaveBeenCalledWith(game._id);
    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc).toMatchObject({ timer: -1, userId: 'olga', author: 'olga' });
    expect(gameDoc.winner).toBeUndefined();
    expect(await messages(game._id)).toEqual(['olga removed cat from the game']);
    expect((await requestOf(game._id, 'cat')).status).toBe(DISMISSED);
  });

  // A removal that gave the win to the one robot left, always the owner's, would let an owner
  // take a ranked win.
  it('ends a two-player game with no winner and keeps it, where a leave plays on', async () => {
    const game = await ownedGame({ cat: null });

    await dismiss(game._id, 'bob');

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc).toMatchObject({
      gamePhase: GameState.PHASE.ENDED,
      winner: 'Nobody',
      stopped: expect.any(Number),
      timer: -1,
      step: game.step + 1,
    });
    expect(gameDoc.winnerUserId).toBeUndefined();
    expect((await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.userId)).toEqual([
      'olga',
    ]);
    expect(await messages(game._id)).toEqual(['olga removed bob from the game']);
    // A rebuild would have put the owner's seat on the most-played list.
    expect(await Highscores.find().countAsync()).toBe(0);

    const left = await ownedGame({ cat: null });
    await as('bob');
    await call('leaveGame', { gameId: left._id });

    const leftDoc = await Games.findOneAsync(left._id);
    expect(leftDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(leftDoc.winner).toBeUndefined();
  });

  // Counted by lives: the eliminated player keeps a row, and the owner would win a moment later
  // as the last robot standing.
  it('ends the game when the one other living player goes, an eliminated one still seated', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await ownedGame({ olga: { submitted: true }, bob: { lives: 0 } });

    await dismiss(game._id, 'cat');

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc).toMatchObject({ gamePhase: GameState.PHASE.ENDED, winner: 'Nobody' });
    expect(gameDoc.winnerUserId).toBeUndefined();
    expect(nextPhase).not.toHaveBeenCalled();
    expect(await Highscores.find().countAsync()).toBe(0);
    expect((await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.userId)).toEqual([
      'olga',
      'bob',
    ]);
  });

  it('keeps a removed player from asking for the seat back', async () => {
    const game = await ownedGame();

    await dismiss(game._id, 'cat');
    await as('cat');

    await expect(call('requestJoin', { gameId: game._id })).rejects.toMatchObject({
      error: 409,
      reason: 'You already asked to join this game.',
    });
    expect((await requestOf(game._id, 'cat')).status).toBe(DISMISSED);
  });

  // A crash between the deal's seating and its cleanup leaves the approved row; the removal
  // takes approved rows, and the dismissed one must not go with it.
  it('turns a leftover approved request into the dismissed row, and keeps it', async () => {
    const game = await ownedGame();
    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'cat'),
      gameId: game._id,
      userId: 'cat',
      name: 'cat',
      status: APPROVED,
      askedAt: 1,
      answeredAt: 2,
    });

    await dismiss(game._id, 'cat');

    const rows = await JoinRequests.find({ gameId: game._id }).fetchAsync();
    expect(rows).toMatchObject([{ userId: 'cat', status: DISMISSED }]);
    expect(rows[0].answeredAt).toBeGreaterThan(2);
  });

  // So `joinGame` and `requestJoin` never find the user with neither a seat nor the row.
  it('writes the dismissed row before the seat goes', async () => {
    const game = await ownedGame();
    const remove = Players.removeAsync.bind(Players);
    let rowAtRemoval;
    vi.spyOn(Players, 'removeAsync').mockImplementation(async (selector) => {
      rowAtRemoval = await requestOf(game._id, 'cat');
      return remove(selector);
    });

    await dismiss(game._id, 'cat');

    expect(rowAtRemoval).toMatchObject({ status: DISMISSED });
    expect(await seatOf(game._id, 'cat')).toBeUndefined();
  });

  // The removal reads bob's hand while it is still empty, and a deal writes his new one before
  // the removal takes the row: the hand that goes back is the one the row holds by then.
  it('returns the hand a deal wrote between its read of the row and its removal', async () => {
    const game = await ownedGame({ bob: { damage: 0 } });
    const bob = await seatOf(game._id, 'bob');
    await insertCards(bob._id, game._id, { userId: 'bob', handCards: [] });
    await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
    const read = Cards.findOneAsync.bind(Cards);
    let dealt = false;
    vi.spyOn(Cards, 'findOneAsync').mockImplementation(async (selector, ...rest) => {
      const found = await read(selector, ...rest);
      if (!dealt && selector?.userId === 'bob') {
        dealt = true;
        await CardLogic.dealCardsAsync(game, bob);
      }
      return found;
    });

    await dismiss(game._id, 'bob');

    expect(dealt).toBe(true);
    expect(await seatOf(game._id, 'bob')).toBeUndefined();
    expect(await Cards.find({ userId: 'bob' }).countAsync()).toBe(0);
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    expect([...deck].sort((a, b) => a - b)).toEqual(Array.from({ length: 84 }, (_, i) => i));
  });

  // Both removals read bob's hand; only the one whose remove took the `Cards` row may give it
  // back, and the other does nothing at all.
  it('returns the hand once when the player leaves at the same moment', async () => {
    const game = await ownedGame({ bob: { optionCards: { extra_memory: true } } });
    const bob = await seatOf(game._id, 'bob');
    await insertCards(bob._id, game._id, { userId: 'bob', handCards: [1, 2, 3] });
    await insertDeck(game._id, { cards: [50, 51] });
    const remove = Cards.removeAsync.bind(Cards);
    // The owner's removal has read the hand; bob's leave runs whole before it goes on.
    vi.spyOn(Cards, 'removeAsync').mockImplementationOnce(async (selector) => {
      await removePlayerAsync(game, bob, 'bob left the game');
      return remove(selector);
    });

    await dismiss(game._id, 'bob');

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect([...deck.cards].sort((a, b) => a - b)).toEqual([1, 2, 3, 50, 51]);
    expect(deck.discardedOptionCards).toEqual(['extra_memory']);
    expect(await messages(game._id)).toEqual([
      'bob discarded option card Extra Memory',
      'bob left the game',
    ]);
    expect(await seatOf(game._id, 'bob')).toBeUndefined();
    // Whichever removal took the hand wrote its own row; either keeps bob out.
    expect([DISMISSED, JOIN_REQUEST_STATUS.LEFT]).toContain(
      (await requestOf(game._id, 'bob')).status
    );
  });
});

describe('playCards', () => {
  // Every accepted submit lands in the program phase; the method refuses any other.
  const PROGRAMMING = { boardName: 'default', gamePhase: GameState.PHASE.PROGRAM };

  it('refuses a caller who holds no robot in that game', async () => {
    await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default' });

    await expect(call('playCards', { gameId, programRound: 0 })).rejects.toMatchObject({
      error: 404,
    });
  });

  it('submits the caller’s full program and announces it', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ ...PROGRAMMING, programRound: 2, timer: -1 });
    const playerId = await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: GameLogic.CARD_SLOTS,
    });

    await call('playCards', { gameId, programRound: 2 });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]._id).toBe(playerId);
    expect(await messages(gameId)).toEqual(['ben submitted cards']);
  });

  // The final submit runs the whole turn; while it holds the connection, that player's
  // chat messages queue behind it and land only when the robots stop.
  it('frees the connection once the submission is on record', async () => {
    const submit = vi
      .spyOn(CardLogic, 'submitCardsAsync')
      .mockImplementation(async (_player, onSubmitted) => {
        expect(unblockedMethods()).toEqual([]);
        onSubmitted?.();
      });
    const user = await loginAs();
    const gameId = await Games.insertAsync({ ...PROGRAMMING, programRound: 1, timer: -1 });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: GameLogic.CARD_SLOTS,
    });

    await call('playCards', { gameId, programRound: 1 });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(unblockedMethods()).toEqual(['playCards']);
  });

  it('ignores a second submission from an already-submitted player', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', programRound: 1 });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben', submitted: true });

    await call('playCards', { gameId, programRound: 1 });

    expect(submit).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  // Regression: the final submitter's playCards spans the entire turn (the submit
  // awaits the phase machine), so a duplicate queued behind it on the same connection
  // — or a Meteor retry after a reconnect — used to execute against the NEXT program
  // phase, pass the freshly-reset `!submitted` check, and submit five random cards on
  // the player's behalf at the start of the turn.
  it('rejects a submission carrying a previous turn’s round number', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', programRound: 2, timer: -1 });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: GameLogic.CARD_SLOTS,
    });

    await expect(call('playCards', { gameId, programRound: 1 })).rejects.toMatchObject({
      error: 409,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  // The deal has already reset `submitted` and has not moved the round number yet, so a
  // retry from the round before used to pass as this round's program.
  it('refuses a submission that lands while the next hand is being dealt', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.DEAL,
      programRound: 1,
      timer: -1,
    });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: GameLogic.CARD_SLOTS,
    });

    await expect(call('playCards', { gameId, programRound: 1 })).rejects.toMatchObject({
      error: 409,
      reason: 'Cards can only be submitted while programming.',
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  // The card panel shows every rejection in a dialog, so the phase check sits behind the
  // already-submitted return: a duplicate that lands mid-turn stays as quiet as it was.
  it('still ignores a duplicate from a submitted player while the turn is playing', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.PLAY,
      programRound: 1,
      timer: -1,
    });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben', submitted: true });

    await expect(call('playCards', { gameId, programRound: 1 })).resolves.toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  // A game that ended with its clock expired used to take the survivor's auto-submit: the
  // expired-timer window was open and nothing asked for the phase.
  it('refuses a player who has not submitted once the game is past programming', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.ENDED,
      programRound: 1,
      timer: 0,
    });
    await Players.insertAsync({ gameId, userId: user._id, name: 'ben', submitted: false });

    await expect(call('playCards', { gameId, programRound: 1 })).rejects.toMatchObject({
      error: 409,
      reason: 'Cards can only be submitted while programming.',
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  });

  it('refuses an incomplete program while the timer has not expired', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ ...PROGRAMMING, programRound: 1, timer: -1 });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: 3,
    });

    await expect(call('playCards', { gameId, programRound: 1 })).rejects.toMatchObject({
      error: 403,
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('random-fills an incomplete program while the expired-timer window is open', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ ...PROGRAMMING, programRound: 1, timer: 0 });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      chosenCardsCnt: 0,
    });

    await call('playCards', { gameId, programRound: 1 });

    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('lets a powered-down player submit an empty program regardless of the timer', async () => {
    const submit = vi.spyOn(CardLogic, 'submitCardsAsync').mockResolvedValue();
    const user = await loginAs();
    const gameId = await Games.insertAsync({ ...PROGRAMMING, programRound: 1, timer: -1 });
    await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      submitted: false,
      powerState: GameLogic.OFF,
      chosenCardsCnt: 0,
    });

    await call('playCards', { gameId, programRound: 1 });

    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe('card selection', () => {
  const HAND = [10, 11, 12, 13, 14, 15, 16, 17, 18];

  async function seatProgrammer(gameOverrides = {}, playerOverrides = {}, cards = {}) {
    const user = await loginAs();
    const game = await insertGame(gameOverrides);
    const player = await insertPlayer(game._id, {
      userId: user._id,
      chosenCardsCnt: 2,
      cards: [-2, -2, -1, -1, -1],
      ...playerOverrides,
    });
    await insertCards(player._id, game._id, {
      userId: user._id,
      handCards: HAND,
      chosenCards: [10, 11, -1, -1, -1],
      ...cards,
    });
    return { game, player };
  }

  const cardsOf = (player) => Cards.findOneAsync({ playerId: player._id });

  it('places a hand card in an open register', async () => {
    const { game, player } = await seatProgrammer();

    await call('selectCard', { gameId: game._id, card: 12, index: 2 });

    expect((await cardsOf(player)).chosenCards).toEqual([10, 11, 12, -1, -1]);
  });

  // A stale tab, or a call from the console, used to rewrite the program after the submit
  // had verified it, and the turn plays `chosenCards` as it stands.
  it.each([
    ['selectCard', { card: 12, index: 2 }],
    ['deselectCard', { index: 1 }],
    ['deselectAllCards', {}],
  ])('refuses %s once the program is submitted', async (name, args) => {
    const { game, player } = await seatProgrammer({}, { submitted: true });

    await expect(call(name, { gameId: game._id, ...args })).rejects.toMatchObject({ error: 409 });

    expect((await cardsOf(player)).chosenCards).toEqual([10, 11, -1, -1, -1]);
    expect((await Players.findOneAsync(player._id)).chosenCardsCnt).toBe(2);
  });

  it.each([
    ['selectCard', { card: 12, index: 2 }],
    ['deselectCard', { index: 1 }],
    ['deselectAllCards', {}],
  ])('refuses %s outside the program phase', async (name, args) => {
    const { game, player } = await seatProgrammer({ gamePhase: GameState.PHASE.PLAY });

    await expect(call(name, { gameId: game._id, ...args })).rejects.toMatchObject({ error: 409 });

    expect((await cardsOf(player)).chosenCards).toEqual([10, 11, -1, -1, -1]);
  });

  // A submit cut short between its card write and `submitted: true` leaves the register
  // cards out of the hand. Taking one out of a register then would drop it from the game.
  it.each([
    ['selectCard', { card: 15, index: 0 }],
    ['deselectCard', { index: 1 }],
    ['deselectAllCards', {}],
  ])('refuses %s on a program a submit has already verified', async (name, args) => {
    const verified = { handCards: [15, 16, 17, 18], chosenCards: [10, 11, 12, 13, 14] };
    const { game, player } = await seatProgrammer({}, { chosenCardsCnt: 5 }, verified);

    await expect(call(name, { gameId: game._id, ...args })).rejects.toMatchObject({ error: 409 });

    expect(await cardsOf(player)).toMatchObject(verified);
  });

  // The clock runs out between the method's check and its write: the forced submit verifies
  // the program and marks it submitted, and the write that comes after may not change it.
  it.each([
    ['selectCard', { card: 15, index: 2 }],
    ['deselectCard', { index: 1 }],
    ['deselectAllCards', {}],
  ])('leaves alone a program a submit verified while %s was on its way', async (name, args) => {
    const { game, player } = await seatProgrammer();
    // The submit fills the open registers from the front of what is left: 12, 13, 14.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const update = Cards.updateAsync.bind(Cards);
    vi.spyOn(Cards, 'updateAsync').mockImplementationOnce(async (...writeArgs) => {
      await CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));
      return await update(...writeArgs);
    });

    await expect(call(name, { gameId: game._id, ...args })).rejects.toMatchObject({ error: 409 });

    expect(await cardsOf(player)).toMatchObject({
      chosenCards: [10, 11, 12, 13, 14],
      handCards: [15, 16, 17, 18],
    });
    expect((await Players.findOneAsync(player._id)).submitted).toBe(true);
  });

  // Any number passed the schema, and the turn looks the id up in the deck: one past its
  // end crashed the move.
  it.each([
    ['a card id past the end of the deck', 9999],
    ['a deck card that is not in the hand', 40],
  ])('refuses to place %s', async (_label, card) => {
    const { game, player } = await seatProgrammer();

    await expect(call('selectCard', { gameId: game._id, card, index: 2 })).rejects.toMatchObject({
      error: 400,
    });

    expect((await cardsOf(player)).chosenCards).toEqual([10, 11, -1, -1, -1]);
  });

  it.each([
    ['selectCard', { card: 12 }],
    ['deselectCard', {}],
  ])('refuses %s for a register that does not exist', async (name, args) => {
    const { game, player } = await seatProgrammer();

    for (const index of [-1, 1.5, 5]) {
      await expect(call(name, { gameId: game._id, index, ...args })).rejects.toMatchObject({
        error: 400,
      });
    }

    expect((await cardsOf(player)).chosenCards).toEqual([10, 11, -1, -1, -1]);
    expect((await Players.findOneAsync(player._id)).chosenCardsCnt).toBe(2);
  });

  // Damage locks the last registers: their cards stay for the next turn.
  it('refuses to place a card in a register that damage has locked', async () => {
    const { game, player } = await seatProgrammer(
      {},
      { damage: 5 },
      { handCards: [10, 11, 12, 13], chosenCards: [10, -1, -1, -1, 40] }
    );

    await expect(
      call('selectCard', { gameId: game._id, card: 11, index: 4 })
    ).rejects.toMatchObject({ error: 400 });

    expect((await cardsOf(player)).chosenCards).toEqual([10, -1, -1, -1, 40]);
  });
});

describe('respawn selection', () => {
  const { CHOOSE_POSITION, CHOOSE_DIRECTION } = GameState.RESPAWN_PHASE;
  const SQUARES = [
    { x: 3, y: 4 },
    { x: 4, y: 5 },
  ];
  const FACINGS = [
    { x: 3, y: 3, dir: GameLogic.UP },
    { x: 2, y: 4, dir: GameLogic.LEFT },
  ];

  const CLOCK = new Date('2026-12-04T12:00:00Z');
  // Where the robot is when each choice comes up: parked in the row under the board for a
  // square, standing on the board for a direction, and waiting to reenter in both.
  const parked = () => ({ x: 0, y: BoardBox.getBoard('default').height });
  const STANDING = { x: 3, y: 4 };

  // A game waiting on the caller's robot, with its options on the table and its clock running.
  async function waitingOn(respawnPhase, overrides = {}, robot = {}) {
    const user = await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default', step: 0 });
    const playerId = await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      lives: 2,
      needsRespawn: true,
      position: respawnPhase === CHOOSE_POSITION ? parked() : STANDING,
      direction: GameLogic.UP,
      ...robot,
    });
    await Games.updateAsync(gameId, {
      $set: {
        gamePhase: GameState.PHASE.RESPAWN,
        respawnPhase,
        respawnPlayerId: playerId,
        respawnUserId: user._id,
        respawnClockAt: CLOCK,
        selectOptions: respawnPhase === CHOOSE_POSITION ? SQUARES : FACINGS,
        ...overrides,
      },
    });
    return gameId;
  }

  const robotOf = (gameId) => Players.findOneAsync({ gameId });

  // The robot's write is real, so a refusal can be shown to write nothing; the two drives
  // are stubbed, since each would run on into the phase machine.
  function spyOnTheTurn() {
    return {
      robot: vi.spyOn(Players, 'updateAsync'),
      respawnPhase: vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue(),
      gamePhase: vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue(),
    };
  }

  const position = (gameId, square = SQUARES[0]) =>
    call('selectRespawnPosition', { gameId, ...square });
  const direction = (gameId, dir = GameLogic.LEFT) =>
    call('selectRespawnDirection', { gameId, direction: dir });

  it('places the robot, then moves on to the direction step', async () => {
    const turn = spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_POSITION);

    // The client converts the DOM data attributes; the method's schema says Number.
    await position(gameId);

    // Placed, and still waiting to reenter: the direction is the second half.
    expect(await robotOf(gameId)).toMatchObject({ position: SQUARES[0], needsRespawn: true });
    // One claim: the squares come off the board until the directions land. The clock is
    // the robot's, not the choice's, so it runs on.
    expect(await Games.findOneAsync(gameId)).toMatchObject({
      respawnPhase: CHOOSE_DIRECTION,
      selectOptions: null,
      respawnClockAt: CLOCK,
      step: 1,
    });
    expect(await messages(gameId)).toEqual(['ben chose position']);
    expect(turn.respawnPhase).toHaveBeenCalledWith(gameId);
  });

  it('turns the robot, then hands the next robot to the game phase machine', async () => {
    const turn = spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_DIRECTION);

    await direction(gameId);

    expect(await robotOf(gameId)).toMatchObject({
      position: STANDING,
      direction: GameLogic.LEFT,
      needsRespawn: false,
    });
    // No robot picked: the respawn queue's own "next robot" state. Its clock ends here.
    expect(await Games.findOneAsync(gameId)).toMatchObject({
      respawnPlayerId: null,
      respawnUserId: null,
      selectOptions: null,
      respawnClockAt: null,
      step: 1,
    });
    expect(await messages(gameId)).toEqual(['ben reentered the race']);
    expect(turn.gamePhase).toHaveBeenCalledWith(gameId);
  });

  // The clock's timeout gives the same two answers, and nothing makes the robot's write and
  // the claim one. A robot the other side already placed or turned stays as it is.
  it('leaves a robot that is no longer parked on the square it has', async () => {
    spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_POSITION, {}, { position: SQUARES[1] });

    await position(gameId);

    expect((await robotOf(gameId)).position).toEqual(SQUARES[1]);
    expect((await Games.findOneAsync(gameId)).respawnPhase).toBe(CHOOSE_DIRECTION);
  });

  it('leaves a robot that has already reentered facing the way it faces', async () => {
    spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_DIRECTION, {}, { needsRespawn: false });

    await direction(gameId);

    expect((await robotOf(gameId)).direction).toBe(GameLogic.UP);
    expect((await Games.findOneAsync(gameId)).respawnPlayerId).toBeNull();
  });

  // Each refusal must leave the game exactly as it was: no robot moved, no claim, no drive.
  async function expectRefused(promise, error, gameId, turn) {
    const before = await Games.findOneAsync(gameId);
    await expect(promise).rejects.toMatchObject({ error });
    expect(await Games.findOneAsync(gameId)).toEqual(before);
    for (const spy of Object.values(turn)) expect(spy).not.toHaveBeenCalled();
    expect(await messages(gameId)).toEqual([]);
  }

  // The console case: the direction call used to drive the game on whatever its phase, so
  // during programming it started the turn before the other players had submitted.
  it.each([
    ['programming', { gamePhase: GameState.PHASE.PROGRAM }],
    ['a turn playing', { gamePhase: GameState.PHASE.PLAY }],
    ['the options not yet written', { selectOptions: null }],
  ])('refuses both choices during %s with a 409', async (_, overrides) => {
    const turn = spyOnTheTurn();
    const positionGame = await waitingOn(CHOOSE_POSITION, overrides);
    await expectRefused(position(positionGame), 409, positionGame, turn);

    const directionGame = await waitingOn(CHOOSE_DIRECTION, overrides);
    await expectRefused(direction(directionGame), 409, directionGame, turn);
  });

  it('refuses each choice during the other one with a 409', async () => {
    const turn = spyOnTheTurn();
    const choosingDirection = await waitingOn(CHOOSE_DIRECTION);
    await expectRefused(position(choosingDirection), 409, choosingDirection, turn);

    const choosingPosition = await waitingOn(CHOOSE_POSITION);
    await expectRefused(direction(choosingPosition), 409, choosingPosition, turn);
  });

  it('refuses a player whose robot is not the one reentering with a 403', async () => {
    const turn = spyOnTheTurn();
    const positionGame = await waitingOn(CHOOSE_POSITION, { respawnPlayerId: 'someone-else' });
    await expect(position(positionGame)).rejects.toMatchObject({
      error: 403,
      reason: 'It is not your robot that is reentering.',
    });

    const directionGame = await waitingOn(CHOOSE_DIRECTION, { respawnPlayerId: 'someone-else' });
    await expectRefused(direction(directionGame), 403, directionGame, turn);
  });

  it('refuses a square that is not on offer with a 400', async () => {
    const turn = spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_POSITION);

    // The right x with the wrong y, so the check has to compare both.
    await expectRefused(position(gameId, { x: 3, y: 5 }), 400, gameId, turn);
    await expect(position(gameId, { x: 0, y: 0 })).rejects.toMatchObject({
      reason: 'That square is not on offer.',
    });
  });

  it('refuses a direction that is not on offer with a 400', async () => {
    const turn = spyOnTheTurn();
    const gameId = await waitingOn(CHOOSE_DIRECTION);

    await expectRefused(direction(gameId, GameLogic.DOWN), 400, gameId, turn);
    await expect(direction(gameId, GameLogic.RIGHT)).rejects.toMatchObject({
      reason: 'That direction is not on offer.',
    });
  });

  it.each([
    ['position', CHOOSE_POSITION, position],
    ['direction', CHOOSE_DIRECTION, direction],
  ])('stops a second %s send that loses the claim', async (_, respawnPhase, choose) => {
    const turn = spyOnTheTurn();
    const gameId = await waitingOn(respawnPhase);
    // Another send claimed between this one's read and its claim.
    const advance = vi.spyOn(Game.prototype, 'advanceAsync').mockResolvedValue(false);

    await choose(gameId);

    expect(advance).toHaveBeenCalledTimes(1);
    expect(await messages(gameId)).toEqual([]);
    expect(turn.respawnPhase).not.toHaveBeenCalled();
    expect(turn.gamePhase).not.toHaveBeenCalled();
  });

  // Both methods used to dereference whatever the lookups returned: an anonymous caller
  // got a bare TypeError out of the direction step, and the position step wrote nothing
  // and said nothing at all.
  it('refuses an anonymous caller', async () => {
    logout();
    const gameId = await Games.insertAsync({ boardName: 'default' });

    await expect(position(gameId)).rejects.toMatchObject({ error: 401 });
    await expect(direction(gameId)).rejects.toMatchObject({ error: 401 });
  });

  it('refuses a caller who holds no robot in that game', async () => {
    await loginAs();
    const gameId = await Games.insertAsync({ boardName: 'default' });

    await expect(position(gameId)).rejects.toMatchObject({ error: 404 });
    await expect(direction(gameId)).rejects.toMatchObject({ error: 404 });
  });
});

describe('togglePowerDown', () => {
  it.each([
    ['ON', GameLogic.ON, GameLogic.DOWN],
    ['DOWN', GameLogic.DOWN, GameLogic.ON],
  ])('cycles %s to the next state and persists it', async (_label, from, to) => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.PROGRAM,
    });
    const playerId = await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      powerState: from,
    });

    await expect(call('togglePowerDown', { gameId })).resolves.toBe(to);
    expect((await Players.findOneAsync(playerId)).powerState).toBe(to);
  });

  // The deal skips a robot that is still down, so the stay-down choice is made with no
  // cards on screen. Cancelling is what pays out the hand.
  it('cycles OFF to ON and deals the hand the deal phase held back', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, deckSize: 84 });
    const player = await insertPlayer(game._id, {
      userId: user._id,
      powerState: GameLogic.OFF,
      damage: 2,
    });
    await insertCards(player._id, game._id, { handCards: [] });
    await Decks.insertAsync({
      gameId: game._id,
      cards: Array.from({ length: 84 }, (_, i) => i),
      optionCards: [],
      discardedOptionCards: [],
    });

    await expect(call('togglePowerDown', { gameId: game._id })).resolves.toBe(GameLogic.ON);

    expect((await Players.findOneAsync(player._id)).powerState).toBe(GameLogic.ON);
    // Nine cards less one per damage token, exactly as a normal deal would give.
    expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toHaveLength(7);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 7);
  });

  // The round's clock is everybody's: a robot that wakes up gets the time that is left.
  it('leaves the clock of a timed game alone when a robot powers up mid-round', async () => {
    const user = await loginAs();
    const game = await insertGame({
      timedRounds: true,
      deckSize: 84,
      timer: 1,
      timerStartedAt: new Date('2026-12-03T12:00:00Z'),
    });
    const player = await insertPlayer(game._id, { userId: user._id, powerState: GameLogic.OFF });
    await insertCards(player._id, game._id, { handCards: [] });
    await Decks.insertAsync({
      gameId: game._id,
      cards: Array.from({ length: 84 }, (_, i) => i),
      optionCards: [],
      discardedOptionCards: [],
    });

    await expect(call('togglePowerDown', { gameId: game._id })).resolves.toBe(GameLogic.ON);

    expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toHaveLength(9);
    expect(await Games.findOneAsync(game._id)).toEqual(game);
  });

  // The whole down-then-up round trip: damage taken while down locks a register out of
  // the deck, because the robot has no hand to lock a card from, and the deal that follows
  // the cancel is short by one card per damage token.
  it('deals only the cards the damage taken while down leaves, and keeps the locked register', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, deckSize: 84 });
    const player = await insertPlayer(game._id, {
      userId: user._id,
      powerState: GameLogic.OFF,
      damage: 0,
    });
    await insertCards(player._id, game._id, { handCards: [] });
    await Decks.insertAsync({
      gameId: game._id,
      cards: Array.from({ length: 84 }, (_, i) => i),
      optionCards: [],
      discardedOptionCards: [],
    });

    await (await Players.findOneAsync(player._id)).addDamageAsync(5);

    // 5 slots + 5 damage - a 9-card hand = one locked register, the last one. It is paid
    // for off the front of the deck; `dealCardsAsync` takes from the back.
    const afterDamage = await Players.findOneAsync(player._id);
    expect(afterDamage.damage).toBe(5);
    expect(afterDamage.lockedCnt()).toBe(1);
    expect((await Cards.findOneAsync({ playerId: player._id })).chosenCards).toEqual([
      -1, -1, -1, -1, 0,
    ]);

    await expect(call('togglePowerDown', { gameId: game._id })).resolves.toBe(GameLogic.ON);

    const cards = await Cards.findOneAsync({ playerId: player._id });
    expect(cards.handCards).toHaveLength(4); // 9 - 5 damage
    // The register the damage locked is still loaded, and the other four are open.
    expect(cards.chosenCards).toEqual([-1, -1, -1, -1, 0]);
    expect((await Players.findOneAsync(player._id)).damage).toBe(5);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toHaveLength(84 - 1 - 4);
  });

  // Two tabs of the same player, both showing the robot down: both calls read OFF before
  // either writes. One powers the robot up and deals; the other finds the change made. Two
  // deals would each take a hand off the deck, and the second hand would replace the first.
  it('deals one hand for two power-ups sent at the same time', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, deckSize: 84 });
    const player = await insertPlayer(game._id, { userId: user._id, powerState: GameLogic.OFF });
    await insertCards(player._id, game._id, { handCards: [] });
    await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
    const deal = vi.spyOn(CardLogic, 'dealCardsAsync');

    const states = await Promise.all([
      call('togglePowerDown', { gameId: game._id }),
      call('togglePowerDown', { gameId: game._id }),
    ]);

    expect(states).toEqual([GameLogic.ON, GameLogic.ON]);
    expect(deal).toHaveBeenCalledTimes(1);
    expect((await Players.findOneAsync(player._id)).powerState).toBe(GameLogic.ON);
    const hand = (await Cards.findOneAsync({ playerId: player._id })).handCards;
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    expect(hand).toHaveLength(9);
    expect(deck).toHaveLength(84 - 9);
    expect([...deck, ...hand].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 84 }, (_, i) => i)
    );
  });

  // The owner removes the robot while it powers up: the removal puts back the empty hand it
  // reads, and the deal's hand finds no row. Every card stays in the deck or a hand.
  it('loses no card when the owner removes the robot while it powers up', async () => {
    const owner = await loginAs();
    const game = await insertGame({
      gamePhase: GameState.PHASE.PROGRAM,
      deckSize: 84,
      userId: owner._id,
    });
    const ownerSeat = await insertPlayer(game._id, { userId: owner._id, name: 'olga' });
    await insertCards(ownerSeat._id, game._id, { userId: owner._id, handCards: [] });
    const user = await loginAs();
    const player = await insertPlayer(game._id, { userId: user._id, powerState: GameLogic.OFF });
    await insertCards(player._id, game._id, { userId: user._id, handCards: [] });
    await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
    const update = Cards.updateAsync.bind(Cards);
    vi.spyOn(Cards, 'updateAsync').mockImplementationOnce(async (...args) => {
      await loginAs(owner._id);
      await call('dismissPlayer', { gameId: game._id, userId: user._id });
      return await update(...args);
    });

    await call('togglePowerDown', { gameId: game._id });

    expect(await Players.findOneAsync(player._id)).toBeUndefined();
    const deck = (await Decks.findOneAsync({ gameId: game._id })).cards;
    const hands = (await Cards.find({ gameId: game._id }).fetchAsync()).flatMap((c) => c.handCards);
    expect([...deck, ...hands].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 84 }, (_, i) => i)
    );
  });

  it('deals nothing when a powered-up robot announces a power down', async () => {
    const user = await loginAs();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM, deckSize: 84 });
    const player = await insertPlayer(game._id, { userId: user._id, powerState: GameLogic.ON });
    await insertCards(player._id, game._id, { handCards: [] });
    await Decks.insertAsync({
      gameId: game._id,
      cards: Array.from({ length: 84 }, (_, i) => i),
      optionCards: [],
      discardedOptionCards: [],
    });

    await expect(call('togglePowerDown', { gameId: game._id })).resolves.toBe(GameLogic.DOWN);

    expect((await Cards.findOneAsync({ playerId: player._id })).handCards).toEqual([]);
  });

  it('refuses a caller who holds no robot in that game', async () => {
    await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.PROGRAM,
    });

    await expect(call('togglePowerDown', { gameId })).rejects.toMatchObject({ error: 404 });
  });

  // The button is only on screen while the player is programming, so these two are only
  // reachable by a hand-crafted call — which used to land, and be reverted by the next
  // segment replay.
  it('refuses a toggle once the play phase has started', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.PLAY,
    });
    const playerId = await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      powerState: GameLogic.ON,
    });

    await expect(call('togglePowerDown', { gameId })).rejects.toMatchObject({ error: 409 });
    expect((await Players.findOneAsync(playerId)).powerState).toBe(GameLogic.ON);
  });

  it('refuses a toggle once the player has submitted', async () => {
    const user = await loginAs();
    const gameId = await Games.insertAsync({
      boardName: 'default',
      gamePhase: GameState.PHASE.PROGRAM,
    });
    const playerId = await Players.insertAsync({
      gameId,
      userId: user._id,
      name: 'ben',
      powerState: GameLogic.ON,
      submitted: true,
    });

    await expect(call('togglePowerDown', { gameId })).rejects.toMatchObject({ error: 409 });
    expect((await Players.findOneAsync(playerId)).powerState).toBe(GameLogic.ON);
  });
});

describe('addMessage', () => {
  it('refuses an anonymous caller', async () => {
    logout();
    await expect(call('addMessage', { message: 'hi', gameId: 'g' })).rejects.toMatchObject({
      error: 401,
    });
    expect(await Chat.find().countAsync()).toBe(0);
  });

  it('stamps the message with the author and a submission time', async () => {
    const user = await loginAs({ profile: { name: 'Ben' } });

    await call('addMessage', { message: 'hello', gameId: 'g1' });

    const chat = await Chat.findOneAsync({ gameId: 'g1' });
    expect(chat).toMatchObject({ message: 'hello', gameId: 'g1', userId: user._id, author: 'Ben' });
    expect(chat.submitted).toBeTypeOf('number');
  });

  it('stores the message trimmed', async () => {
    await loginAs({ profile: { name: 'Ben' } });

    await call('addMessage', { message: '  hello  ', gameId: 'g1' });

    expect((await Chat.findOneAsync({ gameId: 'g1' })).message).toBe('hello');
  });

  // A script can skip the chat box, so the server holds the line itself.
  it('refuses an empty message, one of only spaces, and one over 500 characters', async () => {
    await loginAs({ profile: { name: 'Ben' } });
    const say = (message) => call('addMessage', { message, gameId: 'g1' });

    await expect(say('')).rejects.toMatchObject({
      error: 400,
      reason: 'Message cannot be empty.',
    });
    await expect(say('   ')).rejects.toMatchObject({ error: 400 });
    await expect(say('x'.repeat(501))).rejects.toMatchObject({
      error: 400,
      reason: 'Message must be at most 500 characters long.',
    });
    expect(await Chat.find().countAsync()).toBe(0);

    await say('x'.repeat(500));
    expect(await Chat.find().countAsync()).toBe(1);
  });

  describe("a finished game's chat", () => {
    const ended = (stopped) =>
      insertGame({ gamePhase: GameState.PHASE.ENDED, winner: 'Nobody', stopped });
    const say = (gameId) => call('addMessage', { message: 'gg', gameId });

    beforeEach(() => loginAs({ profile: { name: 'Ben' } }));

    it('stays open for the last words', async () => {
      const game = await ended(Date.now() - CHAT_GRACE_MS + 10_000);

      await say(game._id);

      expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(1);
    });

    it('closes once the grace is over', async () => {
      const game = await ended(Date.now() - CHAT_GRACE_MS);

      await expect(say(game._id)).rejects.toMatchObject({
        error: 403,
        reason: 'The chat for this game is closed.',
      });
      expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
    });

    it('counts as closed with no end time', async () => {
      const game = await ended(undefined);

      await expect(say(game._id)).rejects.toMatchObject({ error: 403 });
    });

    it('leaves a running game and the lobby open', async () => {
      const game = await insertGame();

      await say(game._id);
      await say('global');

      expect(await Chat.find().countAsync()).toBe(2);
    });
  });
});

describe('resendVerificationEmail', () => {
  it('refuses an address with no account', async () => {
    await expect(
      call('resendVerificationEmail', { email: 'nobody@example.com' })
    ).rejects.toMatchObject({
      error: 'user-not-found',
    });
  });

  it('refuses an already-verified address', async () => {
    await Meteor.users.insertAsync({
      _id: 'u1',
      emails: [{ address: 'done@example.com', verified: true }],
    });

    await expect(
      call('resendVerificationEmail', { email: 'done@example.com' })
    ).rejects.toMatchObject({
      error: 'already-verified',
    });
  });

  it('sends to an unverified address', async () => {
    await Meteor.users.insertAsync({
      _id: 'u2',
      emails: [{ address: 'pending@example.com', verified: false }],
    });
    const send = vi.spyOn(Accounts, 'sendVerificationEmail').mockImplementation(() => {});

    await call('resendVerificationEmail', { email: 'pending@example.com' });

    expect(send).toHaveBeenCalledWith('u2');
  });
});

describe('isEmailAvailable', () => {
  it('is true in development even without MAIL_URL, false in production without it', async () => {
    const previous = process.env.MAIL_URL;
    delete process.env.MAIL_URL;
    try {
      await expect(call('isEmailAvailable')).resolves.toBe(true);

      Meteor.isDevelopment = false;
      await expect(call('isEmailAvailable')).resolves.toBe(false);

      process.env.MAIL_URL = 'smtp://localhost';
      await expect(call('isEmailAvailable')).resolves.toBe(true);
    } finally {
      Meteor.isDevelopment = true;
      if (previous === undefined) delete process.env.MAIL_URL;
      else process.env.MAIL_URL = previous;
    }
  });
});
