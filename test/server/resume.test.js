// The sweep's selection on its own: which games resumeStalledTurnsAsync hands to
// GameState.resumeAsync and which it leaves alone. What resumeAsync then does to a game is
// test/both/gamestate.test.js's business; the cron wiring is test/server/cron.test.js's.
// At the end, the boot's other repair: the programming and respawn clocks a restart lost;
// and the boot grace the server hands the deal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakeCollections } from '../setup.js';
import { insertCards, insertDeck, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { stubBoard } from '../helpers/board.js';
import { RESPAWN_SECONDS } from '../../both/clock.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Chat } from '../../collections/chat.ts';
import { markBooted } from '../../server/boot.ts';
import { Games, MAX_RESUME_ATTEMPTS } from '../../collections/games.ts';
import { JoinRequests, joinRequestId } from '../../collections/joinRequests.ts';
import { Players } from '../../collections/players.ts';
import {
  needsDriver,
  nudgeGameAsync,
  rescheduleProgramTimersAsync,
  rescheduleRespawnClocksAsync,
  resumeStalledTurnsAsync,
  STALL_MS,
} from '../../server/resume.ts';

const { DEAL, PLAY, PROGRAM, RESPAWN, IDLE, ENDED } = GameState.PHASE;
const NOW = new Date('2026-08-27T12:00:00Z');
const ago = (ms) => new Date(NOW.getTime() - ms);
const sweep = () => resumeStalledTurnsAsync({ now: NOW });

beforeEach(() => resetFakeCollections());
afterEach(() => vi.restoreAllMocks());

describe('needsDriver', () => {
  it.each([
    [DEAL, {}, true],
    [PLAY, {}, true],
    // Handed over: whether everyone has submitted takes the Players, so resumeAsync decides.
    [PROGRAM, {}, true],
    [RESPAWN, { respawnPlayerId: null }, true],
    [RESPAWN, { respawnPlayerId: 'p1', selectOptions: null }, true],
    [RESPAWN, { respawnPlayerId: 'p1', selectOptions: [{ x: 1, y: 1 }] }, false],
    [IDLE, {}, false],
    [ENDED, {}, false],
  ])('%s %j → %s', (gamePhase, rest, expected) => {
    expect(needsDriver({ gamePhase, ...rest })).toBe(expected);
  });

  // Options on the table are the player's move only while the robot's clock runs.
  it.each([
    ['a clock with a millisecond left', RESPAWN_SECONDS * 1000 - 1, false],
    ['a clock that has just run out', RESPAWN_SECONDS * 1000, true],
    ['a clock long past', RESPAWN_SECONDS * 5000, true],
  ])('respawn with options on the table and %s → %s', (_clock, elapsedMs, expected) => {
    const waiting = {
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      respawnClockAt: ago(elapsedMs),
    };

    expect(needsDriver(waiting, NOW.getTime())).toBe(expected);
  });

  it('a respawn with options and no clock is never the server’s to drive', () => {
    const waiting = {
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      respawnClockAt: null,
    };

    expect(needsDriver(waiting, NOW.getTime() + 1e9)).toBe(false);
  });
});

describe('resumeStalledTurnsAsync', () => {
  const spyResume = () => vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();

  it('hands over a started game whose last claim is older than the threshold', async () => {
    const resume = spyResume();
    const game = await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS + 1) });

    const replays = await sweep();

    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(game._id);
    expect(replays).toHaveLength(1);
  });

  it('leaves a game whose last claim is within the threshold — the boundary included', async () => {
    const resume = spyResume();
    await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS - 1) });
    await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS) }); // $lt: not yet

    expect(await sweep()).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
  });

  it('never sweeps a game that has made no claim yet', async () => {
    const resume = spyResume();
    // Created or backfilled before its first claim: nothing to restore it from either.
    await insertGame({ gamePhase: PLAY, lastStepAt: null });
    await insertGame({ gamePhase: PLAY }); // the field missing altogether

    expect(await sweep()).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
  });

  it('never sweeps a game that has not started or has ended', async () => {
    const resume = spyResume();
    await insertGame({ gamePhase: IDLE, started: false, lastStepAt: ago(STALL_MS * 10) });
    await insertGame({ gamePhase: ENDED, winner: 'ann', lastStepAt: ago(STALL_MS * 10) });

    expect(await sweep()).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
  });

  it('leaves a respawn waiting on a human, however long the human takes', async () => {
    const resume = spyResume();
    await insertGame({
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      lastStepAt: ago(STALL_MS * 100),
    });
    const noOptions = await insertGame({
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: null,
      lastStepAt: ago(STALL_MS * 100),
    });

    await sweep();

    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(noOptions._id);
  });

  // The clock on a reentering robot's choice ends in a timeout, and a timeout dies with its
  // process. Past the clock, the options on the table are waiting on the server.
  it('hands over a respawn whose clock has run out, and leaves one still running', async () => {
    const resume = spyResume();
    const waiting = {
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
      lastStepAt: ago(STALL_MS * 2),
    };
    const past = await insertGame({ ...waiting, respawnClockAt: ago(RESPAWN_SECONDS * 1000) });
    await insertGame({ ...waiting, respawnClockAt: ago(RESPAWN_SECONDS * 1000 - 1) });
    // The clock is read against the sweep's own `now`, as the stall is.
    await insertGame({ ...waiting, respawnClockAt: new Date(NOW.getTime() + 1) });

    await sweep();

    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(past._id);
  });

  it('measures the stall from the `now` it is given', async () => {
    const resume = spyResume();
    const game = await insertGame({ gamePhase: DEAL, lastStepAt: NOW });

    await resumeStalledTurnsAsync({ now: new Date(NOW.getTime() + STALL_MS) });
    expect(resume).not.toHaveBeenCalled();
    await resumeStalledTurnsAsync({ now: new Date(NOW.getTime() + STALL_MS + 1) });
    expect(resume).toHaveBeenCalledWith(game._id);
  });

  it('returns one promise per game, each settling even when its replay fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS * 2) });
    const fine = await insertGame({ gamePhase: DEAL, lastStepAt: ago(STALL_MS * 2) });
    vi.spyOn(GameState, 'resumeAsync').mockImplementation(async (gameId) => {
      if (gameId === failing._id) throw new Error('simulated replay failure');
    });

    const replays = await sweep();
    expect(replays).toHaveLength(2);
    await expect(Promise.all(replays)).resolves.toEqual([undefined, undefined]);

    // The failure is logged with the gameId and told to that game's players — and only
    // that game's.
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toContain(failing._id);
    expect((await Chat.find({ gameId: failing._id }).fetchAsync()).map((c) => c.message)).toEqual([
      'The turn could not be resumed — the server will try again shortly.',
    ]);
    expect(await Chat.find({ gameId: fine._id }).countAsync()).toBe(0);
  });

  it('is a no-op with nothing stalled', async () => {
    const resume = spyResume();

    expect(await sweep()).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
  });
});

// The cap on replay attempts. A failed attempt has already stamped `lastStepAt`, so
// without a cap the sweep picks the same game up every minute for as long as a player
// stays online — see MAX_RESUME_ATTEMPTS.
describe('the replay attempt cap', () => {
  const RETRY_LINE = 'The turn could not be resumed — the server will try again shortly.';
  const CAPPED_LINE =
    'The turn could not be resumed after 3 attempts. The game is parked; it will be ended when everyone leaves.';

  const failingGame = async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS * 2) });
  };
  const failEveryReplay = () =>
    vi.spyOn(GameState, 'resumeAsync').mockRejectedValue(new Error('simulated replay failure'));
  const attemptsOn = async (gameId) => (await Games.findOneAsync(gameId)).resumeAttempts;
  const chatOn = async (gameId) => (await Chat.find({ gameId }).fetchAsync()).map((c) => c.message);
  // The sweep hands over promises; the count is written inside them.
  const sweepAndWait = async () => await Promise.all(await sweep());

  it('counts a failed replay on the game', async () => {
    const game = await failingGame();
    failEveryReplay();

    await sweepAndWait();
    expect(await attemptsOn(game._id)).toBe(1);

    await sweepAndWait();
    expect(await attemptsOn(game._id)).toBe(2);
  });

  it('stops sweeping a game at the cap, and says so once', async () => {
    const game = await failingGame();
    const resume = failEveryReplay();

    for (let i = 0; i < MAX_RESUME_ATTEMPTS + 2; i++) await sweepAndWait();

    expect(resume).toHaveBeenCalledTimes(MAX_RESUME_ATTEMPTS);
    expect(await attemptsOn(game._id)).toBe(MAX_RESUME_ATTEMPTS);
    // The last attempt says the game is parked; the ones before it promise another try.
    expect(await chatOn(game._id)).toEqual([RETRY_LINE, RETRY_LINE, CAPPED_LINE]);
  });

  // A game in a segment with no snapshot of it has nothing to replay from. Counted as a
  // failed replay, it is parked after the last attempt like any other, and the cron job
  // for abandoned games can end it; returned as nothing to do, it was swept every minute
  // for good, with not a word in the chat.
  it.each([PLAY, DEAL])(
    'parks a game in %s with no snapshot to replay from, as any failing replay',
    async (gamePhase) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const game = await insertGame({ gamePhase, lastStepAt: ago(STALL_MS * 2) });

      for (let i = 0; i < MAX_RESUME_ATTEMPTS + 1; i++) await sweepAndWait();

      expect(await attemptsOn(game._id)).toBe(MAX_RESUME_ATTEMPTS);
      expect(await chatOn(game._id)).toEqual([RETRY_LINE, RETRY_LINE, CAPPED_LINE]);
      // Nothing was replayed: the game is where it stalled.
      expect(await Games.findOneAsync(game._id)).toMatchObject({ gamePhase, step: 0 });
    }
  );

  it('forgets earlier failures once a replay gets through', async () => {
    const game = await failingGame();
    failEveryReplay();
    await sweepAndWait();
    expect(await attemptsOn(game._id)).toBe(1);

    vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
    await sweepAndWait();

    expect(await attemptsOn(game._id)).toBeUndefined();
  });
});

// A board taken out of the catalog while a game sits on it: nowhere for a robot to land,
// so the game ends instead of being replayed, from the sweep and from the nudge alike.
describe('a game whose board is gone', () => {
  const GONE_LINE = 'Board gone_board is no longer available; the game has ended';
  const chatOn = async (gameId) => (await Chat.find({ gameId }).fetchAsync()).map((c) => c.message);

  it('is ended by the sweep, not replayed, and never counted as a failed replay', async () => {
    const resume = vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
    const game = await insertGame({
      gamePhase: PLAY,
      lastStepAt: ago(STALL_MS * 2),
      boardName: 'gone_board',
      step: 2,
    });
    const other = await insertGame({ gamePhase: PLAY, lastStepAt: ago(STALL_MS * 2) });

    await Promise.all(await sweep());

    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(other._id);
    const ended = await Games.findOneAsync(game._id);
    expect(ended).toMatchObject({ gamePhase: ENDED, winner: 'Nobody', boardName: 'gone_board' });
    expect(ended.resumeAttempts).toBeUndefined();
    expect(await chatOn(game._id)).toEqual([GONE_LINE]);
    // Ended is not a state the sweep answers for, so the next tick leaves it alone (and
    // still hands over the other game, which nothing has changed).
    await Promise.all(await sweep());
    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume).not.toHaveBeenCalledWith(game._id);
    expect(await chatOn(game._id)).toEqual([GONE_LINE]);
  });

  it('is ended by a reconnecting player too, without a replay', async () => {
    const BOOT = new Date('2026-08-27T12:00:00Z');
    markBooted(BOOT.getTime());
    try {
      const resume = vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
      const game = await insertGame({
        gamePhase: PLAY,
        lastStepAt: new Date(BOOT.getTime() - 1),
        boardName: 'gone_board',
      });
      await insertPlayer(game._id, { userId: 'u1' });

      await expect(nudgeGameAsync(game._id, 'u1')).resolves.toBe(false);

      expect(resume).not.toHaveBeenCalled();
      expect(await Games.findOneAsync(game._id)).toMatchObject({
        gamePhase: ENDED,
        winner: 'Nobody',
      });
      expect(await chatOn(game._id)).toEqual([GONE_LINE]);
    } finally {
      markBooted(0);
    }
  });
});

// The short circuit the sweep cannot offer: a player opening the board says "I am here"
// before `lastStepAt` has aged STALL_MS and before the cron's next tick. It gives that up
// only for a claim older than this process's boot, which no driver in this process can have
// written — see the comment on nudgeGameAsync.
describe('nudgeGameAsync', () => {
  const BOOT = new Date('2026-08-27T12:00:00Z');
  const beforeBoot = new Date(BOOT.getTime() - 1);
  const afterBoot = new Date(BOOT.getTime() + 1);

  const spyResume = () => vi.spyOn(GameState, 'resumeAsync').mockResolvedValue();
  const stalledGame = (overrides = {}) =>
    insertGame({ gamePhase: PLAY, lastStepAt: beforeBoot, ...overrides });

  beforeEach(() => markBooted(BOOT.getTime()));
  afterEach(() => markBooted(0));

  it('resumes at once for a player of the game, without waiting out the threshold', async () => {
    const resume = spyResume();
    const game = await stalledGame();
    await insertPlayer(game._id, { userId: 'u1' });

    await expect(nudgeGameAsync(game._id, 'u1')).resolves.toBe(true);

    expect(resume).toHaveBeenCalledWith(game._id);
    // The sweep would still be sitting this one out: the claim is one millisecond old.
    vi.spyOn(GameState, 'resumeAsync').mockClear();
    expect(await resumeStalledTurnsAsync({ now: beforeBoot })).toHaveLength(0);
  });

  it('declines for a logged-in onlooker who is not a player of the game', async () => {
    const resume = spyResume();
    const game = await stalledGame();
    await insertPlayer(game._id, { userId: 'someone-else' });

    await expect(nudgeGameAsync(game._id, 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines when nobody is logged in', async () => {
    const resume = spyResume();
    const game = await stalledGame();
    await insertPlayer(game._id, { userId: 'u1' });

    await expect(nudgeGameAsync(game._id, null)).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines when the last claim is not older than boot — the boundary included', async () => {
    const resume = spyResume();
    const atBoot = await stalledGame({ lastStepAt: BOOT });
    const since = await stalledGame({ lastStepAt: afterBoot });
    await insertPlayer(atBoot._id, { userId: 'u1' });
    await insertPlayer(since._id, { userId: 'u1' });

    await expect(nudgeGameAsync(atBoot._id, 'u1')).resolves.toBe(false);
    await expect(nudgeGameAsync(since._id, 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines a game that has never been claimed, which has no snapshot to restore', async () => {
    const resume = spyResume();
    const game = await stalledGame({ lastStepAt: null });
    await insertPlayer(game._id, { userId: 'u1' });

    await expect(nudgeGameAsync(game._id, 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines a game that is waiting on a human, or on nothing at all', async () => {
    const resume = spyResume();
    const respawning = await stalledGame({
      gamePhase: RESPAWN,
      respawnPlayerId: 'p1',
      selectOptions: [{ x: 1, y: 1 }],
    });
    const over = await stalledGame({ gamePhase: ENDED });
    await insertPlayer(respawning._id, { userId: 'u1' });
    await insertPlayer(over._id, { userId: 'u1' });

    await expect(nudgeGameAsync(respawning._id, 'u1')).resolves.toBe(false);
    await expect(nudgeGameAsync(over._id, 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines a game that has used up its replay attempts', async () => {
    const resume = spyResume();
    const game = await stalledGame({ resumeAttempts: MAX_RESUME_ATTEMPTS });
    await insertPlayer(game._id, { userId: 'u1' });

    await expect(nudgeGameAsync(game._id, 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('declines a game that is not there', async () => {
    const resume = spyResume();
    await expect(nudgeGameAsync('gone', 'u1')).resolves.toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  // After a restart every open board subscribes again at once. With one failure counted
  // already and nothing to replay from, the players' nudges all fail together: one of them
  // is the last attempt and says the game is parked, one promises another try, and none
  // counts past the cap.
  it('counts failures that land together one by one, up to the cap', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const game = await stalledGame({ resumeAttempts: 1 });
    for (const userId of ['u1', 'u2', 'u3']) await insertPlayer(game._id, { userId });

    await Promise.all(['u1', 'u2', 'u3'].map((userId) => nudgeGameAsync(game._id, userId)));

    const lines = (await Chat.find({ gameId: game._id }).fetchAsync()).map((c) => c.message);
    expect(lines.sort()).toEqual(
      [
        'The turn could not be resumed — the server will try again shortly.',
        'The turn could not be resumed after 3 attempts. The game is parked; it will be ended when everyone leaves.',
      ].sort()
    );
    expect((await Games.findOneAsync(game._id)).resumeAttempts).toBe(MAX_RESUME_ATTEMPTS);
  });
});

// A clock is a timeout in the process that armed it, so a restart loses every one. Each
// case seeds one player who has submitted, so nothing is force-submitted after the expiry
// and the clock's own `timer: 0` write is what the test reads.
describe('rescheduleProgramTimersAsync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  async function runningClock(startedMsAgo, overrides = {}) {
    const game = await insertGame({ timer: 1, timerStartedAt: ago(startedMsAgo), ...overrides });
    await insertPlayer(game._id, { submitted: true });
    return game;
  }
  const timerOf = async (game) => (await Games.findOneAsync(game._id)).timer;

  it('fires a clock with 10 s left after 10 s', async () => {
    const game = await runningClock(20_000);

    await rescheduleProgramTimersAsync();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(await timerOf(game)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Games.findOneAsync(game._id)).toMatchObject({ timer: 0, timerStartedAt: null });
  });

  it('gives a 90-second clock the rest of its own length', async () => {
    const game = await runningClock(20_000, { timedRounds: true, roundSeconds: 90 });

    await rescheduleProgramTimersAsync();

    await vi.advanceTimersByTimeAsync(69_999);
    expect(await timerOf(game)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await timerOf(game)).toBe(0);
  });

  it('fires a clock that ran out while the server was down at once', async () => {
    const game = await runningClock(45_000);

    await rescheduleProgramTimersAsync();

    await vi.advanceTimersByTimeAsync(0);
    expect(await timerOf(game)).toBe(0);
  });

  it('leaves every game without a running program clock alone', async () => {
    await runningClock(20_000, { gamePhase: DEAL });
    await runningClock(20_000, { gamePhase: ENDED });
    await runningClock(20_000, { started: false });
    await runningClock(20_000, { timer: 0 });
    await runningClock(20_000, { timer: -1 });
    await insertGame({ timer: 1, timerStartedAt: null });

    await rescheduleProgramTimersAsync();

    expect(vi.getTimerCount()).toBe(0);
  });
});

// The same repair for the clock on a reentering robot's choice. The robot here stands on
// its archive and owes only its direction, so the clock's end is one write to read: it
// faces up and is back in the race.
describe('rescheduleRespawnClocksAsync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    stubBoard();
    // What follows the reentry is the phase machine's own business.
    vi.spyOn(GameState, 'nextGamePhaseAsync').mockResolvedValue();
  });
  afterEach(() => vi.useRealTimers());

  // Started long enough ago that 10 s are left.
  const TEN_LEFT = (RESPAWN_SECONDS - 10) * 1000;

  async function choosing(startedMsAgo, overrides = {}) {
    const game = await insertGame({
      gamePhase: RESPAWN,
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
      selectOptions: [{ x: 2, y: 1, dir: GameLogic.UP }],
      respawnClockAt: ago(startedMsAgo),
      ...overrides,
    });
    const robot = await insertPlayer(game._id, {
      needsRespawn: true,
      position: { x: 2, y: 2 },
      direction: GameLogic.DOWN,
    });
    await Games.updateAsync(game._id, { $set: { respawnPlayerId: robot._id } });
    return robot._id;
  }
  const reentered = async (robotId) => !(await Players.findOneAsync(robotId)).needsRespawn;

  it('answers a clock with 10 s left after 10 s', async () => {
    const robotId = await choosing(TEN_LEFT);

    await rescheduleRespawnClocksAsync();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(await reentered(robotId)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Players.findOneAsync(robotId)).toMatchObject({
      direction: GameLogic.UP,
      needsRespawn: false,
    });
  });

  it('answers a clock that ran out while the server was down at once', async () => {
    const robotId = await choosing(45_000);

    await rescheduleRespawnClocksAsync();

    await vi.advanceTimersByTimeAsync(10);
    expect(await reentered(robotId)).toBe(true);
  });

  it('leaves every game without a running respawn clock alone', async () => {
    await choosing(TEN_LEFT, { gamePhase: PROGRAM });
    await choosing(TEN_LEFT, { gamePhase: ENDED });
    await choosing(TEN_LEFT, { started: false });
    await choosing(TEN_LEFT, { respawnClockAt: null });
    // No options yet: computing them is what schedules the clock's end.
    await choosing(TEN_LEFT, { selectOptions: null });

    await rescheduleRespawnClocksAsync();

    expect(vi.getTimerCount()).toBe(0);
  });
});

// The deal seats an approved guest only while the guest is online, but after a restart
// everybody reads as offline until their browser is back. server/boot.ts hands the deal the
// same grace the abandoned-game job sits out, so the boot sweep's replayed deal takes no seat.
describe('the boot grace the deal is handed', () => {
  const BOOT = new Date('2026-08-27T12:00:00Z');
  const GRACE_MS = 5 * 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    markBooted(BOOT.getTime());
  });
  afterEach(() => {
    markBooted(0);
    vi.useRealTimers();
  });

  // Resolves to how many of the game's requests the deal left.
  async function dealWithOfflineGuest() {
    stubBoard().startpoints = [0, 1].map((x) => ({ x, y: 5, direction: GameLogic.UP }));
    const game = await insertGame({ gamePhase: DEAL });
    const robot = await insertPlayer(game._id, { userId: 'ann', robotId: '0' });
    await insertCards(robot._id, game._id, { userId: 'ann' });
    await insertDeck(game._id, { cards: Array.from({ length: 84 }, (_, i) => i) });
    await Meteor.users.insertAsync({ _id: 'gus', profile: { name: 'gus' }, status: {} });
    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'gus'),
      gameId: game._id,
      userId: 'gus',
      name: 'gus',
      status: 'approved',
      askedAt: 1,
      answeredAt: 2,
    });
    const p = GameState.nextGamePhaseAsync(game._id);
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(await Players.findOneAsync({ userId: 'gus' })).toBeUndefined();
    return JoinRequests.find({ gameId: game._id }).countAsync();
  }

  it('keeps an offline guest’s request inside it and drops the request after it', async () => {
    vi.setSystemTime(BOOT.getTime() + GRACE_MS - 2000);
    expect(await dealWithOfflineGuest()).toBe(1);

    resetFakeCollections();
    vi.setSystemTime(BOOT.getTime() + GRACE_MS);
    expect(await dealWithOfflineGuest()).toBe(0);
  });
});
