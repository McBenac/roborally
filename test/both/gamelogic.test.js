import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakeCollections } from '../setup.js';
import { insertGame, insertPlayer, insertCards, insertDeck } from '../helpers/fixtures.js';
import { GameLogic } from '../../both/gamelogic.ts';
import { Board } from '../../both/board.ts';
import { Tile } from '../../both/tile.ts';
import { BoardBox } from '../../both/board_box.ts';
import { Games } from '../../collections/games.ts';
import { Players } from '../../collections/players.ts';
import { Cards } from '../../collections/cards.ts';
import { Decks } from '../../collections/deck.ts';
import { Chat } from '../../collections/chat.ts';

// GameLogic always reaches the board through `player.boardAsync() -> game.board() ->
// BoardBox.getBoard(boardName)`. Stubbing BoardBox.getBoard lets every test build an
// exact, minimal board with `new Board(...)` + direct tile mutation, independent of
// the real catalog — mocking the thin collection touchpoints is the seam for
// exercising GameLogic.
function stubBoard(width = 6, height = 6) {
  const board = new Board('gamelogic-test', 1, 8, width, height);
  vi.spyOn(BoardBox, 'getBoard').mockReturnValue(board);
  return board;
}

// 8-player-deck card ids for the seven card types (see cardlogic_pure.test.js).
const CARD = {
  U_TURN: 0,
  TURN_RIGHT: 6,
  TURN_LEFT: 24,
  STEP_BACKWARD: 42,
  STEP_FORWARD: 48,
  STEP_FORWARD_2: 66,
  STEP_FORWARD_3: 78,
};

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('playCard: turning (position 0 — no movement)', () => {
  it('rotates in place and persists, without moving', async () => {
    stubBoard();
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 2 },
    });

    await GameLogic.playCard(player, CARD.U_TURN);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.direction).toBe(GameLogic.DOWN); // UP + 180
    expect(doc.position).toEqual({ x: 2, y: 2 });
  });

  it('turn-right/turn-left rotate by +-90 degrees', async () => {
    stubBoard();
    const game = await insertGame();
    const right = await insertPlayer(game._id, { direction: GameLogic.UP });
    const left = await insertPlayer(game._id, { direction: GameLogic.UP });

    await GameLogic.playCard(right, CARD.TURN_RIGHT);
    await GameLogic.playCard(left, CARD.TURN_LEFT);

    expect((await Players.findOneAsync(right._id)).direction).toBe(GameLogic.RIGHT);
    expect((await Players.findOneAsync(left._id)).direction).toBe(GameLogic.LEFT);
  });

  it('does nothing for a player who needs to respawn', async () => {
    stubBoard();
    const game = await insertGame();
    const player = await insertPlayer(game._id, { needsRespawn: true, direction: GameLogic.UP });

    await GameLogic.playCard(player, CARD.U_TURN);

    expect((await Players.findOneAsync(player._id)).direction).toBe(GameLogic.UP); // unchanged
  });
});

describe('playCard: straight-line movement', () => {
  it('moves forward by the number of steps on the card', async () => {
    stubBoard();
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
    });

    await GameLogic.playCard(player, CARD.STEP_FORWARD_2);

    expect((await Players.findOneAsync(player._id)).position).toEqual({ x: 3, y: 1 });
  });

  it('step-backward moves opposite the facing direction without rotating', async () => {
    stubBoard();
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 3, y: 1 },
    });

    await GameLogic.playCard(player, CARD.STEP_BACKWARD);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.position).toEqual({ x: 2, y: 1 });
    expect(doc.direction).toBe(GameLogic.RIGHT);
  });

  it('a wall stops movement dead — no partial step, no DB write', async () => {
    const board = stubBoard();
    board.getTile(1, 1).addWall(GameLogic.RIGHT);
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
    });

    await GameLogic.playCard(player, CARD.STEP_FORWARD);

    expect((await Players.findOneAsync(player._id)).position).toEqual({ x: 1, y: 1 });
  });
});

describe('playCard: pushing', () => {
  it('pushes a robot ahead of it by the same step', async () => {
    stubBoard();
    const game = await insertGame();
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
    });
    const pushed = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 1 },
    });

    await GameLogic.playCard(mover, CARD.STEP_FORWARD);

    expect((await Players.findOneAsync(mover._id)).position).toEqual({ x: 2, y: 1 });
    expect((await Players.findOneAsync(pushed._id)).position).toEqual({ x: 3, y: 1 });
  });

  it('a blocked pushed robot blocks the pusher too (the whole chain fails together)', async () => {
    const board = stubBoard();
    board.getTile(2, 1).addWall(GameLogic.RIGHT); // pushed robot can't continue right
    const game = await insertGame();
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
    });
    const pushed = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 1 },
    });

    await GameLogic.playCard(mover, CARD.STEP_FORWARD);

    expect((await Players.findOneAsync(mover._id)).position).toEqual({ x: 1, y: 1 });
    expect((await Players.findOneAsync(pushed._id)).position).toEqual({ x: 2, y: 1 });
  });

  it('ramming_gear damages the pushed robot as it is pushed', async () => {
    stubBoard();
    const game = await insertGame();
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
      optionCards: { ramming_gear: true },
    });
    const pushed = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 1 },
      damage: 0,
    });

    await GameLogic.playCard(mover, CARD.STEP_FORWARD);

    expect((await Players.findOneAsync(pushed._id)).damage).toBe(1);
  });

  // The card: "Whenever your robot pushes or bumps into another robot, that robot receives
  // 10% damage." A robot that cannot be pushed is still bumped into.
  it('ramming_gear damages a robot that a wall keeps from being pushed', async () => {
    const board = stubBoard();
    board.getTile(2, 1).addWall(GameLogic.RIGHT);
    const game = await insertGame();
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
      optionCards: { ramming_gear: true },
    });
    const blocked = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 1 },
      damage: 0,
    });

    await GameLogic.playCard(mover, CARD.STEP_FORWARD);

    expect((await Players.findOneAsync(mover._id)).position).toEqual({ x: 1, y: 1 });
    const doc = await Players.findOneAsync(blocked._id);
    expect(doc.position).toEqual({ x: 2, y: 1 });
    expect(doc.damage).toBe(1);
  });

  it('ramming_gear destroys a blocked robot that the bump takes to ten damage', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(2, 1).addWall(GameLogic.RIGHT);
    const game = await insertGame();
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 1, y: 1 },
      optionCards: { ramming_gear: true },
    });
    const blocked = await insertPlayer(game._id, {
      direction: GameLogic.UP,
      position: { x: 2, y: 1 },
      damage: 9,
      lives: 3,
    });
    await insertCards(blocked._id, game._id);
    await insertDeck(game._id, { cards: [1, 2, 3] });

    const cardPromise = GameLogic.playCard(mover, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000); // clears the 1s removePlayerWithDelay pause
    await cardPromise;

    const doc = await Players.findOneAsync(blocked._id);
    expect(doc.needsRespawn).toBe(true);
    expect(doc.lives).toBe(2);
    expect(doc.damage).toBe(2);
    vi.useRealTimers();
  });
});

// removePlayerWithDelay parks a destroyed robot one row under the board (y = board.height)
// with needsRespawn set, and only a respawn clears the flag — an eliminated robot keeps it
// for the rest of the game. isPlayerOnTile skips flagged robots and a robot laser walks only
// on-board tiles, so a parked robot is never pushed, never blocks, and is never shot. The
// board draws that row as the scrapyard; these two tests pin that it stays out of play.
describe('a parked robot is not in play', () => {
  it('stepping onto the parking row pushes nobody there and the mover falls', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    const game = await insertGame();
    const parked = await insertPlayer(game._id, {
      position: { x: 2, y: board.height },
      lives: 0,
      needsRespawn: true,
    });
    const mover = await insertPlayer(game._id, {
      direction: GameLogic.DOWN,
      position: { x: 2, y: board.height - 1 },
      lives: 3,
    });
    await insertCards(mover._id, game._id, { handCards: [11, 12] });
    await insertDeck(game._id, { cards: [1, 2, 3] });

    const cardPromise = GameLogic.playCard(mover, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000); // clears the 1s removePlayerWithDelay pause
    await cardPromise;

    expect((await Players.findOneAsync(parked._id)).position).toEqual({ x: 2, y: board.height });
    const fallen = await Players.findOneAsync(mover._id);
    expect(fallen.lives).toBe(2);
    expect(fallen.needsRespawn).toBe(true);
    expect(fallen.position).toEqual({ x: board.width - 1, y: board.height });
    vi.useRealTimers();
  });

  it('a robot laser stops at the board edge and never reaches a parked robot', async () => {
    const board = stubBoard();
    const game = await insertGame();
    const shooter = await insertPlayer(game._id, {
      position: { x: 2, y: board.height - 1 },
      direction: GameLogic.DOWN,
    });
    const parked = await insertPlayer(game._id, {
      position: { x: 2, y: board.height },
      lives: 0,
      needsRespawn: true,
      damage: 0,
    });
    void shooter;

    await GameLogic.executeLasers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(parked._id)).damage).toBe(0);
  });
});

describe('playCard: falling off the board / into a void', () => {
  // The death path used to read the game, push onto its queue and write the whole
  // document back — silently undoing every field another writer had set since the read,
  // `step` included. The queue append is now a $push and nothing else on the game moves.
  it('queues the dead robot with a $push and leaves the rest of the game document alone', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame({ step: 5, announceCard: { cardId: CARD.STEP_FORWARD } });
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
    });
    await insertCards(player._id, game._id, { handCards: [11, 12] });
    await insertDeck(game._id, { cards: [1, 2, 3] });
    const gameWrites = vi.spyOn(Games, 'updateAsync');

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000);
    await cardPromise;

    expect(gameWrites.mock.calls).toEqual([
      [game._id, { $push: { waitingForRespawn: player._id } }],
    ]);
    expect(await Games.findOneAsync(game._id)).toMatchObject({
      step: 5,
      announceCard: { cardId: CARD.STEP_FORWARD },
      waitingForRespawn: [player._id],
    });
    vi.useRealTimers();
  });

  it('walking into a void kills the robot: loses a life, parks off-board, returns hand cards to the deck', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
      lives: 3,
      damage: 4,
    });
    await insertCards(player._id, game._id, { handCards: [11, 12] });
    await insertDeck(game._id, { cards: [1, 2, 3] });

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000); // clears the 1s removePlayerWithDelay pause
    await cardPromise;

    const doc = await Players.findOneAsync(player._id);
    expect(doc.lives).toBe(2);
    expect(doc.damage).toBe(2); // reset to 2 on death (no superior_archive option)
    expect(doc.needsRespawn).toBe(true);
    expect(doc.position).toEqual({ x: board.width - 1, y: board.height }); // parked, lives > 0
    expect(doc.direction).toBe(GameLogic.UP);

    const gameDoc = await Games.findOneAsync(game._id);
    expect(gameDoc.waitingForRespawn).toContain(player._id);

    const chat = await Chat.find({ gameId: game._id }).fetchAsync();
    expect(chat.some((m) => m.message.includes('died!'))).toBe(true);

    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(cardsDoc.handCards).toEqual([]);
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect([...deckDoc.cards].sort((a, b) => a - b)).toEqual([1, 2, 3, 11, 12]);

    vi.useRealTimers();
  });

  it("death sends the robot's option cards to the discard pile, announced in chat", async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
      optionCards: { extra_memory: true },
    });
    await insertCards(player._id, game._id, { handCards: [] });
    await insertDeck(game._id, { cards: [] });

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000);
    await cardPromise;

    expect((await Players.findOneAsync(player._id)).optionCards).toEqual({});
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.discardedOptionCards).toEqual(['extra_memory']);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('bot discarded option card Extra Memory');
    vi.useRealTimers();
  });

  it('the superior_archive option skips the damage-2 reset on death', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
      optionCards: { superior_archive: true },
    });
    await insertCards(player._id, game._id, { handCards: [] });
    await insertDeck(game._id, { cards: [] });
    void board;

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000);
    await cardPromise;

    expect((await Players.findOneAsync(player._id)).damage).toBe(0);
    vi.useRealTimers();
  });

  it('a permanently eliminated robot (0 lives left) parks along the bottom-left instead of the bottom-right', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
      lives: 1, // this death brings lives to 0
    });
    await insertCards(player._id, game._id, { handCards: [] });
    await insertDeck(game._id, { cards: [] });

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000);
    await cardPromise;

    const doc = await Players.findOneAsync(player._id);
    expect(doc.lives).toBe(0);
    expect(doc.position).toEqual({ x: 0, y: board.height }); // first eliminated -> column 0
    const gameDoc = await Games.findOneAsync(game._id);
    // out-of-lives players are never queued to respawn
    expect(gameDoc.waitingForRespawn).not.toContain(player._id);
  });
});

describe('the waiting line on the parking row', () => {
  const waiting = (game, x, board, extra = {}) =>
    insertPlayer(game._id, {
      position: { x, y: board.height },
      lives: 2,
      needsRespawn: true,
      ...extra,
    });

  it('a second robot waiting to re-enter parks left of the first', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame();
    const first = await waiting(game, board.width - 1, board);
    const second = await insertPlayer(game._id, {
      direction: GameLogic.RIGHT,
      position: { x: 2, y: 1 },
      lives: 3,
    });
    await insertCards(second._id, game._id, { handCards: [] });
    await insertDeck(game._id, { cards: [] });

    const cardPromise = GameLogic.playCard(second, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000);
    await cardPromise;

    expect((await Players.findOneAsync(first._id)).position).toEqual({
      x: board.width - 1,
      y: board.height,
    });
    expect((await Players.findOneAsync(second._id)).position).toEqual({
      x: board.width - 2,
      y: board.height,
    });
    vi.useRealTimers();
  });

  it('re-entering slides the rest of the line right, so the next robot is far right', async () => {
    const board = stubBoard();
    const game = await insertGame();
    const next = await waiting(game, board.width - 1, board);
    const second = await waiting(game, board.width - 2, board);
    const third = await waiting(game, board.width - 3, board);

    await GameLogic.respawnPlayerAtPosAsync(await Players.findOneAsync(next._id), 1, 1);

    expect((await Players.findOneAsync(next._id)).position).toEqual({ x: 1, y: 1 });
    expect((await Players.findOneAsync(second._id)).position).toEqual({
      x: board.width - 1,
      y: board.height,
    });
    expect((await Players.findOneAsync(third._id)).position).toEqual({
      x: board.width - 2,
      y: board.height,
    });
  });

  // A recovery sweep re-runs the respawn step; a packed line must read back unchanged.
  it('re-running the re-entry over a packed line writes nothing', async () => {
    const board = stubBoard();
    const game = await insertGame();
    const next = await waiting(game, board.width - 1, board);
    const second = await waiting(game, board.width - 2, board);
    await GameLogic.respawnPlayerAtPosAsync(await Players.findOneAsync(next._id), 1, 1);
    const writes = vi.spyOn(Players, 'updateAsync');

    await GameLogic.respawnPlayerAtPosAsync(await Players.findOneAsync(next._id), 1, 1);

    expect(writes.mock.calls.map(([id]) => id)).toEqual([next._id]);
    expect((await Players.findOneAsync(second._id)).position).toEqual({
      x: board.width - 1,
      y: board.height,
    });
  });
});

describe('executeRollers', () => {
  it('moves a robot one tile in the roller direction and applies its rotate', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.ROLLER;
    board.getTile(1, 1).move = { x: 1, y: 0 };
    board.getTile(1, 1).rotate = 1;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      direction: GameLogic.UP,
    });

    await GameLogic.executeRollers([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.position).toEqual({ x: 2, y: 1 });
    expect(doc.direction).toBe(GameLogic.RIGHT); // rotated +1 from UP
  });

  it('cancels two roller moves that would land on the same tile (both stay put)', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.ROLLER;
    board.getTile(1, 1).move = { x: 1, y: 0 }; // -> (2,1)
    board.getTile(3, 1).type = Tile.ROLLER;
    board.getTile(3, 1).move = { x: -1, y: 0 }; // -> (2,1), same target
    const game = await insertGame();
    const a = await insertPlayer(game._id, { position: { x: 1, y: 1 } });
    const b = await insertPlayer(game._id, { position: { x: 3, y: 1 } });

    await GameLogic.executeRollers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(a._id)).position).toEqual({ x: 1, y: 1 });
    expect((await Players.findOneAsync(b._id)).position).toEqual({ x: 3, y: 1 });
  });

  it('a stationary robot blocks a roller move that would land on it', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.ROLLER;
    board.getTile(1, 1).move = { x: 1, y: 0 }; // -> (2,1)
    void board;
    const game = await insertGame();
    const moving = await insertPlayer(game._id, { position: { x: 1, y: 1 } });
    const stationary = await insertPlayer(game._id, { position: { x: 2, y: 1 } }); // not on a roller

    await GameLogic.executeRollers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(moving._id)).position).toEqual({ x: 1, y: 1 });
    expect((await Players.findOneAsync(stationary._id)).position).toEqual({ x: 2, y: 1 });
  });

  it('executeExpressRollers only moves speed-2 rollers', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.ROLLER;
    board.getTile(1, 1).move = { x: 1, y: 0 };
    board.getTile(1, 1).speed = 1; // NOT express
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 } });

    await GameLogic.executeExpressRollers([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).position).toEqual({ x: 1, y: 1 });
  });
});

describe('executeGears', () => {
  it('rotates a robot standing on a gear tile by the tile rotate amount', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.GEAR;
    board.getTile(1, 1).rotate = -1;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      direction: GameLogic.UP,
    });

    await GameLogic.executeGears([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).direction).toBe(GameLogic.LEFT);
  });

  it('leaves a robot off a gear tile untouched', async () => {
    stubBoard();
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      direction: GameLogic.UP,
    });

    await GameLogic.executeGears([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).direction).toBe(GameLogic.UP);
  });
});

describe('executePushers', () => {
  it('only activates a pusher matching the play phase count parity, and pushes players in its direction', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.PUSHER;
    board.getTile(1, 1).pusher_type = 1; // 'odd'
    board.getTile(1, 1).move = { x: 0, y: 1 };
    void board;
    const oddGame = await insertGame({ playPhaseCount: 1 }); // 1 % 2 === 1 -> matches 'odd'
    const onOddPhase = await insertPlayer(oddGame._id, { position: { x: 1, y: 1 } });

    await GameLogic.executePushers(await Players.find({ gameId: oddGame._id }).fetchAsync());

    expect((await Players.findOneAsync(onOddPhase._id)).position).toEqual({ x: 1, y: 2 });
  });

  it('does not activate on the non-matching phase count parity', async () => {
    const board = stubBoard();
    board.getTile(1, 1).type = Tile.PUSHER;
    board.getTile(1, 1).pusher_type = 1; // 'odd'
    board.getTile(1, 1).move = { x: 0, y: 1 };
    void board;
    const evenGame = await insertGame({ playPhaseCount: 2 }); // 2 % 2 === 0 -> does not match 'odd'
    const onEvenPhase = await insertPlayer(evenGame._id, { position: { x: 1, y: 1 } });

    await GameLogic.executePushers(await Players.find({ gameId: evenGame._id }).fetchAsync());

    expect((await Players.findOneAsync(onEvenPhase._id)).position).toEqual({ x: 1, y: 1 });
  });
});

describe('executeLasers', () => {
  it('applies floor-laser damage to a robot standing on a damaging tile', async () => {
    const board = stubBoard();
    board.addLaser(1, 1, 'd', 1);
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 0 });

    await GameLogic.executeLasers([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).damage).toBe(1);
  });

  it('shoots the nearest robot in the facing direction with a clear line of sight', async () => {
    stubBoard();
    const game = await insertGame();
    const shooter = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.RIGHT,
    });
    const victim = await insertPlayer(game._id, { position: { x: 3, y: 0 }, damage: 0 });
    void shooter;

    await GameLogic.executeLasers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(victim._id)).damage).toBe(1);
  });

  it('a wall blocks the laser beam', async () => {
    const board = stubBoard();
    board.getTile(1, 0).addWall(GameLogic.RIGHT);
    void board;
    const game = await insertGame();
    const shooter = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.RIGHT,
    });
    const victim = await insertPlayer(game._id, { position: { x: 3, y: 0 }, damage: 0 });
    void shooter;

    await GameLogic.executeLasers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(victim._id)).damage).toBe(0);
  });

  it('rear-firing_laser also shoots a second victim directly behind the robot', async () => {
    stubBoard();
    const game = await insertGame();
    const shooter = await insertPlayer(game._id, {
      position: { x: 2, y: 0 },
      direction: GameLogic.RIGHT,
      optionCards: { 'rear-firing_laser': true },
    });
    void shooter;
    const front = await insertPlayer(game._id, { position: { x: 4, y: 0 }, damage: 0 });
    const behind = await insertPlayer(game._id, { position: { x: 0, y: 0 }, damage: 0 });

    await GameLogic.executeLasers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(front._id)).damage).toBe(1);
    expect((await Players.findOneAsync(behind._id)).damage).toBe(1);
  });

  it('a powered-down robot never fires its laser', async () => {
    stubBoard();
    const game = await insertGame();
    const poweredDown = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.RIGHT,
      powerState: GameLogic.OFF,
    });
    const inLineOfFire = await insertPlayer(game._id, { position: { x: 3, y: 0 }, damage: 0 });
    void poweredDown;

    await GameLogic.executeLasers(await Players.find({ gameId: game._id }).fetchAsync());

    expect((await Players.findOneAsync(inLineOfFire._id)).damage).toBe(0);
  });

  // The card: "Absorbs the next 30% damage", three points on the scale of ten. A coat with
  // one point left takes one of a double laser's two and the robot takes the other.
  it('an ablative coat with one point left lets the rest of a double laser through', async () => {
    const board = stubBoard();
    board.addDoubleLaser(1, 1, 'd', 1);
    const game = await insertGame();
    await insertDeck(game._id);
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      damage: 0,
      optionCards: { ablative_coat: true },
      ablativeCoat: 2,
    });

    await GameLogic.executeLasers([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.damage).toBe(1);
    expect(doc.optionCards).toEqual({});
    expect(doc.ablativeCoat).toBeNull();
  });

  it('a robot destroyed while wearing a coat loses the points it had soaked with the card', async () => {
    vi.useFakeTimers();
    const board = stubBoard();
    board.getTile(3, 1).type = Tile.VOID;
    const game = await insertGame();
    await insertDeck(game._id);
    const player = await insertPlayer(game._id, {
      position: { x: 2, y: 1 },
      direction: GameLogic.RIGHT,
      optionCards: { ablative_coat: true },
      ablativeCoat: 2,
    });
    await insertCards(player._id, game._id);

    const cardPromise = GameLogic.playCard(player, CARD.STEP_FORWARD);
    await vi.advanceTimersByTimeAsync(2000); // clears the 1s removePlayerWithDelay pause
    await cardPromise;

    const doc = await Players.findOneAsync(player._id);
    expect(doc.needsRespawn).toBe(true);
    expect(doc.optionCards).toEqual({});
    expect(doc.ablativeCoat).toBeNull();
    vi.useRealTimers();
  });
});

// A board laser is traced from its first square and stops at the first wall or robot.
describe('executeLasers: board lasers', () => {
  const fire = async (gameId) => {
    await GameLogic.executeLasers(await Players.find({ gameId }).fetchAsync());
  };

  it('a board laser hits only the first robot in its beam', async () => {
    const board = stubBoard();
    board.addDoubleLaser(1, 1, 'd', 3);
    const game = await insertGame();
    const first = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      direction: GameLogic.LEFT,
    });
    const second = await insertPlayer(game._id, {
      position: { x: 1, y: 2 },
      direction: GameLogic.LEFT,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(first._id)).damage).toBe(2);
    expect((await Players.findOneAsync(second._id)).damage).toBe(0);
  });

  it('a wall across a board laser keeps the robot behind it out of the beam', async () => {
    const board = stubBoard();
    board.addLaser(1, 0, 'd', 3);
    board.getTile(1, 1).addWall(GameLogic.DOWN);
    const game = await insertGame();
    const behind = await insertPlayer(game._id, {
      position: { x: 1, y: 2 },
      direction: GameLogic.LEFT,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(behind._id)).damage).toBe(0);
  });

  it('two board lasers crossing on a robot both hit it', async () => {
    const board = stubBoard();
    board.addLaser(0, 2, 'r', 3);
    board.addLaser(1, 0, 'd', 3);
    const game = await insertGame();
    const crossed = await insertPlayer(game._id, {
      position: { x: 1, y: 2 },
      direction: GameLogic.UP,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(crossed._id)).damage).toBe(2);
  });
});

// Every laser in a register fires at once, against the robots as they stand: a beam stops
// at the first wall or robot, a robot destroyed in the phase still fires and still blocks,
// and each robot takes the sum of its hits in one go, with the death check last.
describe('executeLasers: one simultaneous volley', () => {
  const fire = async (gameId) => {
    vi.useFakeTimers();
    const volley = GameLogic.executeLasers(await Players.find({ gameId }).fetchAsync());
    await vi.advanceTimersByTimeAsync(5000); // clears the 1s pause after a death
    await volley;
    vi.useRealTimers();
  };
  const chat = async () => (await Chat.find({}).fetchAsync()).map((line) => line.message);

  // A on (0,0) faces right, B on (2,0) faces left with 9 damage on a board laser, C on
  // (4,0) faces up. Whoever is first in the list, A hits B, B (destroyed by the volley)
  // still hits A, B shields C, and B re-enters with the usual 2 damage.
  it.each([
    ['A first', ['A', 'B', 'C']],
    ['B first', ['B', 'A', 'C']],
  ])('gives the same result whatever the player order (%s)', async (_label, order) => {
    const board = stubBoard();
    board.addLaser(2, 0, 'd', 1);
    const game = await insertGame();
    await insertDeck(game._id);
    const docs = {
      A: { name: 'A', position: { x: 0, y: 0 }, direction: GameLogic.RIGHT },
      B: { name: 'B', position: { x: 2, y: 0 }, direction: GameLogic.LEFT, damage: 9 },
      C: { name: 'C', position: { x: 4, y: 0 }, direction: GameLogic.UP },
    };
    const ids = {};
    for (const name of order) {
      const player = await insertPlayer(game._id, docs[name]);
      await insertCards(player._id, game._id);
      ids[name] = player._id;
    }

    await fire(game._id);

    const a = await Players.findOneAsync(ids.A);
    const b = await Players.findOneAsync(ids.B);
    const c = await Players.findOneAsync(ids.C);
    expect(a.damage).toBe(1);
    // A is hit and saved whole after it fired: its beam survives the save.
    expect(a.shots).toEqual([{ direction: GameLogic.RIGHT, distance: 2 }]);
    expect(b.needsRespawn).toBe(true);
    expect(b.lives).toBe(2);
    expect(b.damage).toBe(2);
    expect(c.damage).toBe(0);
  });

  it('a rear-firing laser fires a second beam, and each beam is published', async () => {
    stubBoard();
    const game = await insertGame();
    const shooter = await insertPlayer(game._id, {
      position: { x: 3, y: 0 },
      direction: GameLogic.RIGHT,
      optionCards: { 'rear-firing_laser': true },
    });
    const front = await insertPlayer(game._id, {
      position: { x: 4, y: 0 },
      direction: GameLogic.UP,
    });
    const behind = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.UP,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(shooter._id)).shots).toEqual([
      { direction: GameLogic.RIGHT, distance: 1 },
      { direction: GameLogic.LEFT, distance: 3 },
    ]);
    expect((await Players.findOneAsync(front._id)).damage).toBe(1);
    expect((await Players.findOneAsync(behind._id)).damage).toBe(1);
  });

  // Double-Barreled and High-Power modify the main laser; the rear laser is a second weapon
  // with one shot that stops at the first wall or robot.
  it('a double-barreled laser fires two shots forward and the rear laser one', async () => {
    stubBoard();
    const game = await insertGame();
    await insertPlayer(game._id, {
      position: { x: 2, y: 0 },
      direction: GameLogic.RIGHT,
      optionCards: { 'rear-firing_laser': true, 'double-barreled_laser': true },
    });
    const front = await insertPlayer(game._id, {
      position: { x: 4, y: 0 },
      direction: GameLogic.UP,
    });
    const behind = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.UP,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(front._id)).damage).toBe(2);
    expect((await Players.findOneAsync(behind._id)).damage).toBe(1);
  });

  it('a high-power laser shoots through a wall forward, but the rear laser stops at one', async () => {
    const board = stubBoard();
    board.getTile(3, 0).addWall(GameLogic.RIGHT);
    board.getTile(1, 0).addWall(GameLogic.RIGHT);
    const game = await insertGame();
    await insertPlayer(game._id, {
      position: { x: 2, y: 0 },
      direction: GameLogic.RIGHT,
      optionCards: { 'rear-firing_laser': true, 'high-power_laser': true },
    });
    const front = await insertPlayer(game._id, {
      position: { x: 4, y: 0 },
      direction: GameLogic.UP,
    });
    const behind = await insertPlayer(game._id, {
      position: { x: 0, y: 0 },
      direction: GameLogic.UP,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(front._id)).damage).toBe(1);
    expect((await Players.findOneAsync(behind._id)).damage).toBe(0);
  });

  it('reports the damage a double-barreled laser actually leaves', async () => {
    stubBoard();
    const game = await insertGame();
    await insertPlayer(game._id, {
      name: 'S',
      position: { x: 0, y: 0 },
      direction: GameLogic.RIGHT,
      optionCards: { 'double-barreled_laser': true },
    });
    const victim = await insertPlayer(game._id, {
      name: 'V',
      position: { x: 2, y: 0 },
      direction: GameLogic.UP,
      damage: 2,
    });

    await fire(game._id);

    expect((await Players.findOneAsync(victim._id)).damage).toBe(4);
    expect((await chat()).filter((line) => line.startsWith('V '))).toEqual([
      'V was shot by S, total damage: 4',
    ]);
  });

  it('writes one line per robot hit, with every source and the total after them all', async () => {
    const board = stubBoard();
    board.addLaser(2, 0, 'd', 1);
    const game = await insertGame();
    await insertPlayer(game._id, {
      name: 'L',
      position: { x: 0, y: 0 },
      direction: GameLogic.RIGHT,
    });
    await insertPlayer(game._id, {
      name: 'R',
      position: { x: 4, y: 0 },
      direction: GameLogic.LEFT,
    });
    await insertPlayer(game._id, {
      name: 'V',
      position: { x: 2, y: 0 },
      direction: GameLogic.UP,
    });

    await fire(game._id);

    expect((await chat()).filter((line) => line.startsWith('V '))).toEqual([
      'V was hit by a laser and shot by L and R, total damage: 3',
    ]);
  });
});

// Rules.pdf p.8 ("Repairs & Upgrades"): every repair space discards 1 Damage token,
// and a wrench/hammer (option) space also draws an Option card. Checkpoint flags count
// as single repair sites — setup places a number sticker and a single wrench on each
// flag. (Until 2026-08-21 a plain repair tile healed 3; that was the Milestone 3
// characterization, now fixed to the rule.)
describe('executeRepairs', () => {
  it('a plain repair tile heals 1 damage', async () => {
    const board = stubBoard();
    board.getTile(1, 1).repair = true;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 5 });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).damage).toBe(4);
  });

  it('never heals below 0 damage', async () => {
    const board = stubBoard();
    board.getTile(1, 1).repair = true;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 0 });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).damage).toBe(0);
  });

  it('a checkpoint tile heals 1 damage (its flag carries a single wrench), and only once despite also carrying `.repair`', async () => {
    const board = stubBoard();
    board.getTile(1, 1).addCheckpoint(1); // sets checkpoint=1 AND repair=true
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 5 });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    expect((await Players.findOneAsync(player._id)).damage).toBe(4); // -1 once, not -2
  });

  // Rules.pdf p.9: repairs land before the power-up decision, so a robot still powered
  // down gets neither the heal nor the option card.
  it('a powered-down robot on an option tile is neither healed nor given a card', async () => {
    const board = stubBoard();
    board.getTile(1, 1).option = true;
    board.getTile(1, 1).repair = true;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      damage: 5,
      powerState: GameLogic.OFF,
      optionCards: {},
    });
    await insertDeck(game._id, { optionCards: ['rear-firing_laser'] });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.damage).toBe(5);
    expect(doc.optionCards['rear-firing_laser']).toBeUndefined();
    expect((await Decks.findOneAsync({ gameId: game._id })).optionCards).toEqual([
      'rear-firing_laser',
    ]);
  });

  it('an option tile draws a card and heals 1, taking priority over its own `.repair` flag', async () => {
    const board = stubBoard();
    board.getTile(1, 1).option = true;
    board.getTile(1, 1).repair = true; // setOption always sets both
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      position: { x: 1, y: 1 },
      damage: 5,
      optionCards: {},
    });
    await insertDeck(game._id, { optionCards: ['rear-firing_laser'] });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.damage).toBe(4); // -1 once, not -2
    expect(doc.optionCards['rear-firing_laser']).toBe(true);
    // The draw happens inside the repairs phase with no other visual, so it must
    // announce itself (with the card's display title) in chat.
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toContain('bot drew option card Rear-firing Laser');
  });

  it('recycles the shuffled discard pile into the option draw pile when it runs dry', async () => {
    const board = stubBoard();
    board.getTile(1, 1).option = true;
    board.getTile(1, 1).repair = true;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 0 });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: ['rear-firing_laser'] });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.optionCards['rear-firing_laser']).toBe(true);
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.optionCards).toEqual([]); // the recycled pile's only card was drawn
    expect(deckDoc.discardedOptionCards).toEqual([]); // moved out, not copied
  });

  it('draws nothing when both option piles are empty (the tile still heals)', async () => {
    const board = stubBoard();
    board.getTile(1, 1).option = true;
    board.getTile(1, 1).repair = true;
    void board;
    const game = await insertGame();
    const player = await insertPlayer(game._id, { position: { x: 1, y: 1 }, damage: 5 });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await GameLogic.executeRepairs([await Players.findOneAsync(player._id)]);

    const doc = await Players.findOneAsync(player._id);
    expect(doc.optionCards).toEqual({});
    expect(doc.damage).toBe(4);
    // no draw happened, so nothing to announce
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
    const deckDoc = await Decks.findOneAsync({ gameId: game._id });
    expect(deckDoc.optionCards).toEqual([]);
  });
});
