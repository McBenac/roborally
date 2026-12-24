// The scheduled jobs in server/cron.ts hold real cleanup and recovery logic that is
// otherwise unreachable without waiting out a schedule. The stub for
// `meteor/quave:synced-cron` records each job by name so these can invoke the body directly.
//
// Every offline check is a two-step: see the user offline, wait five seconds, look
// again. Fake timers drive that window, which also lets a test reconnect a user
// mid-wait and prove the recheck is load-bearing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { loginAs, resetFakeCollections, runStartup, setSettings } from '../setup.js';
import { cronSchedule, cronStarted, registeredCronJobs, runCronJob } from '../stubs/synced-cron.js';
import { insertCards, insertDeck, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { stubBoard } from '../helpers/board.js';
import { CardLogic } from '../../both/cardlogic.ts';
import { RESPAWN_SECONDS } from '../../both/clock.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Games, MAX_RESUME_ATTEMPTS } from '../../collections/games.ts';
import { Highscores } from '../../collections/highscores.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import { LEGACY_BOARD_ORDER } from '../../server/backfill.ts';
import { STALL_MS } from '../../server/resume.ts';
import { BoardBox } from '../../both/board_box.ts';

const UNSTARTED = 'Clean up unstarted games';
const ABANDONED = 'Clean up abandoned games';
const HIGHSCORES = 'Build highscore lists';
const STALLED = 'Recover stalled programming timers';
const RESUME = 'Recover stalled turns';

const RESUME_CHAT = 'Server restarted — replaying this turn from the start';
// What `Clean up abandoned games` sits out after boot when nothing overrides it — see
// server/boot.ts, where `Meteor.settings.BOOT_GRACE_SEC` can shorten it.
const BOOT_GRACE_MS = 5 * 60 * 1000;

// `name` is the display name the account resolves to, which in production always matches
// the `name` on that user's Players document — joinGame stamps both from getUsername().
// The ranking resolves names from the account, so a fixture where they disagree would be
// testing something that cannot happen.
async function user(_id, { online = true, lastActivity = new Date(), name = _id } = {}) {
  await Meteor.users.insertAsync({
    _id,
    profile: { name },
    emails: [{ address: `${_id}@example.com`, verified: true }],
    status: { online, lastActivity },
  });
  return _id;
}

// Start the job, let it reach its five-second recheck, optionally change the world,
// then let the recheck fire.
async function runWithRecheck(name, duringWait = async () => {}) {
  const running = runCronJob(name);
  await vi.advanceTimersByTimeAsync(1);
  await duringWait();
  await vi.advanceTimersByTimeAsync(10_000);
  return running;
}

beforeEach(() => resetFakeCollections());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('registration', () => {
  it('registers all five jobs on the documented schedules', () => {
    expect(registeredCronJobs()).toEqual([HIGHSCORES, UNSTARTED, STALLED, RESUME, ABANDONED]);
    expect(cronSchedule(HIGHSCORES)).toBe('every 1 hour');
    expect(cronSchedule(UNSTARTED)).toBe('every 5 minutes');
    expect(cronSchedule(STALLED)).toBe('every 1 minute');
    expect(cronSchedule(RESUME)).toBe('every 1 minute');
    expect(cronSchedule(ABANDONED)).toBe('every 1 minute');
  });

  it('starts the scheduler on startup', async () => {
    await runStartup();
    expect(cronStarted()).toBe(true);
  });
});

describe('startup backfill', () => {
  // A game without `step` refuses every claim its turn chain makes, so games already in
  // flight when this ships have to be seeded before anything can drive them.
  // An option name taken out of the catalogue stays in the row of every player holding
  // it, where the card panel and the discard path would both throw on it.
  it('drops option cards the deck no longer has, and puts none of them back', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      optionCards: { extra_memory: true, dual_processor: true },
    });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await runStartup();

    const doc = await Players.findOneAsync(player._id);
    expect(doc.optionCards).toEqual({ extra_memory: true });
    // Dropped, not discarded: an option the deck no longer knows has no id to file it under.
    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.discardedOptionCards).toEqual([]);
    expect(deck.optionCards).toEqual([]);
  });

  // Decks written before the piles held names carry positions in the catalogue, which any
  // edit to it re-pointed. Both piles are rebuilt from the hands, which were always names.
  it('rebuilds option piles a previous build wrote as catalogue positions', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { optionCards: { extra_memory: true } });
    await insertDeck(game._id, { optionCards: [2, 5], discardedOptionCards: [7] });

    await runStartup();

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect([...deck.optionCards].sort()).toEqual(
      Object.keys(CardLogic._option_cards)
        .filter((name) => name !== 'extra_memory')
        .sort()
    );
    expect(deck.discardedOptionCards).toEqual([]);
    // The hand is the source it rebuilt from, so it is left as it was.
    expect((await Players.findOneAsync(player._id)).optionCards).toEqual({ extra_memory: true });
  });

  it('rebuilds when a card is in a hand and a pile at once', async () => {
    const game = await insertGame();
    await insertPlayer(game._id, { optionCards: { ramming_gear: true } });
    await insertDeck(game._id, { optionCards: ['ramming_gear'], discardedOptionCards: [] });

    await runStartup();

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.optionCards).not.toContain('ramming_gear');
    expect(deck.optionCards).toHaveLength(Object.keys(CardLogic._option_cards).length - 1);
  });

  it('leaves a deck alone when every option card is accounted for exactly once', async () => {
    const game = await insertGame();
    await insertPlayer(game._id, { optionCards: { ramming_gear: true } });
    const rest = Object.keys(CardLogic._option_cards).filter((name) => name !== 'ramming_gear');
    await insertDeck(game._id, {
      optionCards: rest.slice(1),
      discardedOptionCards: rest.slice(0, 1),
    });

    await runStartup();

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.optionCards).toEqual(rest.slice(1));
    expect(deck.discardedOptionCards).toEqual(rest.slice(0, 1));
  });

  // An ended game never draws again, but a pile of numbers fails the deck's own validator,
  // and a plain `mongorestore` skips such a document.
  it('rebuilds the option piles of an ended game too', async () => {
    const game = await insertGame({ gamePhase: GameState.PHASE.ENDED, winner: 'ann' });
    await insertPlayer(game._id, { optionCards: { extra_memory: true } });
    await insertDeck(game._id, { optionCards: [2, 5], discardedOptionCards: [7] });

    await runStartup();

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.optionCards).not.toContain('extra_memory');
    expect(deck.optionCards).toHaveLength(Object.keys(CardLogic._option_cards).length - 1);
    expect(deck.discardedOptionCards).toEqual([]);
  });

  // Games from an early build have no `programRound`, and some carry a misspelled copy of
  // the respawn queue; either one makes the document fail its own validator.
  it('gives early games a programRound and drops the misspelled respawn queue', async () => {
    const early = await Games.insertAsync({
      name: 'early',
      started: true,
      gamePhase: GameState.PHASE.ENDED,
      winner: 'ann',
      waitingForRespawn: ['p1'],
      watingForRespawn: ['p1'],
    });
    const current = await insertGame({ programRound: 4 });
    const log = vi.spyOn(console, 'log');

    await runStartup();

    const repaired = await Games.findOneAsync(early);
    expect(repaired.programRound).toBe(0);
    expect(repaired).not.toHaveProperty('watingForRespawn');
    expect(repaired.waitingForRespawn).toEqual(['p1']);
    expect((await Games.findOneAsync(current._id)).programRound).toBe(4);
    const lines = log.mock.calls.map((call) => call.join(' '));
    expect(lines).toContain('Backfilled programRound on 1 game(s)');
    expect(lines).toContain('Dropped watingForRespawn from 1 game(s)');
  });

  // Games hold their board as a position in the catalog, and a board inserted anywhere
  // but the end used to re-point every game after it. The backfill writes the name through a
  // frozen copy of that order, so the live catalog is free to change once the name is read.
  it('froze a known board under every old position, the two test boards last', () => {
    expect(LEGACY_BOARD_ORDER).toHaveLength(30);
    expect(new Set(LEGACY_BOARD_ORDER).size).toBe(30);
    for (const name of LEGACY_BOARD_ORDER) expect(BoardBox.hasBoard(name), name).toBe(true);
    expect(LEGACY_BOARD_ORDER.slice(28)).toEqual(['test', 'dev_test']);
  });

  it.each([
    [0, 'default'],
    [17, 'island_king'],
    [27, 'quarter_pounder'],
    [28, 'test'],
    [29, 'dev_test'],
    // Off the end of the list read as board 0, so it is `default` here too.
    [99, 'default'],
  ])('backfills boardId %i as boardName %s', async (boardId, boardName) => {
    // Straight into the collection: the fixture writes a `boardName`, and a game that has one
    // is exactly what the backfill leaves alone.
    const gameId = await Games.insertAsync({ name: 'old', started: true, boardId });

    await runStartup();

    expect((await Games.findOneAsync(gameId)).boardName).toBe(boardName);
  });

  it('leaves a game that already has a board name alone, whatever its boardId says', async () => {
    const game = await insertGame({ boardId: 3, boardName: 'pilgrimage' });

    await runStartup();

    expect((await Games.findOneAsync(game._id)).boardName).toBe('pilgrimage');
  });

  it('drops boardId once the name is on the game', async () => {
    const withBoth = await insertGame({ boardId: 7, boardName: 'bloodbath_chess' });
    const legacyOnly = await Games.insertAsync({ name: 'old', started: true, boardId: 2 });

    await runStartup();

    expect(await Games.findOneAsync(withBoth._id)).toMatchObject({ boardName: 'bloodbath_chess' });
    expect(await Games.findOneAsync(withBoth._id)).not.toHaveProperty('boardId');
    expect(await Games.findOneAsync(legacyOnly)).toMatchObject({ boardName: 'checkmate' });
    expect(await Games.findOneAsync(legacyOnly)).not.toHaveProperty('boardId');
  });

  // A board deleted from the catalog has nowhere for a robot to land or move, so a started
  // game on it ends at boot — before the stalled-turn sweep, which would replay its snapshot
  // onto whatever board it could find.
  it('ends a started game whose board the catalog no longer has, and never replays it', async () => {
    const gone = await insertGame({
      boardName: 'gone_board',
      gamePhase: GameState.PHASE.PLAY,
      step: 4,
      lastStepAt: new Date(1),
      segmentSnapshot: {
        segment: 'play',
        players: [{ _id: 'p1', name: 'ann', position: { x: 9, y: 9 } }],
        cards: [],
        deck: null,
      },
    });
    const player = await insertPlayer(gone._id, {
      _id: 'p1',
      name: 'ann',
      position: { x: 1, y: 1 },
    });
    const unstarted = await insertGame({ boardName: 'gone_board', started: false });
    const known = await insertGame({ boardName: 'checkmate' });
    const resume = vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
    const log = vi.spyOn(console, 'log');

    await runStartup();

    const ended = await Games.findOneAsync(gone._id);
    expect(ended).toMatchObject({
      gamePhase: GameState.PHASE.ENDED,
      winner: 'Nobody',
      boardName: 'gone_board',
      step: 5,
    });
    expect(ended.stopped).toBeTypeOf('number');
    expect((await Chat.find({ gameId: gone._id }).fetchAsync()).map((c) => c.message)).toEqual([
      'Board gone_board is no longer available; the game has ended',
    ]);
    // No replay: the snapshot's robot position never came back.
    expect(resume).not.toHaveBeenCalledWith(gone._id);
    expect((await Players.findOneAsync(player._id)).position).toEqual({ x: 1, y: 1 });
    // The unstarted one is the owner's to fix; the known one is not touched at all.
    expect(await Games.findOneAsync(unstarted._id)).toMatchObject({
      boardName: 'gone_board',
      started: false,
      gamePhase: GameState.PHASE.PROGRAM,
    });
    expect(await Games.findOneAsync(known._id)).toMatchObject({
      boardName: 'checkmate',
      gamePhase: GameState.PHASE.PROGRAM,
    });
    const lines = log.mock.calls.map((call) => call.join(' '));
    expect(lines).toContain(`Ended game ${gone._id}: board gone_board is not in the catalog`);
    expect(lines).toContain(
      `Game ${unstarted._id} sits on board gone_board, not in the catalog; left for its owner`
    );
    expect(lines.some((line) => line.startsWith('Dropped boardId'))).toBe(false);
  });

  it('seeds step on games that predate it and leaves the others alone', async () => {
    await Games.insertAsync({ name: 'old', started: true });
    await Games.insertAsync({ name: 'mid-turn', started: true, step: 7, lastStepAt: new Date(1) });

    await runStartup();

    expect(await Games.findOneAsync({ name: 'old' })).toMatchObject({ step: 0, lastStepAt: null });
    const untouched = await Games.findOneAsync({ name: 'mid-turn' });
    expect(untouched.step).toBe(7);
    expect(untouched.lastStepAt).toEqual(new Date(1));
  });

  // The schema requires the key, and a game from before the option has always been untimed.
  it('seeds timedRounds false on games that predate it and leaves the others alone', async () => {
    const old = await Games.insertAsync({ name: 'old', started: true });
    const timed = await insertGame({ timedRounds: true });
    const log = vi.spyOn(console, 'log');

    await runStartup();

    expect((await Games.findOneAsync(old)).timedRounds).toBe(false);
    expect((await Games.findOneAsync(timed._id)).timedRounds).toBe(true);
    const lines = log.mock.calls.map((call) => call.join(' '));
    expect(lines).toContain('Backfilled timedRounds on 1 game(s)');
  });

  // Required too, and 30 s was the only length before the owner could choose one.
  it('seeds roundSeconds 30 on games that predate it and leaves the others alone', async () => {
    const old = await Games.insertAsync({ name: 'old', started: true });
    const ninety = await insertGame({ timedRounds: true, roundSeconds: 90 });
    const log = vi.spyOn(console, 'log');

    await runStartup();

    expect((await Games.findOneAsync(old)).roundSeconds).toBe(30);
    expect((await Games.findOneAsync(ninety._id)).roundSeconds).toBe(90);
    const lines = log.mock.calls.map((call) => call.join(' '));
    expect(lines).toContain('Backfilled roundSeconds on 1 game(s)');
  });

  // Five game fields and one player field are required keys that may be null. A document
  // written before that has the key missing, and the first whole-document write on such a
  // player — a `saveAsync()` mid-turn — is refused by the schema with a client-safe error
  // the server never logs, which stops the turn with nothing to read afterwards.
  it('seeds the nullable keys on documents that predate them', async () => {
    const old = await Games.insertAsync({ name: 'old', started: true });
    const midRespawn = await Games.insertAsync({
      name: 'mid-respawn',
      started: true,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
    });
    const bare = await Players.insertAsync({ gameId: old, name: 'ann' });
    const coated = await Players.insertAsync({ gameId: old, name: 'bob', ablativeCoat: 2 });
    // The frozen copies inside a snapshot need the same treatment: a restore writes them
    // back whole, so seeding only the live Players leaves a mid-segment game unresumable.
    const midSegment = await Games.insertAsync({
      name: 'mid-segment',
      started: true,
      segmentSnapshot: {
        segment: 'play',
        players: [
          { _id: bare, name: 'ann' },
          { _id: coated, name: 'bob', ablativeCoat: 2 },
        ],
        cards: [],
        deck: null,
      },
    });

    await runStartup();

    expect(await Games.findOneAsync(old)).toMatchObject({
      timerStartedAt: null,
      respawnPlayerId: null,
      respawnUserId: null,
      respawnClockAt: null,
      selectOptions: null,
      announceCard: null,
    });
    expect(await Games.findOneAsync(midRespawn)).toMatchObject({
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      respawnClockAt: null,
      announceCard: null,
    });
    expect((await Players.findOneAsync(bare)).ablativeCoat).toBeNull();
    expect((await Players.findOneAsync(coated)).ablativeCoat).toBe(2);
    const snapshot = (await Games.findOneAsync(midSegment)).segmentSnapshot;
    expect(snapshot.players.map((doc) => doc.ablativeCoat)).toEqual([null, 2]);
    expect(snapshot.segment).toBe('play'); // the rest of the snapshot survives the rewrite
  });

  // A turn that died with the previous process is picked up as the new one boots, not a
  // cron tick later. Same threshold as the job, so a game a still-running instance is
  // driving (rolling deploy) is left alone.
  it('sweeps for stalled turns once at startup', async () => {
    const resume = vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
    const dead = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPlayerId: null,
      lastStepAt: new Date(Date.now() - 2 * STALL_MS),
    });
    await insertGame({ gamePhase: GameState.PHASE.PLAY, lastStepAt: new Date() }); // live

    await runStartup();

    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(dead._id);
  });

  // A deploy mid-round lost the clock's timeout with the old process. The boot gives it back
  // with the time it had left, rather than leaving it for this job's first tick.
  it('gives a running programming clock its timeout back at startup', async () => {
    vi.useFakeTimers();
    const game = await insertGame({
      timer: 1,
      timerStartedAt: new Date(Date.now() - (GameLogic.TIMER - 10) * 1000),
    });
    // Everyone is in, so nothing is force-submitted and the 0 stays observable.
    await insertPlayer(game._id, { submitted: true });

    await runStartup();

    await vi.advanceTimersByTimeAsync(9_999);
    expect((await Games.findOneAsync(game._id)).timer).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Games.findOneAsync(game._id)).timer).toBe(0);
  });

  // The other clock a deploy loses: the one on a reentering robot's choice.
  it('gives a running respawn clock its timeout back at startup', async () => {
    vi.useFakeTimers();
    stubBoard();
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
      selectOptions: [{ x: 2, y: 1, dir: GameLogic.UP }],
      respawnClockAt: new Date(Date.now() - (RESPAWN_SECONDS - 10) * 1000),
      // Claimed this minute, so the startup sweep leaves the game to its clock.
      lastStepAt: new Date(),
    });
    const robot = await insertPlayer(game._id, { needsRespawn: true, position: { x: 2, y: 2 } });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: robot._id } });

    await runStartup();

    await vi.advanceTimersByTimeAsync(9_999);
    expect((await Players.findOneAsync(robot._id)).needsRespawn).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await Players.findOneAsync(robot._id)).needsRespawn).toBe(false);
  });
});

describe(HIGHSCORES, () => {
  it('rebuilds the lists', async () => {
    await user('u1', { name: 'ann' });
    await Games.insertAsync({ winner: 'ann', winnerUserId: 'u1' });

    await runCronJob(HIGHSCORES);

    expect(await Highscores.findOneAsync({ type: 'mostWon' })).toMatchObject({ name: 'ann' });
  });
});

describe(STALLED, () => {
  beforeEach(() => vi.useFakeTimers());

  // A programming timer is a Meteor.setTimeout, so it dies with the process. These set
  // up the state a restart leaves behind — timer still 1, timerStartedAt long past —
  // which nothing else in the system recovers from.
  async function stalledGame({
    startedAt = null,
    gamePhase = GameState.PHASE.PROGRAM,
    timer = 1,
    lastStepAt = null,
    ...gameOverrides
  } = {}) {
    const game = await insertGame({
      gamePhase,
      timer,
      timerStartedAt: startedAt,
      lastStepAt,
      ...gameOverrides,
    });
    const quick = await insertPlayer(game._id, { userId: 'a', name: 'ann', submitted: true });
    const slow = await insertPlayer(game._id, { userId: 'b', name: 'bob', submitted: false });
    // A legal hand, so the force-submit is an ordinary submission rather than the
    // exhausted-hand repair path.
    await insertCards(slow._id, game._id, {
      userId: 'b',
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    return { gameId: game._id, quick: quick._id, slow: slow._id };
  }

  const longAgo = () => new Date(Date.now() - (GameLogic.TIMER + 120) * 1000);

  // One more player who has not answered, with a legal hand like `slow` above.
  async function anotherStraggler(gameId, name) {
    const player = await insertPlayer(gameId, { userId: name, name, submitted: false });
    await insertCards(player._id, gameId, {
      userId: name,
      handCards: [1, 2, 3, 4, 5],
      chosenCards: [1, 2, 3, 4, 5],
    });
    return player._id;
  }

  it('force-submits the straggler when the timer died with the process', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const { gameId, slow } = await stalledGame({ startedAt: longAgo() });

    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000); // the job's own 2500ms settle delay
    await running;

    expect((await Players.findOneAsync(slow)).submitted).toBe(true);
    expect((await Games.findOneAsync(gameId)).timer).toBe(-1);
    expect(nextPhase).toHaveBeenCalledWith(gameId);
  });

  // Submitting them one at a time through the whole submit used to stop after the first,
  // or start a fresh 30 s for the last: each submit saw the others still owing.
  it('force-submits every straggler of a timer that died, and starts the turn once', async () => {
    const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
    const { gameId, slow } = await stalledGame({ startedAt: longAgo() });
    const others = [await anotherStraggler(gameId, 'cy'), await anotherStraggler(gameId, 'dee')];

    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    for (const id of [slow, ...others]) {
      expect((await Players.findOneAsync(id)).submitted).toBe(true);
    }
    const game = await Games.findOneAsync(gameId);
    expect(game.timer).toBe(-1);
    expect(game.timerStartedAt).toBeNull();
    expect(nextPhase).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves a timer that is still within its window alone', async () => {
    const { gameId, slow } = await stalledGame({ startedAt: new Date(Date.now() - 5000) });

    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    expect((await Players.findOneAsync(slow)).submitted).toBe(false);
    expect((await Games.findOneAsync(gameId)).timer).toBe(1);
  });

  it('ignores a game that is not in the program phase', async () => {
    const { gameId, slow } = await stalledGame({
      startedAt: longAgo(),
      gamePhase: GameState.PHASE.PLAY,
    });

    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    expect((await Players.findOneAsync(slow)).submitted).toBe(false);
    expect((await Games.findOneAsync(gameId)).timer).toBe(1);
  });

  it('ignores a game with no timer running', async () => {
    const { gameId, slow } = await stalledGame({ startedAt: longAgo(), timer: -1 });

    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000);
    await running;

    expect((await Players.findOneAsync(slow)).submitted).toBe(false);
    expect((await Games.findOneAsync(gameId)).timer).toBe(-1);
  });

  // The sweep selects on the shortest clock's cutoff, 60 s. A longer clock is lost only once
  // its own length and 30 s more have passed: at 70 s a 90-second round is still running.
  describe('a 90-second clock', () => {
    const ninety = { timedRounds: true, roundSeconds: 90 };
    const secondsAgo = (s) => new Date(Date.now() - s * 1000);

    it('is left running at 70 s and recovered at 121 s', async () => {
      vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const live = await stalledGame({ startedAt: secondsAgo(70), ...ninety });
      const lost = await stalledGame({ startedAt: secondsAgo(121), ...ninety });

      const running = runCronJob(STALLED);
      await vi.advanceTimersByTimeAsync(5000);
      await running;

      expect((await Games.findOneAsync(live.gameId)).timer).toBe(1);
      expect((await Players.findOneAsync(live.slow)).submitted).toBe(false);
      expect((await Players.findOneAsync(lost.slow)).submitted).toBe(true);
    });

    it('leaves its grace alone at 100 s and recovers it at 121 s', async () => {
      vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const live = await stalledGame({ timer: 0, lastStepAt: secondsAgo(100), ...ninety });
      const lost = await stalledGame({ timer: 0, lastStepAt: secondsAgo(121), ...ninety });

      await runCronJob(STALLED);

      expect((await Games.findOneAsync(live.gameId)).timer).toBe(0);
      expect((await Players.findOneAsync(live.slow)).submitted).toBe(false);
      expect((await Players.findOneAsync(lost.slow)).submitted).toBe(true);
    });
  });

  it('is a no-op when nothing has stalled', async () => {
    const running = runCronJob(STALLED);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(running).resolves.not.toThrow();
  });

  // The timer can also die inside the 2.5 s grace after it fired: `timer: 0`,
  // `timerStartedAt` already cleared, and — if the straggler's tab is gone — nothing left
  // to re-send the submit. The arming claim's `lastStepAt` is the only clock that state has.
  describe('a timer lost in its grace window', () => {
    it('force-submits the straggler once the grace is long over', async () => {
      const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const { gameId, slow } = await stalledGame({ timer: 0, lastStepAt: longAgo() });

      await runCronJob(STALLED);

      expect((await Players.findOneAsync(slow)).submitted).toBe(true);
      expect((await Games.findOneAsync(gameId)).timer).toBe(-1);
      expect(nextPhase).toHaveBeenCalledWith(gameId);
    });

    it('force-submits every straggler, and starts the turn once', async () => {
      const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const { gameId, slow } = await stalledGame({ timer: 0, lastStepAt: longAgo() });
      const others = [await anotherStraggler(gameId, 'cy'), await anotherStraggler(gameId, 'dee')];

      await runCronJob(STALLED);

      for (const id of [slow, ...others]) {
        expect((await Players.findOneAsync(id)).submitted).toBe(true);
      }
      const game = await Games.findOneAsync(gameId);
      expect(game.timer).toBe(-1);
      expect(game.timerStartedAt).toBeNull();
      expect(nextPhase).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    // The job fetches its list once and then awaits a whole turn for each game on it.
    it('leaves a game alone that reached its next round while an earlier one was driven', async () => {
      const first = await stalledGame({ timer: 0, lastStepAt: longAgo() });
      const second = await stalledGame({ timer: 0, lastStepAt: longAgo() });
      // While the first game's turn plays, the second one's straggler comes back, its turn
      // plays too, and the clock of its next round runs out: `timer: 0` again, a live grace.
      const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockImplementation(async () => {
        await Games.updateAsync(second.gameId, {
          $inc: { programRound: 1 },
          $set: { lastStepAt: new Date() },
        });
      });

      await runCronJob(STALLED);

      expect((await Players.findOneAsync(first.slow)).submitted).toBe(true);
      expect(nextPhase.mock.calls).toEqual([[first.gameId]]);
      expect((await Players.findOneAsync(second.slow)).submitted).toBe(false);
      expect((await Games.findOneAsync(second.gameId)).timer).toBe(0);
    });

    it('leaves a grace that may still be running to the live timeout', async () => {
      const { gameId, slow } = await stalledGame({
        timer: 0,
        lastStepAt: new Date(Date.now() - (GameLogic.TIMER + 5) * 1000),
      });

      await runCronJob(STALLED);

      expect((await Players.findOneAsync(slow)).submitted).toBe(false);
      expect((await Games.findOneAsync(gameId)).timer).toBe(0);
    });

    it('skips a dead robot and submits for the living straggler', async () => {
      const nextPhase = vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
      const game = await insertGame({
        gamePhase: GameState.PHASE.PROGRAM,
        timer: 0,
        lastStepAt: longAgo(),
      });
      // Out of lives, still `submitted: false` — inserted first, so a lookup without the
      // lives filter would pick it and re-arm the timer for a robot that cannot answer.
      const dead = await insertPlayer(game._id, {
        userId: 'x',
        name: 'x',
        lives: 0,
        submitted: false,
      });
      const quick = await insertPlayer(game._id, { userId: 'a', name: 'ann', submitted: true });
      const slow = await insertPlayer(game._id, { userId: 'b', name: 'bob', submitted: false });
      await insertCards(slow._id, game._id, {
        userId: 'b',
        handCards: [1, 2, 3, 4, 5],
        chosenCards: [1, 2, 3, 4, 5],
      });

      await runCronJob(STALLED);

      expect((await Players.findOneAsync(slow._id)).submitted).toBe(true);
      expect((await Players.findOneAsync(dead._id)).submitted).toBe(false);
      expect((await Players.findOneAsync(quick._id)).submitted).toBe(true);
      expect((await Games.findOneAsync(game._id)).timer).toBe(-1);
      expect(nextPhase).toHaveBeenCalledWith(game._id);
    });
  });
});

describe(RESUME, () => {
  beforeEach(() => vi.useFakeTimers());

  const stale = () => new Date(Date.now() - 2 * STALL_MS);
  const minimalSnapshot = (segment) => ({ segment, players: [], cards: [], deck: null });

  // Run the job, let every replay it started play out, and hand back its promises.
  async function sweep() {
    const replays = await runCronJob(RESUME);
    await vi.runAllTimersAsync();
    await Promise.all(replays);
    return replays;
  }

  function spyDispatchers() {
    return {
      game: vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue(),
      play: vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue(),
      respawn: vi.spyOn(GameState, 'nextRespawnPhaseAsync').mockResolvedValue(),
    };
  }

  const chatLines = async (gameId) =>
    (await Chat.find({ gameId }).fetchAsync()).map((c) => c.message);

  it('replays a turn whose driver died mid-register, and the turn runs to the next deal', async () => {
    stubBoard();
    const game = await insertGame({ gamePhase: GameState.PHASE.PROGRAM });
    const player = await insertPlayer(game._id, {
      submitted: true,
      cards: [-2, -2, -2, -2, -2],
    });
    // u-turn, turn-right, turn-left, turn-right, turn-left: five registers that leave the
    // robot on its square, so the replayed turn's outcome is easy to state.
    await insertCards(player._id, game._id, {
      handCards: [60, 61, 62, 63],
      chosenCards: [0, 6, 24, 7, 25],
    });
    await insertDeck(game._id, { cards: Array.from({ length: 30 }, (_, i) => 30 + i) });
    // Into PLAY for real — that claim takes the snapshot — but hold before register 1.
    const hold = vi.spyOn(GameState, 'nextPlayPhaseAsync').mockResolvedValue();
    const entering = GameState.nextGamePhaseAsync(game._id);
    await vi.runAllTimersAsync();
    await entering;
    hold.mockRestore();
    expect((await Games.findOneAsync(game._id)).segmentSnapshot.segment).toBe(GameState.PHASE.PLAY);
    // What a process dying in register 3 leaves behind: the robot has moved and taken
    // damage, the document says mid-turn, and nothing has claimed the game since.
    await Players.updateAsync(player._id, { $set: { position: { x: 3, y: 3 }, damage: 2 } });
    await Games.updateAsync(game._id, {
      $set: { playPhase: GameState.PLAY_PHASE.MOVE_BOTS, playPhaseCount: 3, lastStepAt: stale() },
    });

    await sweep();

    // Registers 1–5, repairs, the next deal: a fresh program phase, everything reset.
    expect(await Games.findOneAsync(game._id)).toMatchObject({
      gamePhase: GameState.PHASE.PROGRAM,
      programRound: 2,
      playPhaseCount: 5,
    });
    expect(await Players.findOneAsync(player._id)).toMatchObject({
      position: { x: 0, y: 0 },
      damage: 0,
      submitted: false,
      playedCardsCnt: 0,
    });
    const messages = await chatLines(game._id);
    expect(messages.filter((m) => m === RESUME_CHAT)).toHaveLength(1);
  });

  it('leaves a game whose last claim is recent alone', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      lastStepAt: new Date(Date.now() - STALL_MS / 2),
      segmentSnapshot: minimalSnapshot(GameState.PHASE.PLAY),
    });
    const d = spyDispatchers();

    await sweep();

    expect(d.play).not.toHaveBeenCalled();
    expect((await Games.findOneAsync(game._id)).step).toBe(0);
    expect(await chatLines(game._id)).toEqual([]);
  });

  it('leaves a program phase with someone still programming alone, however long they take', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.PROGRAM,
      lastStepAt: new Date(Date.now() - 100 * STALL_MS),
    });
    await insertPlayer(game._id, { submitted: true });
    await insertPlayer(game._id, { submitted: false });
    const d = spyDispatchers();

    await sweep();

    expect(d.game).not.toHaveBeenCalled();
    expect((await Games.findOneAsync(game._id)).step).toBe(0);
  });

  it('kicks a program phase where every living player has submitted', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.PROGRAM,
      timer: 0,
      lastStepAt: stale(),
    });
    await insertPlayer(game._id, { submitted: true });
    await insertPlayer(game._id, { submitted: false, lives: 0 });
    const d = spyDispatchers();

    await sweep();

    expect(d.game).toHaveBeenCalledWith(game._id);
    expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: -1, timerStartedAt: null });
  });

  it('leaves a respawn waiting on a human alone', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      lastStepAt: new Date(Date.now() - 100 * STALL_MS),
    });
    const d = spyDispatchers();

    await sweep();

    expect(d.game).not.toHaveBeenCalled();
    expect(d.respawn).not.toHaveBeenCalled();
    expect((await Games.findOneAsync(game._id)).step).toBe(0);
  });

  it('re-prepares the options for a respawn whose options were never written', async () => {
    stubBoard();
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
      lastStepAt: stale(),
    });
    const player = await insertPlayer(game._id, {
      userId: 'u1',
      start: { x: 0, y: 0 },
      position: { x: 0, y: 0 },
    });
    await Games.updateAsync(game._id, {
      $set: { respawnPlayerId: player._id, selectOptions: null },
    });

    // Not `sweep()`: the options start the robot's clock, and running every timer would run
    // that one out too and answer for the player.
    const replays = await runCronJob(RESUME);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(replays);

    const after = await Games.findOneAsync(game._id);
    expect(after.selectOptions).toHaveLength(4); // on its start square: every direction
    expect(after.respawnUserId).toBe('u1');
  });

  it('two sweeps in the same tick touch the game once', async () => {
    const game = await insertGame({
      gamePhase: GameState.PHASE.RESPAWN,
      respawnPlayerId: null,
      lastStepAt: stale(),
    });
    const d = spyDispatchers();

    const [a, b] = await Promise.all([runCronJob(RESUME), runCronJob(RESUME)]);
    await vi.runAllTimersAsync();
    await Promise.all([...a, ...b]);

    expect(d.game).toHaveBeenCalledTimes(1);
    expect((await Games.findOneAsync(game._id)).step).toBe(1); // the one touch
  });

  it('logs a failed replay, tells the players, and the job itself survives', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(GameState, 'resumeAsync').mockRejectedValue(new Error('simulated replay failure'));
    const game = await insertGame({ gamePhase: GameState.PHASE.PLAY, lastStepAt: stale() });

    await expect(sweep()).resolves.toHaveLength(1);

    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(game._id);
    expect(await chatLines(game._id)).toEqual([
      'The turn could not be resumed — the server will try again shortly.',
    ]);
  });

  it('is a no-op when nothing has stalled', async () => {
    await expect(sweep()).resolves.toEqual([]);
  });
});

describe(UNSTARTED, () => {
  beforeEach(() => vi.useFakeTimers());

  it('removes an unstarted game whose owner is still offline after the recheck', async () => {
    const owner = await user('owner', { online: false });
    const gameId = await Games.insertAsync({ userId: owner, started: false });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(gameId)).toBeUndefined();
  });

  // The job used to remove the game document alone, leaving its rows behind with nothing
  // left to find them by. It goes through the same `removeWithChildrenAsync` as cancelGame.
  it('removes the players, cards, deck and chat with the game', async () => {
    const owner = await user('owner', { online: false });
    const game = await insertGame({ userId: owner, started: false });
    const player = await insertPlayer(game._id, { userId: owner });
    await insertCards(player._id, game._id);
    await insertDeck(game._id);
    await Chat.insertAsync({ gameId: game._id, message: 'owner joined', submitted: Date.now() });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId: game._id }).countAsync()).toBe(0);
    expect(await Decks.find({ gameId: game._id }).countAsync()).toBe(0);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  it('keeps the game while the owner is online', async () => {
    const owner = await user('owner', { online: true });
    const gameId = await Games.insertAsync({ userId: owner, started: false });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(gameId)).toBeDefined();
  });

  it('keeps the game when the owner reconnects during the recheck window', async () => {
    const owner = await user('owner', { online: false });
    const gameId = await Games.insertAsync({ userId: owner, started: false });

    await runWithRecheck(UNSTARTED, () =>
      Meteor.users.updateAsync(owner, { $set: { 'status.online': true } })
    );

    expect(await Games.findOneAsync(gameId)).toBeDefined();
  });

  it('never touches a started game', async () => {
    const owner = await user('owner', { online: false });
    const gameId = await Games.insertAsync({ userId: owner, started: true });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(gameId)).toBeDefined();
  });

  it('leaves a game whose owner no longer exists', async () => {
    const gameId = await Games.insertAsync({ userId: 'deleted', started: false });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(gameId)).toBeDefined();
  });

  // What the start writes: the same claim as `advanceAsync` in collections/games.ts.
  const start = (gameId) =>
    Games.updateAsync(gameId, {
      $set: { started: true, gamePhase: GameState.PHASE.DEAL },
      $inc: { step: 1 },
    });

  // The job reads the open games once and then waits five seconds for each absent owner, so
  // a game further down the list can have started by the time it is reached. Its owner
  // dropping off after the start, a phone locked mid-match, must not take the match along.
  it('keeps a game that started while the job was waiting on another owner', async () => {
    await user('gone', { online: false });
    const owner = await user('owner', { online: true });
    const before = await insertGame({ userId: 'gone', started: false });
    const game = await insertGame({ userId: owner, started: false });
    const player = await insertPlayer(game._id, { userId: owner });
    await insertCards(player._id, game._id);

    const running = runCronJob(UNSTARTED);
    await vi.advanceTimersByTimeAsync(1);
    await start(game._id);
    await Meteor.users.updateAsync(owner, { $set: { 'status.online': false } });
    await vi.advanceTimersByTimeAsync(20_000);
    await running;

    expect(await Games.findOneAsync(before._id)).toBeUndefined();
    expect(await Games.findOneAsync(game._id)).toBeDefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    expect(await Cards.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  it('keeps a game that started during its own recheck', async () => {
    const owner = await user('owner', { online: false });
    const game = await insertGame({ userId: owner, started: false });
    await insertPlayer(game._id, { userId: owner });

    await runWithRecheck(UNSTARTED, () => start(game._id));

    expect(await Games.findOneAsync(game._id)).toBeDefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  // The other order: the start read the game before the job got there, and writes after the
  // job's claim but before the game is gone. The claim moved `step`, so the start's claim,
  // still holding the old one, has to lose instead of starting a game that is being removed.
  it('makes a start that read the game before the claim lose', async () => {
    const owner = await user('owner', { online: false });
    const game = await insertGame({ userId: owner, started: false });
    await insertPlayer(game._id, { userId: owner });
    const readByStart = await Games.findOneAsync(game._id);
    // The first removal waits for the start, so the game is still there when it writes.
    const removeChat = Chat.removeAsync.bind(Chat);
    let started;
    vi.spyOn(Chat, 'removeAsync').mockImplementationOnce(async (selector) => {
      started = await readByStart.advanceAsync({
        $set: { started: true, gamePhase: GameState.PHASE.DEAL },
      });
      return removeChat(selector);
    });

    await runWithRecheck(UNSTARTED);

    expect(started).toBe(false);
    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // A start that reads the game after the claim, while the job removes it: the real start
  // method, run whole in the pause right after the claim. Its claim holds the new `step`, so
  // only what the job's claim wrote can keep it from starting a game that is about to go.
  it('keeps a start that read the game after the claim from starting it', async () => {
    const owner = await loginAs({ _id: 'owner', status: { online: false } });
    const gameId = await Meteor.callAsync('createGame', { name: 'leaving' });
    const removeChat = Chat.removeAsync.bind(Chat);
    let started;
    vi.spyOn(Chat, 'removeAsync').mockImplementationOnce(async (selector) => {
      await loginAs(owner._id);
      await Meteor.callAsync('startGame', { gameId }).catch(() => {});
      started = (await Games.findOneAsync(gameId)).started;
      return removeChat(selector);
    });

    await runWithRecheck(UNSTARTED);

    expect(started).toBe(false);
    expect(await Games.findOneAsync(gameId)).toBeUndefined();
    expect(await Players.find({ gameId }).countAsync()).toBe(0);
    expect(await Cards.find({ gameId }).countAsync()).toBe(0);
    expect(await Decks.find({ gameId }).countAsync()).toBe(0);
  });

  // A message that read the game while its chat was open, and is written once the job has
  // cleared the chat but before the game itself is gone.
  it('leaves no message that lands between clearing the chat and removing the game', async () => {
    const owner = await user('owner', { online: false });
    const game = await insertGame({
      userId: owner,
      started: false,
      gamePhase: GameState.PHASE.IDLE,
    });
    await loginAs('talker');
    let cleared;
    const chatCleared = new Promise((resolve) => (cleared = resolve));
    let release;
    const removalHeld = new Promise((resolve) => (release = resolve));
    const removeChat = Chat.removeAsync.bind(Chat);
    vi.spyOn(Chat, 'removeAsync').mockImplementationOnce(async (selector) => {
      const removed = await removeChat(selector);
      cleared();
      await removalHeld;
      return removed;
    });
    const insertChat = Chat.insertAsync.bind(Chat);
    let job;
    vi.spyOn(Chat, 'insertAsync').mockImplementationOnce(async (doc) => {
      job = runWithRecheck(UNSTARTED);
      await chatCleared;
      return insertChat(doc);
    });

    const sent = Meteor.callAsync('addMessage', { gameId: game._id, message: 'still here?' });
    await expect(sent).rejects.toMatchObject({ error: 403 });
    release();
    await job;

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // An account with no `status` at all has never been through mizzao:user-status. Nothing
  // is known about it, so its game stays, and the games after it are still looked at.
  it('keeps the game of an owner with no presence record, and goes on to the next', async () => {
    await Meteor.users.insertAsync({ _id: 'unknown', profile: { name: 'unknown' } });
    const owner = await user('owner', { online: false });
    const kept = await Games.insertAsync({ userId: 'unknown', started: false });
    const gameId = await Games.insertAsync({ userId: owner, started: false });

    await runWithRecheck(UNSTARTED);

    expect(await Games.findOneAsync(kept)).toBeDefined();
    expect(await Games.findOneAsync(gameId)).toBeUndefined();
  });

  it('logs a game it could not remove and goes on to the next', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Chat, 'removeAsync').mockRejectedValueOnce(new Error('simulated failure'));
    const owner = await user('owner', { online: false });
    const failed = await Games.insertAsync({ userId: owner, started: false });
    const gameId = await Games.insertAsync({ userId: owner, started: false });

    const running = runCronJob(UNSTARTED);
    await vi.advanceTimersByTimeAsync(20_000);
    await running;

    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(failed);
    expect(await Games.findOneAsync(failed)).toBeDefined();
    expect(await Games.findOneAsync(gameId)).toBeUndefined();
  });
});

// How long the job lets a player stay offline before it takes the seat — see server/cron.ts.
const OFFLINE_GRACE_MS = 5 * 60 * 1000;

describe(ABANDONED, () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    // The job sits out the five minutes after boot (first test below). Startup ran earlier
    // in this file, at about the real time the fake clock starts from, so begin past it.
    vi.setSystemTime(Date.now() + BOOT_GRACE_MS);
    // The job keeps when it first saw each account offline, in memory, for the life of the
    // module. A tick with nobody offline forgets every one, so no test inherits another's.
    await runCronJob(ABANDONED);
  });

  // One test below overrides the grace through Meteor.settings; put it back either way.
  afterEach(() => setSettings());

  // One tick sees the player go; the next one, the grace later, takes the seat.
  async function runPastOfflineGrace(duringGrace = async () => {}) {
    await runCronJob(ABANDONED);
    await duringGrace();
    vi.setSystemTime(Date.now() + OFFLINE_GRACE_MS);
    await runCronJob(ABANDONED);
  }

  // mizzao:user-status marks every user offline in its own Meteor.startup, and clients
  // need seconds — after a long outage, minutes of DDP back-off — to reconnect. Without
  // the grace a restart could take every player out of every live game.
  it('does nothing for five minutes after boot, then works again', async () => {
    const boot = new Date('2026-08-27T12:00:00Z');
    vi.setSystemTime(boot);
    await runStartup();
    await user('a', { online: false });
    const game = await insertGame();
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });

    vi.setSystemTime(boot.getTime() + BOOT_GRACE_MS - 1000);
    await runCronJob(ABANDONED);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);

    // The tick inside the boot grace saw nobody, so this is the first to see ann go.
    vi.setSystemTime(boot.getTime() + BOOT_GRACE_MS - 1000 + OFFLINE_GRACE_MS);
    await runCronJob(ABANDONED);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);

    vi.setSystemTime(boot.getTime() + BOOT_GRACE_MS - 1000 + 2 * OFFLINE_GRACE_MS);
    await runCronJob(ABANDONED);
    expect(await Games.findOneAsync(game._id)).toBeUndefined();
  });

  // The default is measured against production's DDP back-off. A test run has no back-off
  // and no patience, so the grace is settable — test/e2e/settings.json drops it to ten
  // seconds, which is what lets an e2e run see this job work.
  it('takes a shorter grace from Meteor.settings.BOOT_GRACE_SEC', async () => {
    const boot = new Date('2026-08-27T12:00:00Z');
    vi.setSystemTime(boot);
    await runStartup();
    await user('a', { online: false });
    const game = await insertGame();
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });

    // Ten seconds in, the default grace would still be sitting this tick out, and the one
    // the offline grace later would be the first to see ann go.
    setSettings({ BOOT_GRACE_SEC: 10 });
    vi.setSystemTime(boot.getTime() + 10_000);
    await runCronJob(ABANDONED);
    vi.setSystemTime(boot.getTime() + 10_000 + OFFLINE_GRACE_MS);
    await runCronJob(ABANDONED);

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
  });

  // A browser crash or a computer restart comes back inside five minutes. Meanwhile the
  // game does not wait: a clock fills in random cards for a player who owes them.
  it('takes the seat only after five minutes offline', async () => {
    await user('a', { online: true });
    await user('b', { online: false, name: 'bob' });
    const game = await insertGame();
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });

    await runCronJob(ABANDONED);
    vi.setSystemTime(Date.now() + OFFLINE_GRACE_MS - 60_000);
    await runCronJob(ABANDONED);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);

    vi.setSystemTime(Date.now() + 60_000);
    await runCronJob(ABANDONED);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  // The time offline is one stretch: a player who came back starts from zero next time.
  it('keeps a player who comes back inside the grace, and counts again from zero', async () => {
    await user('a', { online: true });
    await user('b', { online: false });
    const game = await insertGame();
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });

    await runCronJob(ABANDONED);
    await Meteor.users.updateAsync('b', { $set: { 'status.online': true } });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await runCronJob(ABANDONED);
    await Meteor.users.updateAsync('b', { $set: { 'status.online': false } });
    vi.setSystemTime(Date.now() + 3 * 60_000);
    await runCronJob(ABANDONED);

    // Five minutes since bob was first seen offline, but two since he went again.
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // A row cannot be removed under a play segment, so the job waits for the program phase,
  // as a leave does. The time offline runs on while the turn plays.
  it('counts the time offline outside the program phase, and takes the seat back in it', async () => {
    await user('a', { online: true });
    await user('b', { online: false });
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
    });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);

    await Games.updateAsync(game._id, { $set: { gamePhase: GameState.PHASE.PROGRAM } });
    await runCronJob(ABANDONED);

    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  // A parked game is stuck outside the program phase, where nobody can leave it. Nothing
  // drives it any more, so the job takes it whole once every player has gone, a robot out
  // of lives too.
  it('removes a parked game with its rows when every player has gone, in any phase', async () => {
    await user('a', { online: false });
    await user('b', { online: false });
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
      resumeAttempts: MAX_RESUME_ATTEMPTS,
    });
    for (const userId of ['a', 'b']) {
      const lives = userId === 'b' ? 0 : 3;
      const player = await insertPlayer(game._id, { userId, name: userId, lives });
      await insertCards(player._id, game._id, { userId });
    }
    await insertDeck(game._id);

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    for (const rows of [Players, Cards, Decks, Chat, JoinRequests]) {
      expect(await rows.find({ gameId: game._id }).countAsync()).toBe(0);
    }
  });

  // Whole or not at all: the player still online could not leave it, and waits for an admin.
  it('leaves a parked game alone while one of its players is online', async () => {
    await user('a', { online: true });
    await user('b', { online: false });
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
      resumeAttempts: MAX_RESUME_ATTEMPTS,
    });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // The replay cap stops the sweep and the nudge, not a player's answer or a clock: a
  // parked game one of those drove again has its driver, until it goes a stall with no step.
  it('leaves a parked game alone while it still takes steps', async () => {
    await user('a', { online: false });
    await user('b', { online: false });
    const game = await insertGame({
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
      resumeAttempts: MAX_RESUME_ATTEMPTS,
    });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });

    // A step a second before the tick that would take the game.
    const lastStepAt = () => new Date(Date.now() + OFFLINE_GRACE_MS - 1000);
    await runPastOfflineGrace(() =>
      Games.updateAsync(game._id, { $set: { lastStepAt: lastStepAt() } })
    );

    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // Nothing is known about an account with no `status`, so it is not taken for gone.
  it('keeps the seat of a player with no presence record', async () => {
    await Meteor.users.insertAsync({ _id: 'a', profile: { name: 'ann' } });
    const game = await insertGame();
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });

    await runPastOfflineGrace();

    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  // An eliminated player has nothing left to do and may well close the tab. Their seat is
  // the game they played, so the job leaves it.
  it('keeps the seat of a robot out of lives', async () => {
    await user('a', { online: true, name: 'ann' });
    await user('b', { online: false, name: 'bob' });
    await user('c', { online: false, name: 'cy' });
    const game = await insertGame({ userId: 'a', author: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob' });
    await insertPlayer(game._id, { userId: 'c', name: 'cy', lives: 0 });

    await runPastOfflineGrace();

    const names = (await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.name);
    expect(names).toEqual(['ann', 'cy']);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toEqual(['bob disconnected and left the game']);
  });

  it('removes a game with its rows when every player has gone', async () => {
    await user('a', { online: false });
    await user('b', { online: false });
    const game = await insertGame();
    for (const userId of ['a', 'b']) {
      const player = await insertPlayer(game._id, { userId, name: userId });
      await insertCards(player._id, game._id, { userId, handCards: [1, 2] });
    }
    await insertDeck(game._id);
    await Chat.insertAsync({ gameId: game._id, message: 'Game started', submitted: Date.now() });

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toBeUndefined();
    for (const rows of [Players, Cards, Decks, Chat]) {
      expect(await rows.find({ gameId: game._id }).countAsync()).toBe(0);
    }
    // A game nobody won moves neither list.
    expect(await Highscores.find().countAsync()).toBe(0);
  });

  // Neither the seats nor the board's minimum hand out a win: the one left plays on.
  it.each([1, 2])(
    'lets the last player still connected play on, with no winner (board minimum %i)',
    async (min_player) => {
      await user('a', { online: true, name: 'ann' });
      await user('b', { online: false, name: 'bob' });
      const game = await insertGame({ min_player });
      await insertPlayer(game._id, { userId: 'a', name: 'ann' });
      await insertPlayer(game._id, { userId: 'b', name: 'bob' });

      await runPastOfflineGrace();

      const gameDoc = await Games.findOneAsync(game._id);
      expect(gameDoc.gamePhase).toBe(GameState.PHASE.PROGRAM);
      expect(gameDoc.winner).toBeUndefined();
      expect(gameDoc.winnerUserId).toBeUndefined();
      expect((await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.name)).toEqual([
        'ann',
      ]);
      expect(await Highscores.find().countAsync()).toBe(0);
    }
  );

  it.each([1, 2])('lets a solo game continue (board minimum %i)', async (min_player) => {
    await user('a', { online: true });
    const game = await insertGame({ min_player });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  it('ignores a game that is over: its players keep their rows', async () => {
    await user('a', { online: false });
    const game = await insertGame({ gamePhase: GameState.PHASE.ENDED, winner: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });

    await runPastOfflineGrace();

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(1);
  });

  // The chat line used to be the job's only act: the row stayed, and the line repeated
  // once a minute until the game ended. Now it is true.
  it('removes a disconnected player, with their cards back in the deck', async () => {
    await user('a', { online: true });
    await user('b', { online: false, name: 'bob' });
    await user('c', { online: true });
    const game = await insertGame({ userId: 'a', author: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann' });
    const bob = await insertPlayer(game._id, { userId: 'b', name: 'bob' });
    await insertPlayer(game._id, { userId: 'c', name: 'cat' });
    await insertCards(bob._id, game._id, {
      userId: 'b',
      handCards: [11, 12],
      chosenCards: [20, -1, -1, -1, -1],
    });
    await insertDeck(game._id, { cards: [1] });

    await runPastOfflineGrace();

    const chat = await Chat.find({ gameId: game._id }).fetchAsync();
    expect(chat.map((c) => c.message)).toEqual(['bob disconnected and left the game']);
    expect(await Players.findOneAsync(bob._id)).toBeUndefined();
    expect(await Cards.find({ gameId: game._id, userId: 'b' }).countAsync()).toBe(0);
    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect([...deck.cards].sort((x, y) => x - y)).toEqual([1, 11, 12, 20]);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect((await Games.findOneAsync(game._id)).winner).toBeUndefined();
  });

  // A removal for being offline is a leave in every respect: back through a request, the
  // player would come back with a new robot.
  it('keeps a player it removed out of the game', async () => {
    await user('a', { online: true, name: 'ann' });
    await user('b', { online: false, name: 'bob' });
    const game = await insertGame({ userId: 'a', author: 'ann', deckSize: 84 });
    await insertPlayer(game._id, { userId: 'a', name: 'ann', robotId: '0' });
    // The name the seat was taken under; the account's current one goes on the row.
    await insertPlayer(game._id, { userId: 'b', name: 'bobby', robotId: '1' });

    await runPastOfflineGrace();

    expect(await Players.findOneAsync({ gameId: game._id, userId: 'b' })).toBeUndefined();
    expect(await JoinRequests.findOneAsync(joinRequestId(game._id, 'b'))).toEqual({
      _id: joinRequestId(game._id, 'b'),
      gameId: game._id,
      userId: 'b',
      name: 'bob',
      status: JOIN_REQUEST_STATUS.LEFT,
      askedAt: expect.any(Number),
      answeredAt: expect.any(Number),
    });
    await loginAs({ _id: 'b', profile: { name: 'bob' } });
    await expect(Meteor.callAsync('requestJoin', { gameId: game._id })).rejects.toMatchObject({
      error: 409,
      reason: 'You already asked to join this game.',
    });
  });

  // The same removal as a leave, so the same hand-on: the living player with the lowest robot.
  it('hands the game of an owner gone for five minutes to the next player', async () => {
    await user('a', { online: false, name: 'ann' });
    await user('b', { online: true, name: 'bob' });
    await user('c', { online: true, name: 'cy' });
    const game = await insertGame({ userId: 'a', author: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann', robotId: '0' });
    await insertPlayer(game._id, { userId: 'b', name: 'bob', robotId: '2' });
    await insertPlayer(game._id, { userId: 'c', name: 'cy', robotId: '1' });

    await runCronJob(ABANDONED);
    vi.setSystemTime(Date.now() + OFFLINE_GRACE_MS - 60_000);
    await runCronJob(ABANDONED);
    // Offline for less than five minutes, the owner is still the owner.
    expect((await Games.findOneAsync(game._id)).userId).toBe('a');

    vi.setSystemTime(Date.now() + 60_000);
    await runCronJob(ABANDONED);

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'c', author: 'cy' });
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toEqual(['ann disconnected and left the game', 'cy is now the game owner']);
  });

  // Out of lives, the owner keeps the seat, but nobody at the table could answer a request.
  it('hands the game of an owner out of lives gone for five minutes to a living player, and keeps the seat', async () => {
    await user('a', { online: false, name: 'ann' });
    await user('b', { online: true, name: 'bob' });
    await user('c', { online: true, name: 'cy' });
    const game = await insertGame({ userId: 'a', author: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann', robotId: '0', lives: 0 });
    await insertPlayer(game._id, { userId: 'b', name: 'bob', robotId: '2' });
    await insertPlayer(game._id, { userId: 'c', name: 'cy', robotId: '1' });

    await runCronJob(ABANDONED);
    vi.setSystemTime(Date.now() + OFFLINE_GRACE_MS - 60_000);
    await runCronJob(ABANDONED);
    expect((await Games.findOneAsync(game._id)).userId).toBe('a');

    vi.setSystemTime(Date.now() + 60_000);
    await runCronJob(ABANDONED);
    // ann is no longer the owner, so the next tick has nothing to do.
    vi.setSystemTime(Date.now() + 60_000);
    await runCronJob(ABANDONED);

    expect(await Games.findOneAsync(game._id)).toMatchObject({ userId: 'c', author: 'cy' });
    const names = (await Players.find({ gameId: game._id }).fetchAsync()).map((p) => p.name);
    expect(names).toEqual(['ann', 'bob', 'cy']);
    const messages = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(messages).toEqual(['cy is now the game owner']);
  });

  // Handed to another robot out of lives, the game would go back and forth a tick at a time.
  it('keeps an owner out of lives when nobody else is living', async () => {
    await user('a', { online: false, name: 'ann' });
    await user('b', { online: false, name: 'bob' });
    const game = await insertGame({ userId: 'a', author: 'ann' });
    await insertPlayer(game._id, { userId: 'a', name: 'ann', robotId: '0', lives: 0 });
    await insertPlayer(game._id, { userId: 'b', name: 'bob', robotId: '1', lives: 0 });

    await runPastOfflineGrace();
    vi.setSystemTime(Date.now() + 60_000);
    await runCronJob(ABANDONED);

    expect(await Games.findOneAsync(game._id)).toEqual(game);
    expect(await Players.find({ gameId: game._id }).countAsync()).toBe(2);
    expect(await Chat.find({ gameId: game._id }).countAsync()).toBe(0);
  });

  it('marks users inactive for more than thirty minutes as offline', async () => {
    const stale = new Date(Date.now() - 45 * 60 * 1000);
    const recent = new Date(Date.now() - 5 * 60 * 1000);
    await user('stale', { online: true, lastActivity: stale });
    await user('recent', { online: true, lastActivity: recent });

    await runCronJob(ABANDONED);

    expect((await Meteor.users.findOneAsync('stale')).status.online).toBe(false);
    expect((await Meteor.users.findOneAsync('recent')).status.online).toBe(true);
  });
});
