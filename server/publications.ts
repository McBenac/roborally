import type { Mongo } from 'meteor/mongo';
import { isAdminUser } from '../both/permissions.ts';
import { checkArgs, gameIdOnly } from '../both/schemas/methods.ts';
import { Cards } from '../collections/cards.ts';
import { Chat } from '../collections/chat.ts';
import { Games, type GameDoc } from '../collections/games.ts';
import { Highscores } from '../collections/highscores.ts';
import { JOIN_REQUEST_STATUS, JoinRequests } from '../collections/joinRequests.ts';
import { IN_GAME, Players } from '../collections/players.ts';
import { nudgeGameAsync } from './resume.ts';

// Games, a game, its chat and its players go to signed-in users only, as the views that read
// them do: a visitor sees the landing card, and a server that limits sign-up with
// ALLOWED_EMAILS / ALLOWED_DOMAINS would otherwise still show its games and chat to anyone.
//
// Whole game documents go out to every client here, so the per-turn snapshot — a copy of
// the players, cards and deck as they were when the current segment started — is projected
// away. It is several kilobytes, it is server-only bookkeeping, and no template reads it.
//
// Every game still open or running, and the last ten to finish: what the lobby lists. One
// cursor rather than one per kind, because a game that ends moves from one kind to the
// other, and between two cursors it would leave the client for a moment — long enough for
// the board page watching it to lose its game.
Meteor.publish('games', async function () {
  if (!this.userId) return this.ready();
  return Games.find(await listedGamesSelectorAsync(), { fields: { segmentSnapshot: 0 } });
});

const FINISHED_GAMES_LISTED = 10;

// Open and running games are few, so all of them go; finished ones pile up, so only the
// last to finish. The line is drawn once, at subscribe, at the tenth finish back: a game
// that ends later finishes after it and stays in the feed instead of dropping out, and the
// lobby keeps its list to ten (GameList.tsx).
async function listedGamesSelectorAsync(): Promise<Mongo.Selector<GameDoc>> {
  const tenth = await Games.findOneAsync(
    { winner: { $exists: true } },
    { sort: { stopped: -1 }, skip: FINISHED_GAMES_LISTED - 1, fields: { stopped: 1 } }
  );
  if (!tenth) return {};
  return { $or: [{ winner: { $exists: false } }, { stopped: { $gte: tenth.stopped ?? 0 } }] };
}

// One game by id, for a page whose game is not in the feed above: one that finished before
// the last ten did. The same projection, so the two feeds are one document to the client,
// whichever sends it.
Meteor.publish('game', function (gameId: string) {
  checkArgs({ gameId }, gameIdOnly);
  if (!this.userId) return this.ready();
  return Games.find({ _id: gameId }, { fields: { segmentSnapshot: 0 } });
});

const CHAT_LINES_SENT = 100;

// The room's last hundred lines, and every line written while it is open. The window starts
// at the hundredth newest `submitted`, read once at subscribe, rather than after skipping all
// but a hundred rows: Mongo does not promise that an unsorted read comes back in the order
// the rows were written. Not a sorted `limit` either, which would drop the oldest line as
// each new one arrives and leave the count the panel scrolls on standing still. Every line
// that shares the hundredth newest `submitted` is in, so a burst in one millisecond can make
// the window a few lines longer; none of them is ever cut in half.
Meteor.publish('chat', async function (gameId: string) {
  checkArgs({ gameId }, gameIdOnly);
  if (!this.userId) return this.ready();
  const oldest = await Chat.findOneAsync(
    { gameId },
    { sort: { submitted: -1 }, skip: CHAT_LINES_SENT - 1, fields: { submitted: 1 } }
  );
  return Chat.find(oldest ? { gameId, submitted: { $gte: oldest.submitted } } : { gameId });
});

// One of the publications that hand out other people's accounts (with `userNames` and,
// for an admin, `adminUsers`), so it has to say what it sends. Meteor projects fields on the *automatic*
// publication of the current user; a custom cursor like this one publishes whole
// documents, which for Meteor.users means the bcrypt hash, the resume login tokens, the
// password-reset and email-verification tokens, and the IP address and user agent
// mizzao:user-status records in `status.lastLogin`.
//
// `profile.name` is the display name server/accounts.ts stores at sign-up, so no email
// address leaves the server either. `status.idle` is here because the pill colours an
// idle player differently; it is presence, same as `status.online`.
Meteor.publish('onlineUsers', function () {
  // Who else is here is not public. The pill was hidden from logged-out visitors in
  // edae2ce; this is the half that stops the data being sent in the first place.
  if (!this.userId) return this.ready();

  return Meteor.users.find(
    { 'status.online': true },
    {
      fields: {
        'profile.name': 1,
        // In `userNames` too, and it has to be both: Meteor merges two publications per
        // top-level field, so a `profile` without the shape from either one could win.
        'profile.robotShape': 1,
        'status.online': 1,
        'status.idle': 1,
      },
    }
  );
});

// Every account's username and robot shape and nothing else, for `<UserName>` and the robots
// on the board: a row stores the name it was written under, and this is how a renamed or
// deleted account shows as it is now. To signed-in users only, as `onlineUsers`; the
// projection keeps the rest of each account here.
Meteor.publish('userNames', function () {
  if (!this.userId) return this.ready();

  return Meteor.users.find(
    {},
    // The shape is in `onlineUsers` too, and it has to be both: Meteor merges two publications
    // per top-level field, so a `profile` without the shape from either one could win.
    { fields: { 'profile.name': 1, 'profile.robotShape': 1 } }
  );
});

// Every account, for the admin user manager. Same rule as `onlineUsers`: the projection is
// what keeps `services` (password hash, login, reset and verification tokens) on the
// server, and `lastLogin` is cut down to its date — the IP address and user agent stay too.
const ADMIN_USER_FIELDS = {
  emails: 1,
  'profile.name': 1,
  createdAt: 1,
  'status.online': 1,
  'status.idle': 1,
  'status.lastLogin.date': 1,
};

// Sent as the client-only `adminUsers` collection, not into `Meteor.users`. Meteor merges
// what two publications send about one document per top-level field only, so for an online
// user `onlineUsers`' `status` won over this one's and the last-login date never arrived
// (seen on the first screenshot, 2026-11-07). Its own collection also leaves the admin's
// `Meteor.users` holding what every other screen expects.
Meteor.publish('adminUsers', async function () {
  // Not an error, the same as `onlineUsers` for a visitor: a non-admin just gets nothing.
  if (!this.userId || !isAdminUser(await Meteor.users.findOneAsync(this.userId))) {
    return this.ready();
  }

  // @types/meteor types it as synchronous; on Meteor 3's server it returns a promise.
  const handle = await Meteor.users.find({}, { fields: ADMIN_USER_FIELDS }).observeChanges({
    added: (id, fields) => this.added('adminUsers', id, fields),
    changed: (id, fields) => this.changed('adminUsers', id, fields),
    removed: (id) => this.removed('adminUsers', id),
  });
  this.onStop(() => handle.stop());
  this.ready();
});

// Every game, for the admin games manager, cut down to what the screen shows: never the
// segment snapshot (several kilobytes of server bookkeeping), never the turn's cards.
const ADMIN_GAME_FIELDS = {
  name: 1,
  userId: 1,
  author: 1,
  submitted: 1,
  started: 1,
  gamePhase: 1,
  playPhase: 1,
  programRound: 1,
  boardName: 1,
  min_player: 1,
  max_player: 1,
  timedRounds: 1,
  roundSeconds: 1,
  lastStepAt: 1,
  resumeAttempts: 1,
  winner: 1,
  winnerUserId: 1,
  stopped: 1,
};
// Who sits in each game. Presence comes from `adminUsers`, which the screen also subscribes to.
const ADMIN_PLAYER_FIELDS = { gameId: 1, userId: 1, name: 1 };

// Into the client-only `adminGames` and `adminPlayers`, for the reason `adminUsers` has its
// own: the `games` publication sends the lobby's games into `games`, and a second cursor there
// would merge into the lobby's list. Production Mongo has no oplog, so both cursors poll
// while an admin has the screen open; 16 games and 80 player rows when measured (2026-11-09).
Meteor.publish('adminGames', async function () {
  if (!this.userId || !isAdminUser(await Meteor.users.findOneAsync(this.userId))) {
    return this.ready();
  }

  // @types/meteor types it as synchronous; on Meteor 3's server it returns a promise.
  const games = await Games.find({}, { fields: ADMIN_GAME_FIELDS }).observeChanges({
    added: (id, fields) => this.added('adminGames', id, fields),
    changed: (id, fields) => this.changed('adminGames', id, fields),
    removed: (id) => this.removed('adminGames', id),
  });
  const players = await Players.find({}, { fields: ADMIN_PLAYER_FIELDS }).observeChanges({
    added: (id, fields) => this.added('adminPlayers', id, fields),
    changed: (id, fields) => this.changed('adminPlayers', id, fields),
    removed: (id) => this.removed('adminPlayers', id),
  });
  this.onStop(() => {
    games.stop();
    players.stop();
  });
  this.ready();
});

// Subscribing here is a browser opening /board/:id — including one reconnecting after a
// restart, since DDP re-sends its subscriptions. That makes this the earliest the server
// hears that somebody is waiting on a turn which died with the last process, so it is where
// the wait for the stalled-turn sweep gets cut short. Deliberately not awaited: the nudge
// replays a whole segment and the subscription must not sit behind it.
Meteor.publish('players', function (gameId: string) {
  checkArgs({ gameId }, gameIdOnly);
  if (!this.userId) return this.ready();
  nudgeGameAsync(gameId, this.userId).catch((err) =>
    console.error(`nudge failed for game ${gameId}`, err)
  );
  // A join's unchecked seat is not sent: it can be one the join gives back once it sees the
  // start, and a board on screen would draw a robot with no start point.
  return Players.find({ gameId, ...IN_GAME });
});

Meteor.publish('cards', function (gameId: string) {
  checkArgs({ gameId }, gameIdOnly);
  // A logged-out subscriber's null `userId` goes through as it is and matches no card,
  // which is the right answer — so the assertion is about the schema calling the field a
  // string, not about the null being impossible.
  return Cards.find({ gameId, userId: this.userId as string });
});

// A guest's panel counts the pending and approved rows to know whether it may ask, and the
// chat names who asked and who was let in. A denial is told to nobody, so a denied, dismissed
// or left row goes only to its own user and to the owner. The owner is judged once, at
// subscribe: an owner handed the game later gets the extra rows at the next subscribe.
Meteor.publish('joinRequests', async function (gameId: string) {
  checkArgs({ gameId }, gameIdOnly);
  if (!this.userId) return this.ready();

  const game = await Games.findOneAsync(gameId, { fields: { userId: 1 } });
  if (game?.userId === this.userId) return JoinRequests.find({ gameId });
  return JoinRequests.find({
    gameId,
    $or: [
      { status: { $in: [JOIN_REQUEST_STATUS.PENDING, JOIN_REQUEST_STATUS.APPROVED] } },
      { userId: this.userId },
    ],
  });
});

Meteor.publish('highscores', function () {
  return Highscores.find();
});
