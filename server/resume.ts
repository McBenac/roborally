// The sweep behind the `Recover stalled turns` cron job. Every claim in the turn chain
// stamps `lastStepAt` on the game document (see `advanceAsync` in collections/games.ts);
// a started game whose stamp is older than STALL_MS has lost its driver — the process
// died, or a deploy replaced it — and is handed to `GameState.resumeAsync`, which knows
// what re-entry means for the phase the game is in.
//
// Only server-driven states count. PROGRAM with players still programming is a human's
// move and is never swept, however long the human takes; so is RESPAWN with options on the
// table, until the robot's clock is past. What can stall is a deal or a play segment, a
// respawn whose options were never written or whose clock ran out with nobody to answer
// for the player, or a program phase where everyone has submitted and nobody drove on.
//
// The other thing a dead process loses is a running clock, the programming one or a
// respawn's; the boot puts those back too (`rescheduleProgramTimersAsync`,
// `rescheduleRespawnClocksAsync`).
import { BoardBox } from '../both/board_box.ts';
import { scheduleAutoSubmit } from '../both/cardlogic.ts';
import { clockSeconds, respawnMsLeft } from '../both/clock.ts';
import { GameState } from '../both/gamestate.ts';
import { Games, MAX_RESUME_ATTEMPTS, type GameDoc } from '../collections/games.ts';
import { Players } from '../collections/players.ts';
import { bootedAtMs } from './boot.ts';

// How long a game may go without a claim before its driver is presumed dead. The longest
// gap between two claims in a live turn is one card with a push chain and two deaths,
// about 6 s; this is ten times that, so a live-but-slow driver is never mistaken for a
// dead one. Exported for the tests.
export const STALL_MS = 60_000;

const RESUME_FAILED_CHAT = 'The turn could not be resumed — the server will try again shortly.';
const RESUME_CAPPED_CHAT =
  `The turn could not be resumed after ${MAX_RESUME_ATTEMPTS} attempts. The game is parked; ` +
  'it will be ended when everyone leaves.';

// Could this game, stalled, be waiting on the server rather than on a human? Decided from
// the game document and the time alone, so it is pure and cheap. PROGRAM passes: whether
// every living player has submitted takes the Players, and resumeAsync makes that call —
// and leaves the game untouched when someone is still programming.
export function needsDriver(game: GameDoc, now = Date.now()) {
  switch (game.gamePhase) {
    case GameState.PHASE.DEAL:
    case GameState.PHASE.PLAY:
    case GameState.PHASE.PROGRAM:
      return true;
    case GameState.PHASE.RESPAWN:
      // Options on the table are the player's move for as long as the robot's clock runs.
      return (
        game.selectOptions == null ||
        (game.respawnClockAt != null && respawnMsLeft(game.respawnClockAt, now) === 0)
      );
    default:
      // IDLE never has `started: true`; ENDED has nothing to drive.
      return false;
  }
}

// Resolves once every stalled game has been handed off — to one promise per game, each
// settling when that game's replay ends and never rejecting (see resumeOne). The cron job
// awaits only the hand-off: awaiting the replays would hold the job for the rest of the
// turn and push back the next tick. The tests await the array.
export async function resumeStalledTurnsAsync({ now = new Date() }: { now?: Date } = {}) {
  const cutoff = new Date(now.getTime() - STALL_MS);
  // A `lastStepAt` of null — a game created or backfilled before its first claim — never
  // satisfies `$lt`, in Mongo as in the test fake, so such a game is never swept. Nothing
  // could restore it anyway: it has no snapshot.
  const stalled = await Games.find(
    {
      started: true,
      lastStepAt: { $lt: cutoff },
      // `$not` over an operator also matches a document missing the field, so a game that
      // has never failed a replay is included. See MAX_RESUME_ATTEMPTS.
      resumeAttempts: { $not: { $gte: MAX_RESUME_ATTEMPTS } },
    },
    { fields: { gamePhase: 1, selectOptions: 1, respawnClockAt: 1, boardName: 1 } }
  ).fetchAsync();
  return stalled
    .filter((game) => needsDriver(game, now.getTime()))
    .map((game) =>
      BoardBox.hasBoard(game.boardName) ? resumeOne(game._id) : endGameOnGoneBoardAsync(game._id)
    );
}

// A programming clock is a `Meteor.setTimeout`, so it dies with the process, and the timer
// cron finds a lost one only 30–90 s late. At boot each clock still running gets its timeout
// back with the time it had left; one that ran out while the server was down fires at once.
// A second fire beside the cron job is harmless: only the `timer: 0` write that lands goes on.
export async function rescheduleProgramTimersAsync() {
  const running = await Games.find(
    { started: true, gamePhase: GameState.PHASE.PROGRAM, timer: 1 },
    { fields: { timerStartedAt: 1, timedRounds: 1, roundSeconds: 1 } }
  ).fetchAsync();
  for (const game of running) {
    const { _id, timerStartedAt } = game;
    // Armed and cleared together, so a running clock with no start is a broken document.
    if (!timerStartedAt) continue;
    const elapsed = Date.now() - timerStartedAt.getTime();
    const left = Math.max(0, clockSeconds(game) * 1000 - elapsed);
    scheduleAutoSubmit(_id, timerStartedAt, left);
    console.log(
      `Rescheduled the programming clock of game ${_id}: ${Math.ceil(left / 1000)} s left`
    );
  }
}

// The same repair for the clock on a reentering robot's choice: its timeout back with the
// time left, or at once when the clock ran out while the server was down. Options not yet
// on the table need none: computing them schedules it. A second fire beside the sweep is
// harmless, because only the claim that lands goes on.
export async function rescheduleRespawnClocksAsync() {
  const choosing = await Games.find(
    {
      started: true,
      gamePhase: GameState.PHASE.RESPAWN,
      selectOptions: { $ne: null },
      respawnClockAt: { $ne: null },
    },
    { fields: { respawnClockAt: 1 } }
  ).fetchAsync();
  for (const { _id, respawnClockAt } of choosing) {
    // The selector's `$ne: null`, which the type cannot carry.
    if (!respawnClockAt) continue;
    const left = respawnMsLeft(respawnClockAt);
    GameState.scheduleRespawnTimeout(_id, respawnClockAt, left);
    console.log(`Rescheduled the respawn clock of game ${_id}: ${Math.ceil(left / 1000)} s left`);
  }
}

// A board taken out of the catalog has nowhere for a robot to land or move, so a started
// game on one ends now — "Nobody" won — instead of being replayed. Under the claim, like
// every turn-chain write, so a driver still inside the turn cannot write it back; a lost
// claim leaves the game for the next tick. The name stays on the game: the client draws
// the pit and says why, which is more honest than a swap to another board.
export async function endGameOnGoneBoardAsync(gameId: string) {
  const game = await Games.findOneAsync(gameId);
  if (!game) return false;
  const ended = await game.endAsync();
  if (ended) {
    await game.chatAsync(`Board ${game.boardName} is no longer available; the game has ended`);
    console.log(`Ended game ${gameId}: board ${game.boardName} is not in the catalog`);
  }
  return ended;
}

// The board's own re-entry, called when a player subscribes to a game's players — which is
// a browser opening /board/:id, including one reconnecting after a restart. It exists
// because the sweep is slowest at exactly the case a watching player notices: the process
// died mid-turn, so `lastStepAt` has to age STALL_MS and then the cron has to tick, up to
// two minutes of a player staring at a board that does nothing.
//
// Skipping STALL_MS here is safe because of what STALL_MS guards — a driver still alive in
// some other process. A claim older than this process's boot cannot have come from a driver
// running in *this* one, and this app runs a single instance. A game that went stale after
// boot is the other situation entirely and is left to the sweep, threshold and all.
//
// Returns whether it started a replay, which is what the tests assert on; the caller is a
// publication and does not wait for the answer.
export async function nudgeGameAsync(gameId: string, userId: string | null) {
  if (!userId) return false;
  const game = await Games.findOneAsync(gameId);
  if (!game || !needsDriver(game)) return false;

  // Nothing to resume onto: end it, and say no replay was started.
  if (!BoardBox.hasBoard(game.boardName)) {
    await endGameOnGoneBoardAsync(gameId);
    return false;
  }

  // A game that has used up its attempts is parked on purpose, so a reconnecting browser
  // must not start the loop the cap exists to stop.
  if ((game.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS) return false;

  // No claim at all means a game from before resumable turns, with no snapshot to restore.
  // The sweep skips these too — `$lt` never matches null — and resumeAsync would only fail
  // on the missing snapshot. `lastStepAt` is read through `getTime` so that a null does not
  // coerce to 0 and read as "older than boot".
  const lastStepAt = game.lastStepAt?.getTime?.();
  if (lastStepAt == null || lastStepAt >= bootedAtMs()) return false;

  // A player of this game, not a logged-in onlooker: /board/:id renders for anyone.
  if (!(await Players.findOneAsync({ gameId, userId }))) return false;

  await resumeOne(gameId);
  return true;
}

// Fire-and-forget, so neither branch may reject: without a handler a failed replay is an
// unhandled rejection. Every failure counts towards MAX_RESUME_ATTEMPTS, but how soon the next
// attempt comes depends on where it failed. A replay that fails after resumeAsync's touch has
// stamped `lastStepAt`, so the next sweep tries once that is STALL_MS old again. A missing
// snapshot throws before the touch, so `lastStepAt` stays as old as it was: every sweep counts
// one attempt, once a minute, and every nudgeGameAsync counts one at once.
//
// Nothing is logged on the way in: `needsDriver` passes every PROGRAM game, and resumeAsync
// leaves the ones a human still owes cards for alone — without ever stamping `lastStepAt`, so
// the sweep sees them again every minute for the rest of the game. resumeAsync logs once it
// has actually claimed a game.
//
// The two outcomes are the two arguments of one `then` rather than a `.then().catch()`
// chain, so that a write failure in the success branch cannot announce a replay failure
// that did not happen.
function resumeOne(gameId: string) {
  return GameState.resumeAsync(gameId).then(
    () => clearResumeAttemptsAsync(gameId),
    (err) => countResumeFailureAsync(gameId, err)
  );
}

// A replay got through, so the failures before it no longer count: a game that stalls
// again next week starts over. Selected on `$exists` so that the usual case — a first
// attempt that works — writes nothing at all.
async function clearResumeAttemptsAsync(gameId: string) {
  try {
    await Games.updateAsync(
      { _id: gameId, resumeAttempts: { $exists: true } },
      { $unset: { resumeAttempts: '' } }
    );
  } catch (clearErr) {
    console.error(`could not clear resumeAttempts for ${gameId}`, clearErr);
  }
}

// Count the failure, then say so in the game chat: without the chat line the turn simply
// stops and the players have no idea why. The gameId is in the log line because it is the
// only trace such a game leaves.
//
// Both writes are guarded together, because the likeliest reason for getting here is that
// the game no longer exists. The count goes first so that a chat insert that throws still
// leaves the attempt recorded — the count is the safety valve, the chat line is the
// courtesy. It is a plain `updateAsync`, not `advanceAsync`: this is bookkeeping about the
// driver rather than a step the game took, and bumping `step` would invalidate a claim that is
// still valid.
//
// Failures can land together — after a restart every open board nudges the game at once — so
// the count is a compare-and-set on the value read, read again when another failure wrote
// first. Each count up to the cap is written by exactly one failure, which says what that
// count means; a failure that finds the cap reached says nothing more.
async function countResumeFailureAsync(gameId: string, err: unknown) {
  console.error(`resumeAsync failed for game ${gameId}`, err);
  try {
    let game;
    let attempts;
    do {
      game = await Games.findOneAsync(gameId);
      if (!game) return;
      const counted = game.resumeAttempts ?? 0;
      if (counted >= MAX_RESUME_ATTEMPTS) return;
      attempts = counted + 1;
    } while (
      !(await Games.updateAsync(
        { _id: gameId, resumeAttempts: game.resumeAttempts ?? { $exists: false } },
        { $set: { resumeAttempts: attempts } }
      ))
    );
    await game.chatAsync(attempts >= MAX_RESUME_ATTEMPTS ? RESUME_CAPPED_CHAT : RESUME_FAILED_CHAT);
  } catch (announceErr) {
    console.error(`could not announce resume failure for ${gameId}`, announceErr);
  }
}
