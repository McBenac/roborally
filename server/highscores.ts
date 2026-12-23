import { getUsername } from '../both/permissions.ts';
import { isRobotShape } from '../both/robotShapes.ts';
import { setBuildHighscores } from '../both/gamestate.ts';
import { Games } from '../collections/games.ts';
import { Highscores } from '../collections/highscores.ts';
import { Players } from '../collections/players.ts';

// How many rows each list shows.
const LIST_LENGTH = 10;

/** One thing an account did, a win or a seat, and when, in epoch milliseconds, if known. */
interface Entry {
  userId: string;
  at: number | undefined;
}

interface Standing {
  name: string;
  /** The account's own robot shape, if it chose one this release knows. */
  robotShape: string | undefined;
  /** When the account reached each of its counts, latest first; a missing time is 0. */
  times: number[];
}

// The build in progress or the last one to finish. Wins, renames, admin actions, the hourly
// job and startup all rebuild, and a build clears the lists before it inserts them row by
// row, so two that overlap would leave both sets of rows. Each build waits for the one before
// it, whether that one succeeded or failed, and then reads the collections afresh. The app
// runs as one process, so an in-process chain is enough.
let lastBuild: Promise<void> = Promise.resolve();

// Both lists count per account's `userId`, never per name: a username can change, and
// accounts older than the unique-username rule can share one. Two rows that look alike are
// honest; one row that merged two accounts' counts was not.
export function buildHighscores(): Promise<void> {
  const run = () => rebuild();
  lastBuild = lastBuild.then(run, run);
  return lastBuild;
}

async function rebuild() {
  console.log('Building Highscores');

  // `winnerUserId` is written only where there is a real winner: a game still in progress
  // has none, and neither does one that ended with 'Nobody'.
  const wins = await Games.find(
    { winnerUserId: { $exists: true } },
    { fields: { winnerUserId: 1, stopped: 1 } }
  ).fetchAsync();
  // A seat counts from when its game was created: a player row keeps no time of its own.
  const games = await Games.find({}, { fields: { submitted: 1, ranked: 1 } }).fetchAsync();
  const created = new Map(games.map((game) => [game._id, game.submitted]));
  // Only `false` leaves a game's win and seats out: one from before the field counts as it
  // always did.
  const unranked = new Set(games.filter((game) => game.ranked === false).map((game) => game._id));
  const seats = await Players.find({}, { fields: { userId: 1, gameId: 1 } }).fetchAsync();
  // The name each account has now, so a renamed player's row follows them.
  const users = await Meteor.users
    .find({}, { fields: { 'profile.name': 1, 'profile.robotShape': 1, emails: 1 } })
    .fetchAsync();
  const names = new Map(users.map((user) => [user._id, getUsername(user)]));
  // The shape each account has now, for the podium; `setRobotShape` rebuilds for a listed one.
  const shapes = new Map(users.map((user) => [user._id, user.profile?.robotShape]));

  const mostWon = standings(
    wins.flatMap((game) =>
      game.winnerUserId && !unranked.has(game._id)
        ? [{ userId: game.winnerUserId, at: game.stopped }]
        : []
    ),
    names,
    shapes
  );
  const mostPlayed = standings(
    seats
      .filter((seat) => !unranked.has(seat.gameId))
      .map((seat) => ({ userId: seat.userId, at: created.get(seat.gameId) })),
    names,
    shapes
  );

  await Highscores.removeAsync({});
  await addToHighscores(mostWon, 'mostWon');
  await addToHighscores(mostPlayed, 'mostPlayed');
}

// `both/gamestate.ts` ends games and needs to rebuild the lists, but cannot import a
// server-only module. Hand it the implementation instead.
setBuildHighscores(buildHighscores);

// Each account's entries, best first. An account that no longer exists drops out and the next
// one moves up; its games keep the name stamped on them.
function standings(
  entries: Entry[],
  names: Map<string, string>,
  shapes: Map<string, string | undefined>
): Standing[] {
  const byAccount = new Map<string, Standing>();
  for (const { userId, at } of entries) {
    const name = names.get(userId);
    if (name === undefined) continue;
    const shape = shapes.get(userId);
    const standing = byAccount.get(userId) ?? {
      name,
      robotShape: isRobotShape(shape) ? shape : undefined,
      times: [],
    };
    standing.times.push(at ?? 0);
    byAccount.set(userId, standing);
  }
  for (const standing of byAccount.values()) standing.times.sort((a, b) => b - a);
  return [...byAccount.values()].sort(mostRecentFirst).slice(0, LIST_LENGTH);
}

// The higher count first. On a tie, whoever reached it most recently, so an active player
// passes one who stopped; if they reached it together, in one game, whoever reached the count
// before it most recently, and so on down. Then the name, so a tie never trades places between
// rebuilds. A missing time counts as long ago.
function mostRecentFirst(a: Standing, b: Standing) {
  if (a.times.length !== b.times.length) return b.times.length - a.times.length;
  for (let i = 0; i < a.times.length; i++) {
    if (a.times[i] !== b.times[i]) return b.times[i] - a.times[i];
  }
  return a.name.localeCompare(b.name);
}

// `Highscores` is published to everyone including logged-out visitors, so the document
// deliberately carries the resolved name and not the userId.
async function addToHighscores(rows: Standing[], type: string) {
  for (const [index, { name, robotShape, times }] of rows.entries()) {
    const reachedAt = times[0];
    await Highscores.insertAsync({
      type,
      name,
      value: times.length,
      rank: index + 1,
      ...(reachedAt > 0 ? { reachedAt } : {}),
      ...(robotShape ? { robotShape } : {}),
    });
  }
}
