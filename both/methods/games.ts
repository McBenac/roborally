import './config.ts';
import { createMethod } from 'meteor/jam:method';
import { BoardBox } from '../board_box.ts';
import { CardLogic, startTimerIfLastOwingAsync } from '../cardlogic.ts';
import { isRoundSeconds } from '../clock.ts';
import { gameNameProblem } from '../gameName.ts';
import { GameState } from '../gamestate.ts';
import { getUsername } from '../permissions.ts';
import { isRobotShape, ROBOT_SHAPE_NAMES } from '../robotShapes.ts';
import type { Doc } from '../schemas/infer.ts';
import { checkArgsWith, schemas } from '../schemas/methods.ts';
import { freeSeats, openSeats, seatLimit } from '../seats.ts';
import { Cards } from '../../collections/cards.ts';
import { Chat, nextSubmitted } from '../../collections/chat.ts';
import { Decks } from '../../collections/deck.ts';
import { Games, type Game } from '../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import {
  IN_GAME,
  newPlayerDoc,
  Players,
  writeCardsRowAsync,
  type Player,
} from '../../collections/players.ts';

// The lobby and lifecycle surface: making a game, sitting down at one, leaving it,
// cancelling it, choosing its board and its options, starting it, asking for a seat once it
// has started and answering that, the owner's removal of a player, and the two halves of a
// respawn.
//
// All sixteen take the app-wide `serverOnly: true` from ./config.ts — no stub is registered
// and no body runs in the browser. They live under `both/` anyway so the view modules can
// import the functions instead of naming a method by string; the whole gain of jam:method
// is that a typo is a build error rather than a 404 at click time.
//
// That import direction is also why nothing here may reach into `server/`: Meteor leaves it
// out of the client bundle, so the specifier would have no target.

// The seating half of `joinGame`, lifted out so `createGame` can finish the job itself.
// It used to end with a nested `Meteor.callAsync` of `joinGame`, which still works on the
// server (a nested call inherits `userId`), but a method calling a method is one more
// thing every reader and the test harness has to model. A plain function is not.
//
// `user` is whatever `Meteor.userAsync()` resolved to at the call site, and both callers
// are `open: false` methods, so the package's logged-in check has already run and null is
// unreachable. The assertions below record the TypeError a null user throws today; a guard
// would turn it into a silent no-op.
export async function joinGameAsync(gameId: string, user: Meteor.User | null) {
  const game = await Games.findOneAsync(gameId);
  if (!game) throw new Meteor.Error(404, 'Game id not found!');

  const author = getUsername(user!);
  const seated = await Players.findOneAsync({ gameId, userId: user!._id });
  if (seated) {
    // A join cut off between its two writes left the player row alone. The next try writes
    // the other, or the player would have no hand to be dealt.
    await writeCardsRowAsync(gameId, seated._id, user!._id);
    const chatId = await game.chatAsync(joinedLine(author), gameId);
    if (seated.joining) {
      // Cut off before its last check, the join left the seat out of the game. This try makes
      // the check a new seat makes, and the refusals a new seat gets up front count too: the
      // seat was written before this try read the game.
      await checkSeatAsync(game, seated._id, chatId, game.started || startUnderWay(game));
      return true;
    }
    // The game, or the seat, can have gone since the reads above, before the two writes; the
    // removal that took them does not come back for what this join wrote after it.
    let gone = null;
    if (!(await Games.findOneAsync(gameId))) gone = new Meteor.Error(404, 'Game id not found!');
    else if (!(await Players.findOneAsync(seated._id))) {
      gone = new Meteor.Error(409, 'You no longer have a seat in this game.');
    }
    if (gone) {
      await Cards.removeAsync({ playerId: seated._id });
      await Chat.removeAsync(chatId);
      throw gone;
    }
  } else {
    // A seat in a started game goes through a request the owner answers, and the deal, or the
    // approval itself while the players program, gives it a start point and a robotId within
    // the seats the deck was sized for — see `insertJoinerAsync` in both/gamestate.ts. From
    // the start's claim on, the start may have read its players already.
    if (game.started || startUnderWay(game)) {
      throw new Meteor.Error(403, 'Game already started.');
    }
    // A seat taken again would undo the owner's removal at once.
    const removed = await JoinRequests.findOneAsync({
      _id: joinRequestId(gameId, user!._id),
      status: JOIN_REQUEST_STATUS.DISMISSED,
    });
    if (removed) throw new Meteor.Error(403, 'The owner removed you from this game.');
    if ((await Players.find({ gameId }).countAsync()) >= game.max_player) {
      throw new Meteor.Error(403, 'Game is full.');
    }
    await takeSeatAsync(game, user!._id, author);
  }
  return true;
}

const joinedLine = (author: string) => `${author} joined the game`;

// How long the start's claim keeps a second start and new joins out. The start places the
// robots and marks the game started well inside it; a claim older than this is one a server
// lost between the claim and the start, and the lobby is open again.
const START_CLAIM_MS = 10_000;

// A lobby has no `lastStepAt` until the start's claim, and a start the seats refused sets
// it back to null.
function startUnderWay(game: Game) {
  return game.lastStepAt != null && Date.now() - game.lastStepAt.getTime() < START_CLAIM_MS;
}

// The seat itself, checked again once every row of the join is written: the checks above read
// the game before the seat was there. A claim on the game since then moves `step` — the
// start's claim, which comes before the start reads its players, so a seat written after it
// would be dealt in without a start point — a game removed meanwhile is gone, and two joins
// can each have counted the last seat free. Either way the join takes its rows back. Two joins
// that land together on the last seat can both go; neither is ever seated past the limit.
// Until the check, the seat is written `joining`, which keeps it out of the game and out of
// the browsers: a game the start got going in the meantime must not deal it in or draw it.
async function takeSeatAsync(game: Game, userId: string, author: string) {
  const { _id: gameId } = game;
  let playerId;
  try {
    playerId = await Players.insertAsync({
      ...newPlayerDoc(gameId, userId, author, game.boardName),
      joining: true,
    });
  } catch (error) {
    // The unique index of server/indexes.ts: a join for the same account, beside this one,
    // wrote the seat. Seated already, this join is done; while that join still checks the
    // game it may yet give the seat back, so this one does not answer for it.
    if (!isDuplicateKey(error)) throw error;
    const seat = await Players.findOneAsync({ gameId, userId });
    if (seat && !seat.joining) return;
    throw new Meteor.Error(409, 'You are already joining this game.');
  }
  await writeCardsRowAsync(gameId, playerId, userId);
  const chatId = await game.chatAsync(joinedLine(author), gameId);
  await checkSeatAsync(game, playerId, chatId, false);
}

// The check of `takeSeatAsync` above, for a seat whose rows are all written: the seat goes
// into the game, or the join takes its rows back and throws. `game` is the join's own read of
// the game, from before the seat was written; `started` is a refusal that read already gave.
async function checkSeatAsync(game: Game, playerId: string, chatId: string, started: boolean) {
  const { _id: gameId } = game;
  const now = await Games.findOneAsync(gameId);
  let refusal = null;
  if (!now) refusal = new Meteor.Error(404, 'Game id not found!');
  else if (started || now.started || now.step !== game.step) {
    refusal = new Meteor.Error(403, 'Game already started.');
  } else if ((await Players.find({ gameId }).countAsync()) > now.max_player) {
    refusal = new Meteor.Error(403, 'Game is full.');
  }
  if (!refusal) {
    // The start reads `joining` seats too, so a start that claims the game from here on finds
    // this one and places it. No row to clear is a seat something removed since the read
    // above; the join takes the rest of its rows back and says so.
    if (await Players.updateAsync(playerId, { $unset: { joining: 1 } })) return;
    refusal = new Meteor.Error(409, 'You no longer have a seat in this game.');
  }
  // A start that claimed the game after the checks above may still have read this seat: it
  // gives the robot a start point, and then the seat is in the game (the start clears
  // `joining` as it places it). The removal waits on that, so the two cannot cross; a start
  // that finds the seat gone reads the seats again (`placeRobotsAsync`). A second join for the
  // same account may also have let the seat in already (it clears `joining` too) and answered
  // for it; then the seat is not this join's to take back, and this join answers as seated.
  const removed = await Players.removeAsync(
    now ? { _id: playerId, start: { $exists: false }, joining: true } : playerId
  );
  if (!removed && (await Players.findOneAsync(playerId))) return;
  await Cards.removeAsync({ playerId });
  await Chat.removeAsync(chatId);
  throw refusal;
}

export const createGame = createMethod({
  name: 'createGame',
  // A deliberate click, so a low ceiling costs a real player nothing.
  rateLimit: { limit: 3, interval: 10000 },
  validate: checkArgsWith(schemas.createGame),
  async run(postAttributes: Doc<typeof schemas.createGame>) {
    // `open: false` from ./config.ts, so the package's logged-in check has already run and
    // this cannot resolve to null — the `!` records the TypeError a missing user throws.
    const user = (await Meteor.userAsync())!;

    // The schema says `String`, which accepts the empty one; v1 of the schemas uses plain
    // types only, so the name's own rule stays here, shared with the forms.
    const problem = gameNameProblem(postAttributes.name);
    if (problem) throw new Meteor.Error(400, problem);
    const author = getUsername(user);

    // Every game opens on `default`; the owner picks another board from board select. The
    // name used to double as a board lookup, which was the only way onto a dev board.
    const board = BoardBox.getBoard('default');
    const game = {
      name: postAttributes.name.trim(),
      userId: user._id,
      author,
      submitted: new Date().getTime(),
      started: false,
      gamePhase: GameState.PHASE.IDLE,
      playPhase: GameState.PLAY_PHASE.IDLE,
      respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION,
      playPhaseCount: 0,
      programRound: 0,
      boardName: board.name,
      min_player: board.min_player,
      max_player: board.max_player,
      timedRounds: false,
      roundSeconds: 30,
      waitingForRespawn: [],
      announce: false,
      cardsToPlay: [],
      // The compare-and-set counter every turn-chain write claims through, and when the
      // last claim landed. See `advanceAsync` in collections/games.ts.
      step: 0,
      lastStepAt: null,
      // The turn writes these six as null long before it writes a value, so they are
      // required keys that may be null rather than keys that may also be missing.
      timerStartedAt: null,
      respawnPlayerId: null,
      respawnUserId: null,
      respawnClockAt: null,
      selectOptions: null,
      announceCard: null,
    };
    const gameId = await Games.insertAsync(game);

    await Chat.insertAsync({
      gameId,
      message: 'Game created',
      submitted: nextSubmitted(),
    });
    await joinGameAsync(gameId, user);

    return gameId;
  },
});

export const joinGame = createMethod({
  name: 'joinGame',
  // A deliberate click too, one step looser than createGame.
  rateLimit: { limit: 5, interval: 10000 },
  validate: checkArgsWith(schemas.joinGame),
  async run({ gameId }: Doc<typeof schemas.joinGame>) {
    return await joinGameAsync(gameId, await Meteor.userAsync());
  },
});

export const leaveGame = createMethod({
  name: 'leaveGame',
  validate: checkArgsWith(schemas.leaveGame),
  async run({ gameId }: Doc<typeof schemas.leaveGame>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    // An onlooker has nothing to leave, and must stop here: the ending after a removal
    // counts the players who are left, and would end a game the caller was never in.
    const leavingPlayer = await Players.findOneAsync({ gameId: game._id, userId: user._id });
    if (!leavingPlayer) return;

    // Out of lives is a game played and lost: the seat stays to the end, in every phase, and it
    // is what keeps that user from asking back in with new lives. A lobby player has lives.
    if (game.started && leavingPlayer.lives <= 0) {
      throw new Meteor.Error(403, 'A player out of lives cannot leave the game.');
    }

    const running = game.started && game.gamePhase !== GameState.PHASE.ENDED;
    if (running && game.gamePhase !== GameState.PHASE.PROGRAM) {
      throw new Meteor.Error(403, 'You can only leave during the program phase');
    }

    const author = getUsername(user);
    console.log(`User ${author} leaving game ${gameId}`);
    await removePlayerAsync(game, leavingPlayer, `${author} left the game`);
  },
});

// Every way a seated player goes ends here, so each leaves the game in the same state. A
// leave never hands out a win: the players who remain play on, down to the last one, who
// still has to win on the board. A started game nobody remains in ends and is removed.
// `removed` is the owner's removal, which has a row and an ending of its own: see below.
export async function removePlayerAsync(
  game: Game,
  player: Player,
  chatLine: string,
  removed = false
) {
  const { _id: gameId } = game;
  // Return any held cards to the deck before removing
  if (game.started) {
    const playerCards = await Cards.findOneAsync({ gameId, userId: player.userId });
    if (playerCards) {
      // The claim on this player: of two removals that read the hand (a leave beside the
      // owner's X), only the one whose remove took the row goes on.
      if ((await Cards.removeAsync(playerCards._id)) === 0) return;
      const deck = await Decks.findOneAsync({ gameId });
      if (deck) {
        for (const c of playerCards.handCards) {
          if (c >= 0) deck.cards.push(c);
        }
        for (const c of playerCards.chosenCards) {
          if (c >= 0) deck.cards.push(c);
        }
        await deck.saveAsync();
      }
    }
    // Held option cards go to the discard pile the same way, announced per card.
    // Each discard re-reads the deck doc, so this must stay after the whole-doc
    // deck update above or that write would clobber the discards.
    for (const name of Object.keys(player.optionCards ?? {})) {
      await player.discardOptionCardAsync(name);
    }
  }
  // Whoever held a seat in a running game is out of it for good, and so is a player the owner
  // removed from the lobby. Before the seat goes, so `joinGame` and `requestJoin` never find the
  // user with neither; after the claim above, so of two removals only the one that goes on writes.
  const running = game.started && game.gamePhase !== GameState.PHASE.ENDED;
  if (running || removed) {
    const { DISMISSED, LEFT } = JOIN_REQUEST_STATUS;
    await keepOutAsync(gameId, player, removed ? DISMISSED : LEFT);
  }
  await Cards.removeAsync({ gameId, userId: player.userId });
  await Players.removeAsync({ gameId, userId: player.userId });
  // Before the count: a removal of the last player that runs beside this one then takes it.
  await game.chatAsync(chatLine);
  // A game that is over keeps its winner, whoever leaves it afterwards.
  if (!running) return;
  // A seat a cut-off join left (`joining`) is nobody, and goes with the game's other rows.
  if ((await Players.find({ gameId, ...IN_GAME }).countAsync()) === 0) {
    console.log('Nobody left in the game.');
    // Ended first: its rows cannot go from under a live phase.
    await endAfterLeaveAsync(gameId);
    await game.removeWithChildrenAsync();
    return;
  }
  // The owner would win as the one robot left, so one living player or none ends the game with
  // no winner. By lives: an eliminated player keeps a row. The game stays, the owner's row too.
  if (removed && (await game.livingPlayersAsync()).length <= 1) {
    await endAfterLeaveAsync(gameId);
    return;
  }
  // Re-read for the owner, the phase and `step` of now: the hand-on and the claims below are
  // judged on them, and a removal beside this one can have taken the game, or handed it to
  // this very player, since `game`.
  const live = await Games.findOneAsync(gameId);
  if (!live || live.gamePhase === GameState.PHASE.ENDED) return;
  // Here and not in leaveGame: the abandoned-game job removes an owner through this too.
  if (!(await Players.findOneAsync({ gameId, userId: live.userId }))) {
    await handOnAsync(live, live.userId);
  }
  // Past PROGRAM the turn has its driver: a claim here would deal in the middle of it.
  if (live.gamePhase !== GameState.PHASE.PROGRAM) return;
  // The leaver was one of the players the others were waiting on, so the same call their
  // submit would have made has to be made here — nothing else will make it.
  if ((await startTimerIfLastOwingAsync(live)) > 0) return;
  // Nobody left to hear from. Drive the turn on exactly as the last submit would, but
  // without awaiting it: the rest of the turn is half a minute of animation and this
  // method answers the browser of the player walking out.
  if (await live.advanceAsync({ $set: { timer: -1, timerStartedAt: null } })) {
    void GameState.nextGamePhaseAsync(gameId).catch((err) =>
      console.error(`could not drive game ${gameId} on after a leave`, err)
    );
  }
}

// The ending of a game everyone left, or that the owner's removal left with one living player
// or none, under the claim like every other: a plain update left `step` alone, so a submit
// driving the turn into PLAY could write the game back to a live phase. Re-read on each try
// for a current `step`, three tries as the admin's end has.
const END_TRIES = 3;
async function endAfterLeaveAsync(gameId: string) {
  for (let tries = 0; tries < END_TRIES; tries++) {
    const live = await Games.findOneAsync(gameId);
    if (!live || live.gamePhase === GameState.PHASE.ENDED) return;
    if (await live.endAsync()) return;
  }
  throw new Meteor.Error(409, 'The game moved while it was being ended. Try again.');
}

type KeepOutStatus = typeof JOIN_REQUEST_STATUS.DISMISSED | typeof JOIN_REQUEST_STATUS.LEFT;

// The row that keeps a user out of this game, in place of any row there was: a leftover
// approved one, from a crash between the deal's seat and its cleanup, would seat the player
// again at the next deal. Every required field in `$set`: the validator refuses an insert that
// misses one. Under the account's name of now, as the chat lines say it.
async function keepOutAsync(gameId: string, player: Player, status: KeepOutStatus) {
  const { userId } = player;
  const account = await Meteor.users.findOneAsync(userId);
  const name = account ? getUsername(account) : player.name;
  const now = Date.now();
  await JoinRequests.upsertAsync(
    { _id: joinRequestId(gameId, userId) },
    { $set: { gameId, userId, name, status, askedAt: now, answeredAt: now } }
  );
}

// `robotId` is a stringified index; a row with none sorts last.
function robotNumber(player: Player) {
  return player.robotId === undefined ? Infinity : Number(player.robotId);
}

// A removal beside this one can take the seat the game was just handed to; each try hands it
// on from there, and a few cover the removals that can run at once.
const HAND_ON_TRIES = 3;

// An owner gone from a started game that goes on hands it to the next player, so somebody
// at the table can still answer a request: the living player with the lowest robot number,
// or with nobody living, the lowest of all. `livingOnly` is for an owner out of lives who
// keeps the seat: handed to another such robot, the game would go back and forth.
export async function handOnAsync(game: Game, formerOwnerId: string, livingOnly = false) {
  let from = formerOwnerId;
  for (let tries = 0; tries < HAND_ON_TRIES; tries++) {
    // A seat a cut-off join left (`joining`) is in no game and answers nothing.
    const players = (await Players.find({ gameId: game._id, ...IN_GAME }).fetchAsync()).filter(
      (player) => player.userId !== from
    );
    const living = players.filter((player) => player.lives > 0);
    const [next] = (living.length || livingOnly ? living : players).sort(
      (a, b) => robotNumber(a) - robotNumber(b)
    );
    // Nobody to take it: nobody else is living, or the last seat went beside this removal,
    // which then ends the game.
    if (!next) return;
    // A plain `$set`, not a claim: the turn never reads either field, and `step` stays put.
    // Selected on the owner it replaces, so of two hand-ons at once one writes and goes on.
    const handed = await Games.updateAsync(
      { _id: game._id, userId: from },
      { $set: { userId: next.userId, author: next.name } }
    );
    if (!handed) return;
    if (await Players.findOneAsync({ gameId: game._id, userId: next.userId })) {
      await game.chatAsync(`${next.name} is now the game owner`);
      return;
    }
    from = next.userId;
  }
}

// The owner's counterpart to leaveGame: the whole game goes, rows and all. It replaces a
// client-side `Games.remove(id)` that landed through the app's only `allow` rule and took
// the game document alone, leaving its players, cards, deck and chat behind as orphans.
// That rule is gone with it, so nothing writes to a collection from the browser now.
export const cancelGame = createMethod({
  name: 'cancelGame',
  validate: checkArgsWith(schemas.cancelGame),
  async run({ gameId }: Doc<typeof schemas.cancelGame>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can cancel this game');
    }
    // Narrower than the allow rule was, and unreachable from the UI: the lobby and
    // board-select pages both send a started game to its board before they render, so the
    // Cancel button is only ever on screen for one that has not started. `leaveGame` is
    // the way out of a started game.
    if (game.started) {
      throw new Meteor.Error(409, 'A started game cannot be cancelled');
    }

    console.log(`User ${getUsername(user)} cancelling game ${gameId}`);
    await game.removeWithChildrenAsync();
  },
});

export const selectBoard = createMethod({
  name: 'selectBoard',
  validate: checkArgsWith(schemas.selectBoard),
  async run({ boardName, gameId }: Doc<typeof schemas.selectBoard>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can change the board.');
    }
    if (game.started) throw new Meteor.Error(409, 'Game already started.');

    // Unknown, hidden and (outside development) dev boards all read the same to a client.
    if (!BoardBox.isSelectable(boardName)) {
      throw new Meteor.Error(404, `Board ${boardName} not found!`);
    }

    const { min_player: min, max_player: max } = BoardBox.getBoard(boardName);
    // A maximum only: a game under the minimum is just a lobby still filling up. Both
    // numbers are in the message because the owner's fix is to get people to leave.
    const seated = await Players.find({ gameId }).countAsync();
    if (seated > max) {
      throw new Meteor.Error(403, `${seated} players are seated; that board seats ${max}.`);
    }
    // The owner's number holds on a board that seats it, and comes back after a smaller one.
    await Games.updateAsync(game._id, {
      $set: { boardName, min_player: min, max_player: Math.min(max, game.seatCap ?? max) },
    });

    const author = getUsername(user);
    await game.chatAsync(`${author} selected board ${boardName}`, `for game${gameId}`);
  },
});

// The same lifetime as the board: the owner's to change until the start. A plain write, not
// a claim — nothing drives an unstarted game. No chat line, here or in the three option
// methods below: `startGame` lists the options the game starts with, once.
export const setTimedRounds = createMethod({
  name: 'setTimedRounds',
  validate: checkArgsWith(schemas.setTimedRounds),
  async run({ gameId, timedRounds, roundSeconds }: Doc<typeof schemas.setTimedRounds>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can change the game options.');
    }
    if (game.started) throw new Meteor.Error(409, 'Game already started.');
    if (!isRoundSeconds(roundSeconds)) {
      throw new Meteor.Error(400, 'Rounds must be 15, 30, 60 or 90 seconds.');
    }
    // A double click or a stale tab: nothing changes, so nothing is written.
    if (game.timedRounds === timedRounds && game.roundSeconds === roundSeconds) return;

    await Games.updateAsync(game._id, { $set: { timedRounds, roundSeconds } });
  },
});

// How many seats the game has, the owner's until the start, in the shape of setTimedRounds.
// Kept as `seatCap`, from which a board change recomputes `max_player`.
export const setMaxPlayers = createMethod({
  name: 'setMaxPlayers',
  validate: checkArgsWith(schemas.setMaxPlayers),
  async run({ gameId, maxPlayers }: Doc<typeof schemas.setMaxPlayers>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can change the game options.');
    }
    if (game.started) throw new Meteor.Error(409, 'Game already started.');
    if (!BoardBox.hasBoard(game.boardName)) {
      throw new Meteor.Error(409, 'Board not available');
    }
    // The board's own maximum: `max_player` may hold a lower number the owner wants to raise.
    const { max_player: max } = BoardBox.getBoard(game.boardName);
    if (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > max) {
      throw new Meteor.Error(400, `Max players must be 1 to ${max}.`);
    }
    const seated = await Players.find({ gameId }).countAsync();
    if (maxPlayers < seated) throw new Meteor.Error(403, `${seated} players are seated.`);
    // On `seatCap`: after a smaller board, `max_player` can match a number the owner never set.
    if (game.seatCap === maxPlayers) return;

    await Games.updateAsync(game._id, { $set: { seatCap: maxPlayers, max_player: maxPlayers } });
  },
});

// Whether a guest may ask for a seat once the game has started. Lobby only: after the start
// the owner's strip has its own switch, and that one only closes.
export const setJoinRequests = createMethod({
  name: 'setJoinRequests',
  validate: checkArgsWith(schemas.setJoinRequests),
  async run({ gameId, closed }: Doc<typeof schemas.setJoinRequests>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can change the game options.');
    }
    if (game.started) throw new Meteor.Error(409, 'Game already started.');
    // Absent is open.
    if ((game.joinRequestsClosed ?? false) === closed) return;

    await Games.updateAsync(game._id, { $set: { joinRequestsClosed: closed } });
  },
});

// One robot shape for every player, or '' to let each player's own preference stand. Lobby
// only, in the shape of setJoinRequests, so the field is set before any segment snapshot.
export const setGameRobotShape = createMethod({
  name: 'setGameRobotShape',
  validate: checkArgsWith(schemas.setGameRobotShape),
  async run({ gameId, shape }: Doc<typeof schemas.setGameRobotShape>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can change the game options.');
    }
    if (game.started) throw new Meteor.Error(409, 'Game already started.');
    if (shape !== '' && !isRobotShape(shape)) {
      throw new Meteor.Error(400, 'Unknown robot shape.');
    }
    // Absent is "players choose".
    if ((game.robotShape ?? '') === shape) return;

    if (shape === '') {
      await Games.updateAsync(game._id, { $unset: { robotShape: '' } });
    } else {
      await Games.updateAsync(game._id, { $set: { robotShape: shape } });
    }
  },
});

// The start's chat line: the lobby's four options in the lobby's own labels and answers. The
// lobby is gone once the game starts, so the chat is where they are on record. Commas, not
// dots: the chat draws a dot before every system line, and a wrapped line read as a new one.
function startLine(game: Game) {
  const options = [
    `Timed rounds: ${game.timedRounds ? `${game.roundSeconds} seconds` : 'Off'}`,
    `Max players: ${game.max_player}`,
    // A value a later release dropped draws every robot as if unset, so it reads that way.
    `Robots: ${isRobotShape(game.robotShape) ? ROBOT_SHAPE_NAMES[game.robotShape] : 'Player profile'}`,
    `Join requests: ${game.joinRequestsClosed ? 'Disabled' : 'Allowed'}`,
  ];
  return `Game started — ${options.join(', ')}`;
}

export const startGame = createMethod({
  name: 'startGame',
  validate: checkArgsWith(schemas.startGame),
  async run({ gameId }: Doc<typeof schemas.startGame>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can start the game.');
    }
    // A second start would put every robot of a running game back on its start point. One
    // that reads the game after the first one's claim would win a claim of its own.
    if (game.started || startUnderWay(game)) {
      throw new Meteor.Error(409, 'Game already started.');
    }
    // A board the catalog lost: the lobby shows the pit, and the owner picks another.
    if (!BoardBox.hasBoard(game.boardName)) {
      throw new Meteor.Error(409, 'Board not available');
    }

    // The claim, before the players are read: a join that writes its seat after it finds the
    // claim and gives the seat back (see `takeSeatAsync`), so every robot read below is one
    // that gets a start point. A start that loses the claim lost it to another start.
    if (!(await game.advanceAsync())) throw new Meteor.Error(409, 'Game already started.');
    try {
      await placeRobotsAsync(game);
    } catch (err) {
      // A start refused here hands the lobby back to the joins, as it was before the claim.
      await Games.updateAsync(
        { _id: gameId, step: game.step },
        { $set: { lastStepAt: null }, $inc: { step: 1 } }
      );
      throw err;
    }
    await game.chatAsync(startLine(game));
    await GameState.nextGamePhaseAsync(gameId);
  },
});

// Every seated player onto a start point, or a refusal when the seats do not fit the game.
// A join still writing its seat as the claim landed can give the seat back after the read
// below (`takeSeatAsync`); its save then finds no row, and the seats are read again. Joins
// after the claim are refused, so the seats only get fewer and this ends.
async function placeRobotsAsync(game: Game) {
  while (!(await placeSeatsAsync(game))) {
    // Read again.
  }
}

async function placeSeatsAsync(game: Game) {
  const players = await Players.find({ gameId: game._id }).fetchAsync();
  if (players.length < Math.max(1, game.min_player)) {
    throw new Meteor.Error(403, 'Not enough players.');
  }
  if (players.length > game.max_player) {
    throw new Meteor.Error(403, 'Too many players.');
  }
  // The board's own limit is above; this is the deck's, and it holds whatever a board
  // declares — no deck covers more than 12 players.
  if (players.length > CardLogic.MAX_PLAYERS) {
    throw new Meteor.Error(403, 'Too many players for a deck.');
  }
  // A board change racing `setMaxPlayers` can leave `max_player` above the start points,
  // and the loop below would read past them.
  const { startpoints } = game.board();
  if (players.length > startpoints.length) {
    throw new Meteor.Error(403, 'Too many players for the board.');
  }

  // NOTE: `for...in` on purpose — `i` is a string index, and robotId is persisted as
  // that string. Switching to a numeric index would mix types across existing docs.
  for (const i in players) {
    const start = startpoints[i];
    const player = players[i];
    player.position.x = start.x;
    player.position.y = start.y;
    player.direction = start.direction;
    player.robotId = i;
    player.start = start;
    // A join still checking the game wrote this seat; placed, it is in the game.
    delete player.joining;
    if (!(await player.saveAsync())) return false;
  }
  return true;
}

// A seat in a started game goes through a request the owner answers, and the robot enters
// at the next deal, or at once while the players program. Every refusal below is one the
// guest's panel and the owner's strip hide.
function requireRunning(game: Game) {
  if (!game.started) throw new Meteor.Error(409, 'Game has not started.');
  if (game.gamePhase === GameState.PHASE.ENDED) throw new Meteor.Error(409, 'Game is over.');
  // `game.board()` throws on a board the catalog lost, so this comes before anything reads it.
  if (!BoardBox.hasBoard(game.boardName)) throw new Meteor.Error(409, 'Board not available');
}

// The seats a join cut off before its last check left in a game that has started since
// (`joining`, see `takeSeatAsync`). None of them is in the game or will be: the start placed
// every seat it read and cleared `joining` on it, and a join after the start's claim gives
// its seat back. Left there, such a seat would count as taken and keep its account from
// asking for one, so the request and its answer take it away first, with its cards row. A
// seat with a start point is one the start placed, and stays.
async function dropCutOffSeatsAsync(gameId: string) {
  const cutOff = { gameId, joining: true, start: { $exists: false } };
  for (const { _id } of await Players.find(cutOff, { fields: { _id: 1 } }).fetchAsync()) {
    if (await Players.removeAsync({ ...cutOff, _id })) await Cards.removeAsync({ playerId: _id });
  }
}

// The seat rule of both/seats.ts over the game's rows as they are now.
async function seatsAsync(game: Game) {
  const limit = seatLimit(game, game.board());
  const players = await Players.find({ gameId: game._id }).fetchAsync();
  const requests = await JoinRequests.find({ gameId: game._id }).fetchAsync();
  return {
    free: freeSeats(limit, players, requests),
    open: openSeats(limit, players, requests),
  };
}

// Mongo's refusal of a taken `_id`, as the driver throws it.
function isDuplicateKey(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

const ALREADY_ASKED = 'You already asked to join this game.';

export const requestJoin = createMethod({
  name: 'requestJoin',
  // A deliberate click, as joinGame, and it inserts a row and a chat line.
  rateLimit: { limit: 5, interval: 10000 },
  validate: checkArgsWith(schemas.requestJoin),
  async run({ gameId }: Doc<typeof schemas.requestJoin>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');
    requireRunning(game);
    await dropCutOffSeatsAsync(gameId);

    if (await Players.findOneAsync({ gameId, userId: user._id })) {
      throw new Meteor.Error(403, 'You already have a seat in this game.');
    }
    // Any state: a denied, dismissed or left row is what keeps that user out, and it says
    // nothing the pending one does not.
    const _id = joinRequestId(gameId, user._id);
    if (await JoinRequests.findOneAsync(_id)) throw new Meteor.Error(409, ALREADY_ASKED);
    if (game.joinRequestsClosed) throw new Meteor.Error(409, 'Join requests are disabled.');
    const { free, open } = await seatsAsync(game);
    if (free === 0) throw new Meteor.Error(403, 'Game is full.');
    if (open === 0) throw new Meteor.Error(403, 'Every free seat has a request.');
    const owner = await Meteor.users.findOneAsync(game.userId);
    if (!owner?.status?.online) throw new Meteor.Error(409, 'The game owner is offline.');

    const name = getUsername(user);
    try {
      await JoinRequests.insertAsync({
        _id,
        gameId,
        userId: user._id,
        name,
        status: JOIN_REQUEST_STATUS.PENDING,
        askedAt: Date.now(),
        answeredAt: null,
      });
    } catch (error) {
      // A second tab that slipped past the read above: the fixed `_id` refuses its insert.
      if (isDuplicateKey(error)) throw new Meteor.Error(409, ALREADY_ASKED);
      throw error;
    }
    await game.chatAsync(`${name} asked to join`);
  },
});

export const cancelJoinRequest = createMethod({
  name: 'cancelJoinRequest',
  validate: checkArgsWith(schemas.cancelJoinRequest),
  async run({ gameId }: Doc<typeof schemas.cancelJoinRequest>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    // Seated already, with the approved row not cleaned up yet: there is nothing to give up.
    if (await Players.findOneAsync({ gameId, userId: user._id })) {
      throw new Meteor.Error(403, 'You already have a seat in this game.');
    }
    // Never a denied, dismissed or left row: removing it would let the guest ask again.
    const removed = await JoinRequests.removeAsync({
      _id: joinRequestId(gameId, user._id),
      status: { $in: [JOIN_REQUEST_STATUS.PENDING, JOIN_REQUEST_STATUS.APPROVED] },
    });
    // No rate limit here, so no chat line without a row, or a loop could flood the room.
    if (removed === 0) throw new Meteor.Error(404, 'No request to withdraw.');
    await game.chatAsync(`${getUsername(user)} withdrew the request to join`);
  },
});

export const answerJoinRequest = createMethod({
  name: 'answerJoinRequest',
  validate: checkArgsWith(schemas.answerJoinRequest),
  async run({ gameId, userId, approve, stopRequests }: Doc<typeof schemas.answerJoinRequest>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can answer a join request.');
    }
    requireRunning(game);
    await dropCutOffSeatsAsync(gameId);
    const _id = joinRequestId(gameId, userId);
    const request = await JoinRequests.findOneAsync(_id);
    if (request?.status !== JOIN_REQUEST_STATUS.PENDING) {
      throw new Meteor.Error(409, 'That request is not waiting for an answer.');
    }
    // The request limit keeps this from failing but for two answers in the same instant;
    // nothing here is a transaction.
    if (approve && (await seatsAsync(game)).free === 0) {
      throw new Meteor.Error(403, 'Game is full.');
    }

    // On the pending status, so a double click writes once.
    const answered = await JoinRequests.updateAsync(
      { _id, status: JOIN_REQUEST_STATUS.PENDING },
      {
        $set: {
          status: approve ? JOIN_REQUEST_STATUS.APPROVED : JOIN_REQUEST_STATUS.DENIED,
          answeredAt: Date.now(),
        },
      }
    );
    if (answered === 0) return;
    const owner = getUsername(user);
    // A denial is told to nobody. While the players program, the guest can take the seat at
    // once; any other time, or when that cannot be done, the seat waits for the deal.
    if (approve) {
      // The approval is written: a seat that fails leaves it to the deal rather than answer
      // the owner with an error.
      const seated = await GameState.seatInProgramAsync(gameId, request).catch((err) => {
        console.error(`could not seat ${userId} in game ${gameId} at once`, err);
        return null;
      });
      if (seated) {
        await game.chatAsync(`${owner} approved ${request.name}`);
        await game.chatAsync(seated);
      } else {
        await game.chatAsync(`${owner} approved ${request.name} — joins at the next deal`);
      }
    }

    // Only with the answer that leaves no request waiting: one that arrived a moment before
    // keeps the door open until it is answered too.
    if (!stopRequests || game.joinRequestsClosed) return;
    const waiting = JoinRequests.find({ gameId, status: JOIN_REQUEST_STATUS.PENDING });
    if ((await waiting.countAsync()) > 0) return;
    // A plain `$set`, not a claim: the turn never reads or writes the field, and `step` stays put.
    await Games.updateAsync(gameId, { $set: { joinRequestsClosed: true } });
    await game.chatAsync(`${owner} disabled join requests`);
  },
});

// The owner removes another player: that player's leave, at the moments they could have left,
// and a dismissed request row that keeps them out of this game, as a denial does.
export const dismissPlayer = createMethod({
  name: 'dismissPlayer',
  validate: checkArgsWith(schemas.dismissPlayer),
  async run({ gameId, userId }: Doc<typeof schemas.dismissPlayer>) {
    // Logged in, as in createGame above.
    const user = (await Meteor.userAsync())!;
    const game = await Games.findOneAsync(gameId);
    if (!game) throw new Meteor.Error(404, 'Game id not found!');

    if (game.userId !== user._id) {
      throw new Meteor.Error(403, 'Only the owner can remove a player.');
    }
    // The owner's own way out is Cancel game, or a leave.
    if (userId === game.userId) throw new Meteor.Error(403, 'The owner cannot be removed.');
    const player = await Players.findOneAsync({ gameId, userId });
    if (!player) throw new Meteor.Error(404, 'That player is not in this game.');
    // Out already, and the row is their games-played credit.
    if (player.lives <= 0) throw new Meteor.Error(403, 'That player has no lives left.');
    if (game.gamePhase === GameState.PHASE.ENDED) throw new Meteor.Error(409, 'Game is over.');
    if (game.started && game.gamePhase !== GameState.PHASE.PROGRAM) {
      throw new Meteor.Error(403, 'You can only remove a player during the program phase');
    }

    const account = await Meteor.users.findOneAsync(userId);
    const name = account ? getUsername(account) : player.name;
    // The removal writes the dismissed row before the seat goes.
    await removePlayerAsync(
      game,
      player,
      `${getUsername(user)} removed ${name} from the game`,
      true
    );
  },
});

// The pickers show only to the player whose robot is reentering, only while its options are
// on the table, and only what is on offer. A call can come from the browser console as well,
// so the server checks all three, and returns what is on offer.
function respawnOptionsFor(game: Game, player: Player, respawnPhase: string, nothing: string) {
  if (
    game.gamePhase !== GameState.PHASE.RESPAWN ||
    game.respawnPhase !== respawnPhase ||
    game.selectOptions == null
  ) {
    throw new Meteor.Error(409, nothing);
  }
  if (game.respawnPlayerId !== player._id) {
    throw new Meteor.Error(403, 'It is not your robot that is reentering.');
  }
  return game.selectOptions;
}

export const selectRespawnPosition = createMethod({
  name: 'selectRespawnPosition',
  validate: checkArgsWith(schemas.selectRespawnPosition),
  async run({ gameId, x, y }: Doc<typeof schemas.selectRespawnPosition>) {
    const game = await Games.findOneAsync(gameId);
    // Logged in, as in createGame above, so there is a user id to query on.
    const player = await Players.findOneAsync({ gameId, userId: Meteor.userId()! });
    if (!game || !player) throw new Meteor.Error(404, `Game/Player not found! ${gameId}`);
    const options = respawnOptionsFor(
      game,
      player,
      GameState.RESPAWN_PHASE.CHOOSE_POSITION,
      'No position to choose right now.'
    );
    if (!options.some((option) => option.x === x && option.y === y)) {
      throw new Meteor.Error(400, 'That square is not on offer.');
    }

    // One answer per choice, and the clock's timeout gives the same one when the player
    // does not: a second send, or a send that lost to the clock, says nothing and stops.
    await GameState.respawnAtAsync(game, player, x, y, () =>
      player.chatAsync('chose position', `(${x},${y})`)
    );
  },
});

export const selectRespawnDirection = createMethod({
  name: 'selectRespawnDirection',
  validate: checkArgsWith(schemas.selectRespawnDirection),
  async run({ gameId, direction }: Doc<typeof schemas.selectRespawnDirection>) {
    const game = await Games.findOneAsync(gameId);
    // Logged in, as in createGame above, so there is a user id to query on.
    const player = await Players.findOneAsync({ gameId, userId: Meteor.userId()! });
    if (!game || !player) throw new Meteor.Error(404, `Game/Player not found! ${gameId}`);
    const options = respawnOptionsFor(
      game,
      player,
      GameState.RESPAWN_PHASE.CHOOSE_DIRECTION,
      'No direction to choose right now.'
    );
    if (!options.some((option) => option.dir === direction)) {
      throw new Meteor.Error(400, 'That direction is not on offer.');
    }

    // One answer per choice, as above.
    await GameState.faceAsync(game, player, direction, () =>
      player.chatAsync('reentered the race', direction)
    );
  },
});
