// The property behind resumable turns: kill the server at ANY write inside a turn — before
// the write landed or just after — and the `Recover stalled turns` sweep brings the game to
// the same end state an uninterrupted turn reaches. Every write index is tried, on both
// sides, for two turns: one that runs through play, repairs and the deal into the next
// program phase, and one where a robot dies and the turn ends waiting on its owner. A
// third, the first again in a timed game, is tried at every write of its deal, which is
// where it starts the programming clock.
//
// One crash point ends somewhere else on purpose: after the last write of the turn with a
// death. That write puts the dead robot's options on the table and starts its respawn clock;
// the timeout died with the server, and the sweep comes a minute later, so it gives the
// answer the player did not.
//
// Recovery goes through the sweep (server/resume.ts), not GameState.resumeAsync directly,
// so the sweep's own decisions are under the property too: a crash before the PLAY write
// leaves a program phase where everyone has submitted, which only the sweep's PROGRAM
// path picks up, and a crash inside the respawn phase needs its phase logic.
//
// Budget: the whole file must stay well under the ~5 s the plan allows the suite to grow
// by. It exercises every write index at full resolution; if that ever stops fitting, thin
// the indices here and say so in this comment — never silently. Thinned once: the timed
// turn is the full turn, write for write, until the claim that ends its deal, and nothing
// before the deal reads the option. Its play segment at full resolution took the file from
// 2.2 s to 4 s, so its crash points start at the DEAL claim.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crashAtWrite, resetFakeCollections, SimulatedCrash, writeCount } from '../setup.js';
import { insertCards, insertDeck, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { stubBoard } from '../helpers/board.js';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState, setBuildHighscores, setInBootGrace } from '../../both/gamestate.ts';
import { Tile } from '../../both/tile.ts';
import { Cards } from '../../collections/cards.ts';
import { Decks } from '../../collections/deck.ts';
import { Games } from '../../collections/games.ts';
import { JoinRequests, joinRequestId } from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import { resumeStalledTurnsAsync, STALL_MS } from '../../server/resume.ts';

// The one random call inside a segment. A replayed deal has to deal the same hands as the
// reference run or nothing after a crash inside the deal segment could be compared.
vi.mock('../../both/shuffle.ts', () => ({ shuffle: (a) => a.slice() }));

const T0 = new Date('2026-08-27T12:00:00Z');
const COVERED = [-2, -2, -2, -2, -2];

// Card ids of the 8-player deck: 0–5 u-turn, 6–23 right, 24–41 left, 42–47 back,
// 48–65 step 1, 66–77 step 2, 78–83 step 3. Higher id plays first.

// Both robots have submitted and the last submit's `timer: -1` claim has stamped
// `lastStepAt` — that is the state the PROGRAM handler is entered from in production, and
// the stamp is what the sweep measures a stall from. Without it a crash before the chain's
// first write would leave a game the sweep can never see.
async function seedGame(overrides = {}) {
  return insertGame({ gamePhase: GameState.PHASE.PROGRAM, lastStepAt: new Date(), ...overrides });
}

async function seedRobot(gameId, name, fields) {
  return insertPlayer(gameId, {
    name,
    userId: name,
    submitted: true,
    cards: COVERED,
    start: { ...fields.position },
    ...fields,
  });
}

// Two robots in one row, facing each other. Over five registers they step, push and shoot
// each other; nobody dies, no checkpoint is reached. Repairs hand over to the deal, so the
// run crosses both segments and ends in the next program phase with fresh hands out.
async function seedFullTurn(overrides) {
  stubBoard();
  const game = await seedGame(overrides);
  const a = await seedRobot(game._id, 'a', {
    position: { x: 1, y: 2 },
    direction: GameLogic.RIGHT,
  });
  const b = await seedRobot(game._id, 'b', { position: { x: 4, y: 2 }, direction: GameLogic.LEFT });
  // a: step, step, turn-left, u-turn, step · b: step, turn-right, step, turn-left, step
  await insertCards(a._id, game._id, {
    handCards: [60, 61, 62, 63],
    chosenCards: [48, 50, 24, 0, 52],
  });
  await insertCards(b._id, game._id, { handCards: [70, 71], chosenCards: [49, 7, 51, 25, 53] });
  await insertDeck(game._id, { cards: Array.from({ length: 20 }, (_, i) => i) });
  return game._id;
}

function expectFullTurnEnd(state) {
  expect(state.games[0]).toMatchObject({ gamePhase: GameState.PHASE.PROGRAM, programRound: 2 });
  expect(state.players.map((p) => p.submitted)).toEqual([false, false]);
  expect(state.cards.map((c) => c.handCards.length)).toEqual([8, 7]); // 9 minus damage
}

// The same turn in a timed game. The claim that opens the next program phase also arms the
// clock, so a crash on either side of that one write must leave a round with its clock —
// and a crash earlier in the deal, a replayed deal that arms it once.
const seedTimedTurn = () => seedFullTurn({ timedRounds: true });

function expectTimedTurnEnd(state) {
  expectFullTurnEnd(state);
  expect(state.games[0]).toMatchObject({ timer: 1, clockArmed: true });
}

// One robot steps into a pit in register 1 and sits out the rest of the turn while the
// other keeps moving. Repairs hand over to the respawn phase: the dead robot is put back on
// its start square and the turn ends waiting for its owner to choose a direction.
async function seedDeathTurn() {
  const board = stubBoard();
  board.getTile(2, 1).type = Tile.VOID;
  const game = await seedGame();
  const a = await seedRobot(game._id, 'a', {
    position: { x: 1, y: 1 },
    direction: GameLogic.RIGHT,
  });
  const b = await seedRobot(game._id, 'b', {
    position: { x: 0, y: 4 },
    direction: GameLogic.RIGHT,
  });
  // a: step (into the pit), then cards it never gets to play · b: step, step, turn-right,
  // step, u-turn
  await insertCards(a._id, game._id, {
    handCards: [60, 61, 62, 63],
    chosenCards: [48, 6, 24, 1, 25],
  });
  await insertCards(b._id, game._id, { handCards: [70, 71], chosenCards: [49, 50, 7, 51, 0] });
  await insertDeck(game._id, { cards: Array.from({ length: 20 }, (_, i) => i) });
  return game._id;
}

function expectDeathTurnEnd(state) {
  expect(state.games[0]).toMatchObject({
    gamePhase: GameState.PHASE.RESPAWN,
    respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
    respawnUserId: 'a',
    respawnClockArmed: true,
    waitingForRespawn: [],
  });
  expect(state.games[0].selectOptions).toHaveLength(4);
  expect(state.players[0]).toMatchObject({
    lives: 2,
    needsRespawn: true,
    position: { x: 1, y: 1 },
  });
  expect(state.players[1]).toMatchObject({
    lives: 3,
    position: { x: 2, y: 5 },
    direction: GameLogic.UP,
  });
}

// The options landed, and the server died before it could schedule the end of the robot's
// clock. A minute on the clock is past, so the sweep faces the robot up on its archive and
// the game deals the next round.
function expectDeathTurnAnswered(state) {
  expect(state.games[0]).toMatchObject({
    gamePhase: GameState.PHASE.PROGRAM,
    programRound: 2,
    respawnPlayerId: null,
    selectOptions: null,
    respawnClockArmed: false,
  });
  expect(state.players[0]).toMatchObject({
    lives: 2,
    needsRespawn: false,
    position: { x: 1, y: 1 },
    direction: GameLogic.UP,
  });
}

// The fourth column names the reference's write index the crash points start at. The fifth
// is the end state of a crash after the last write, where that is not the reference's.
const SCENARIOS = [
  ['a full turn: play, repairs, deal', seedFullTurn, expectFullTurnEnd, 'firstWrite'],
  [
    'a turn with a death: play, repairs, respawn',
    seedDeathTurn,
    expectDeathTurnEnd,
    'firstWrite',
    expectDeathTurnAnswered,
  ],
  [
    'a full turn of a timed game, crashed inside the deal that starts its clock',
    seedTimedTurn,
    expectTimedTurnEnd,
    'dealWrite',
  ],
];

// Everything a turn can change, minus the claim bookkeeping. Chat is left out: a replayed
// turn repeats its lines and the resume announces itself. FakeCollection ids are
// `${name}_${seq}` and reset with the collections, so two identical seeds compare equal.
// `timerStartedAt` is the wall clock at the arming claim, and a replayed deal arms later
// than the reference did: only whether a clock is armed is compared. The same goes for
// `respawnClockAt`, the clock on a dead robot's choice.
async function finalState() {
  const games = (await Games.find().fetchAsync()).map(
    // eslint-disable-next-line no-unused-vars
    ({ step, lastStepAt, segmentSnapshot, timerStartedAt, respawnClockAt, ...rest }) => ({
      ...rest,
      clockArmed: timerStartedAt != null,
      respawnClockArmed: respawnClockAt != null,
    })
  );
  const plain = (docs) => docs.map((doc) => ({ ...doc }));
  return {
    games,
    players: plain(await Players.find().fetchAsync()),
    cards: plain(await Cards.find().fetchAsync()),
    deck: plain(await Decks.find().fetchAsync()),
  };
}

// Fake time moves in steps until the chain itself is done, never until no timer is left:
// a timed turn ends with a clock armed, and every expiry plays a turn and arms the next.
// A step is far shorter than that clock, so the overshoot cannot reach its expiry.
const STEP_MS = 1000;

async function drive(fn) {
  let settled = false;
  const done = () => {
    settled = true;
  };
  const p = fn();
  p.then(done, done);
  while (!settled) await vi.advanceTimersByTimeAsync(STEP_MS);
  return p;
}

// A fresh world at the same fake clock, so the runs differ in nothing but the crash. The
// clock a timed run left armed goes too, or it would expire inside the next run.
async function reseed(seed) {
  resetFakeCollections();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.setSystemTime(T0);
  return seed();
}

// The undisturbed turn: its end state, and the range of write indices the turn spans —
// the seed's own inserts come first and are not crash points. `dealWrite` is the index of
// the claim that enters the deal segment, null for a turn that never deals.
async function runReference(seed) {
  const gameId = await reseed(seed);
  const firstWrite = writeCount() + 1;
  let dealWrite = null;
  const update = Games.updateAsync.bind(Games);
  vi.spyOn(Games, 'updateAsync').mockImplementation((selector, modifier, ...rest) => {
    if (modifier.$set?.gamePhase === GameState.PHASE.DEAL) dealWrite = writeCount() + 1;
    return update(selector, modifier, ...rest);
  });
  await drive(() => GameState.nextGamePhaseAsync(gameId));
  return { gameId, state: await finalState(), firstWrite, dealWrite, lastWrite: writeCount() };
}

// Same seed, killed at write `index`, then left for the sweep to find once the stall
// threshold has passed. Resolves to the end state the sweep's replay reaches.
async function crashAndRecover(seed, index, when) {
  const label = `crash ${when} write #${index}`;
  const gameId = await reseed(seed);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  crashAtWrite(index, when);
  const outcome = await drive(() => GameState.nextGamePhaseAsync(gameId).catch((err) => err));
  crashAtWrite(null);
  expect(outcome, `${label}: the chain should have died there`).toBeInstanceOf(SimulatedCrash);

  vi.setSystemTime(Date.now() + STALL_MS + 1000);
  const replays = await resumeStalledTurnsAsync();
  await drive(() => Promise.all(replays));
  expect(errors, `${label}: the replay failed`).not.toHaveBeenCalled();
  return finalState();
}

beforeEach(() => {
  vi.useFakeTimers();
  setBuildHighscores(async () => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetFakeCollections();
});

describe.each(SCENARIOS)('%s', (_name, seed, expectEnd, crashFrom, expectAfterLastWrite) => {
  it('reaches the expected end state, and does so identically twice', async () => {
    const first = await runReference(seed);
    expectEnd(first.state);
    expect(first.lastWrite - first.firstWrite).toBeGreaterThan(50);
    const second = await runReference(seed);
    expect(second.state).toEqual(first.state);
    expect(second.lastWrite).toBe(first.lastWrite);
  });

  it.each(['before', 'after'])(
    'is recovered by the sweep to the reference state from a crash %s any write',
    async (when) => {
      const reference = await runReference(seed);
      expect(reference[crashFrom], `no ${crashFrom} in the reference run`).toBeGreaterThan(0);
      for (let index = reference[crashFrom]; index <= reference.lastWrite; index++) {
        const recovered = await crashAndRecover(seed, index, when);
        if (expectAfterLastWrite && when === 'after' && index === reference.lastWrite) {
          expectAfterLastWrite(recovered);
          continue;
        }
        expect(recovered, `crash ${when} write #${index}`).toEqual(reference.state);
      }
    }
  );

  // Two drivers entering the turn together — a double-clicked start, a timer-0 submit
  // racing the auto-submit. One wins the first claim and drives the whole turn; the other
  // does nothing.
  it('two drivers entering the turn together end in the reference state', async () => {
    const reference = await runReference(seed);
    const gameId = await reseed(seed);

    await drive(() =>
      Promise.all([GameState.nextGamePhaseAsync(gameId), GameState.nextGamePhaseAsync(gameId)])
    );

    expect(await finalState()).toEqual(reference.state);
  });
});

// A guest the owner let in is seated first thing in the deal, after the claim that took the
// deal's snapshot. A replay restores the players and cards from before the seat, removes the
// rows the seat added, and seats the guest again from the request, which stays until the
// claim that opens PROGRAM. Seeded at the start of the deal segment, snapshot and all, so
// every crash point is inside it: `a` and `b` hold last turn's cards, `c` takes start point 2.
// Solo, `b` is not there and the game started unranked, so the claim that opens PROGRAM also
// writes the mark.
function seedSeatingDeal({ solo = false } = {}) {
  return async () => {
    stubBoard().startpoints = [0, 1, 2].map((x) => ({ x, y: 5, direction: GameLogic.UP }));
    const game = await seedGame({
      gamePhase: GameState.PHASE.PLAY,
      waitingForRespawn: [],
      ...(solo ? { ranked: false } : {}),
    });
    const a = await seedRobot(game._id, 'a', {
      robotId: '0',
      position: { x: 1, y: 2 },
      direction: GameLogic.RIGHT,
    });
    await insertCards(a._id, game._id, { userId: 'a', ...SEATING_HANDS.a });
    if (!solo) {
      const b = await seedRobot(game._id, 'b', {
        robotId: '1',
        position: { x: 4, y: 2 },
        direction: GameLogic.LEFT,
      });
      await insertCards(b._id, game._id, { userId: 'b', ...SEATING_HANDS.b });
    }
    await insertDeck(game._id, { cards: SEATING_DECK });
    await Meteor.users.insertAsync({ _id: 'c', profile: { name: 'c' }, status: { online: true } });
    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'c'),
      gameId: game._id,
      userId: 'c',
      name: 'c',
      status: 'approved',
      askedAt: T0.getTime(),
      answeredAt: T0.getTime(),
    });
    // What the turn's claim into the deal writes, the snapshot included.
    await game.advanceAsync({ $set: { gamePhase: GameState.PHASE.DEAL } });
    return game._id;
  };
}

const SEATING_HANDS = {
  a: { handCards: [60, 61, 62, 63], chosenCards: [48, 50, 24, 0, 52] },
  b: { handCards: [70, 71], chosenCards: [49, 7, 51, 25, 53] },
};
const SEATING_DECK = Array.from({ length: 20 }, (_, i) => 100 + i);

function everyCard(solo) {
  const held = (solo ? [SEATING_HANDS.a] : [SEATING_HANDS.a, SEATING_HANDS.b]).flatMap(
    ({ handCards, chosenCards }) => [...handCards, ...chosenCards]
  );
  return [...SEATING_DECK, ...held].sort((x, y) => x - y);
}

// Every card id in the deck, in a hand and in a register, sorted: each must be there once.
async function cardsInPlay() {
  const deck = (await Decks.find().fetchAsync()).flatMap((d) => d.cards);
  const held = (await Cards.find().fetchAsync()).flatMap((row) => [
    ...row.handCards,
    ...row.chosenCards.filter((id) => id >= 0),
  ]);
  return [...deck, ...held].sort((x, y) => x - y);
}

// The write index of the first call to `collection[method]` that `match` accepts, in an
// undisturbed run of the seed. `method` can be a list, for a write made one way or another;
// `match` then gets the method's name after its arguments.
async function writeIndexOf(seed, collection, method, match) {
  const gameId = await reseed(seed);
  let index = null;
  for (const name of [method].flat()) {
    const original = collection[name].bind(collection);
    vi.spyOn(collection, name).mockImplementation((...args) => {
      if (index == null && match(...args, name)) index = writeCount() + 1;
      return original(...args);
    });
  }
  await drive(() => GameState.nextGamePhaseAsync(gameId));
  return index;
}

// The account a cards row is written for, by an insert or by an upsert's insert.
const cardsRowUser = (...args) =>
  args.at(-1) === 'insertAsync' ? args[0].userId : args[1]?.$setOnInsert?.userId;

const APPROVED_ROW = expect.objectContaining({ userId: 'c', status: 'approved' });

// A replay seats the guest again, under new ids; everything else has to match.
function seatIdsErased(state) {
  return {
    ...state,
    players: state.players.map((p) => (p.userId === 'c' ? { ...p, _id: 'seat' } : p)),
    cards: state.cards.map((row) =>
      row.userId === 'c' ? { ...row, _id: 'seat', playerId: 'seat' } : row
    ),
  };
}

describe.each([
  ['a guest seated at the deal', false],
  ['a guest seated at the deal of a solo game, which that makes ranked', true],
])('%s', (_name, solo) => {
  const seed = seedSeatingDeal({ solo });
  const seat = solo ? 1 : 2;

  afterEach(() => setInBootGrace(() => false));

  it('ends with the guest seated and dealt in, and does so identically twice', async () => {
    const first = await runReference(seed);
    expect(first.state.games[0]).toMatchObject({
      gamePhase: GameState.PHASE.PROGRAM,
      programRound: 2,
      ...(solo ? { ranked: true } : {}),
    });
    expect(first.state.players.find((p) => p.userId === 'c')).toMatchObject({
      robotId: String(seat),
      start: { x: seat, y: 5, direction: GameLogic.UP },
      position: { x: seat, y: 5 },
      direction: GameLogic.UP,
      submitted: false,
    });
    expect(first.state.cards.find((row) => row.userId === 'c').handCards).toHaveLength(9);
    expect(await JoinRequests.find().fetchAsync()).toEqual([]);
    expect(await cardsInPlay()).toEqual(everyCard(solo));
    const second = await runReference(seed);
    expect(second.state).toEqual(first.state);
  });

  it.each(['before', 'after'])(
    'a crash %s any write of the deal ends with one seat for the guest and every card in one place',
    async (when) => {
      const reference = await runReference(seed);
      const opened = await writeIndexOf(
        seed,
        Games,
        'updateAsync',
        (_selector, modifier) => modifier.$set?.gamePhase === GameState.PHASE.PROGRAM
      );
      const cleanup = await writeIndexOf(seed, JoinRequests, 'removeAsync', () => true);
      expect(cleanup).toBe(reference.lastWrite);
      for (let index = reference.firstWrite; index <= reference.lastWrite; index++) {
        const label = `crash ${when} write #${index}`;
        const recovered = await crashAndRecover(seed, index, when);
        expect(seatIdsErased(recovered), label).toEqual(seatIdsErased(reference.state));
        const seats = await Players.find({ userId: 'c' }).fetchAsync();
        const rows = await Cards.find({ userId: 'c' }).fetchAsync();
        expect(seats, label).toHaveLength(1);
        expect(
          rows.map((row) => row.playerId),
          label
        ).toEqual([seats[0]._id]);
        expect(await cardsInPlay(), label).toEqual(everyCard(solo));
        // With the claim that opens PROGRAM in and the cleanup not, nothing replays and the
        // request outlives this deal; the next one skips the seated guest and removes it.
        const landed = when === 'after' ? index : index - 1;
        const leftOver = landed >= opened && landed < cleanup;
        expect(await JoinRequests.find().fetchAsync(), label).toEqual(
          leftOver ? [APPROVED_ROW] : []
        );
      }
    }
  );

  it('a crash after the seat, replayed with the guest offline inside the boot grace, passes the guest over until the next deal', async () => {
    const seated = await writeIndexOf(
      seed,
      Cards,
      ['insertAsync', 'upsertAsync'],
      (...args) => cardsRowUser(...args) === 'c'
    );
    const gameId = await reseed(seed);
    crashAtWrite(seated, 'after');
    const outcome = await drive(() => GameState.nextGamePhaseAsync(gameId).catch((err) => err));
    crashAtWrite(null);
    expect(outcome).toBeInstanceOf(SimulatedCrash);
    expect(await Cards.find({ userId: 'c' }).countAsync()).toBe(1);

    // The restart: mizzao:user-status shows the guest offline, and the boot grace is on.
    await Meteor.users.updateAsync('c', { $set: { 'status.online': false } });
    setInBootGrace(() => true);
    vi.setSystemTime(Date.now() + STALL_MS + 1000);
    const replays = await resumeStalledTurnsAsync();
    await drive(() => Promise.all(replays));

    expect((await Games.findOneAsync(gameId)).gamePhase).toBe(GameState.PHASE.PROGRAM);
    expect(await Players.find({ userId: 'c' }).countAsync()).toBe(0);
    expect(await Cards.find({ userId: 'c' }).countAsync()).toBe(0);
    expect(await cardsInPlay()).toEqual(everyCard(solo));
    expect(await JoinRequests.find().fetchAsync()).toEqual([APPROVED_ROW]);

    // The browser is back by the next deal, which seats the guest.
    await Meteor.users.updateAsync('c', { $set: { 'status.online': true } });
    await (
      await Games.findOneAsync(gameId)
    ).advanceAsync({
      $set: { gamePhase: GameState.PHASE.DEAL },
    });
    await drive(() => GameState.nextGamePhaseAsync(gameId));

    expect(await Players.find({ userId: 'c' }).countAsync()).toBe(1);
    expect((await Cards.findOneAsync({ userId: 'c' })).handCards).toHaveLength(9);
    expect(await cardsInPlay()).toEqual(everyCard(solo));
    expect(await JoinRequests.find().fetchAsync()).toEqual([]);
  });
});

// The mark lives on the game document, which a restore does not put back, while the seat that
// earned it is restored away: a replay that drops the guest must leave the game unranked.
it('a crash before the claim that opens PROGRAM, replayed after the boot grace with the guest gone, leaves a solo game unranked', async () => {
  const seed = seedSeatingDeal({ solo: true });
  const opened = await writeIndexOf(
    seed,
    Games,
    'updateAsync',
    (_selector, modifier) => modifier.$set?.gamePhase === GameState.PHASE.PROGRAM
  );
  const gameId = await reseed(seed);
  crashAtWrite(opened, 'before');
  const outcome = await drive(() => GameState.nextGamePhaseAsync(gameId).catch((err) => err));
  crashAtWrite(null);
  expect(outcome).toBeInstanceOf(SimulatedCrash);
  expect(await Players.find({ userId: 'c' }).countAsync()).toBe(1);

  await Meteor.users.updateAsync('c', { $set: { 'status.online': false } });
  vi.setSystemTime(Date.now() + STALL_MS + 1000);
  const replays = await resumeStalledTurnsAsync();
  await drive(() => Promise.all(replays));

  expect(await Games.findOneAsync(gameId)).toMatchObject({
    gamePhase: GameState.PHASE.PROGRAM,
    ranked: false,
  });
  expect(await Players.find({ gameId }).countAsync()).toBe(1);
  expect(await cardsInPlay()).toEqual(everyCard(true));
});
