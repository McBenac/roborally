import { Cards } from '../collections/cards.ts';
import { Games, type Game, type GameDoc, type SegmentSnapshot } from '../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  type JoinRequestDoc,
} from '../collections/joinRequests.ts';
import { newCardsDoc, newPlayerDoc, Players, type Player } from '../collections/players.ts';
import { Board } from './board.ts';
import {
  CardLogic,
  owingCountAsync,
  scheduleAutoSubmit,
  startTimerIfLastOwingAsync,
} from './cardlogic.ts';
import { clockSeconds, respawnMsLeft } from './clock.ts';
import { GameLogic } from './gamelogic.ts';
import { getUsername } from './permissions.ts';
import { ringOrder } from './respawnOrder.ts';
import { freeRobotId, seatLimit } from './seats.ts';
import { shuffle } from './shuffle.ts';
import { Tile } from './tile.ts';

const PHASE = {
  IDLE: 'waiting',
  DEAL: 'deal',
  PROGRAM: 'program',
  PLAY: 'play',
  RESPAWN: 'respawn',
  ENDED: 'game ended',
} as const;

const PLAY_PHASE = {
  IDLE: 'waiting',
  REVEAL_CARDS: 'reveal',
  MOVE_BOTS: 'move bots',
  MOVE_BOARD: 'move board',
  LASERS: 'lasers',
  LASER_OPTIONS: 'laser options',
  CHECKPOINTS: 'checkpoints',
  REPAIRS: 'repairs',
} as const;

const RESPAWN_PHASE = {
  CHOOSE_POSITION: 'choose position',
  CHOOSE_DIRECTION: 'choose direction',
} as const;

// The four dispatchers, the respawn answers and the seat taken in PROGRAM are attached with
// `Object.assign` at the foot of this file, so tsc sees only the literal below and none of
// them — the same gap `GameLogicSurface` fills in gamelogic.ts. Naming them here is what every
// `GameState.*Async` call in this module, collections/games.ts, cardlogic.ts and the methods
// checks against; it cannot catch one later dropped from the `Object.assign`.
interface GameStateSurface {
  PHASE: typeof PHASE;
  PLAY_PHASE: typeof PLAY_PHASE;
  RESPAWN_PHASE: typeof RESPAWN_PHASE;
  nextGamePhaseAsync: typeof nextGamePhaseAsync;
  nextPlayPhaseAsync: typeof nextPlayPhaseAsync;
  nextRespawnPhaseAsync: typeof nextRespawnPhaseAsync;
  resumeAsync: typeof resumeAsync;
  respawnAtAsync: typeof respawnAtAsync;
  faceAsync: typeof faceAsync;
  scheduleRespawnTimeout: typeof scheduleRespawnTimeout;
  autoRespawnIfTimedOutAsync: typeof autoRespawnIfTimedOutAsync;
  seatInProgramAsync: typeof seatInProgramAsync;
}

export const GameState = { PHASE, PLAY_PHASE, RESPAWN_PHASE } as GameStateSurface;

// `buildHighscores` lives in `server/highscores.ts`, which shared code cannot import: it
// would pull server-only code into the client bundle. The server
// injects it as it loads. The phase machine is only ever driven from server methods, so
// the client never reaches the call sites below and the default is never invoked.
let buildHighscores = async () => {};

export function setBuildHighscores(fn: () => Promise<void>) {
  buildHighscores = fn;
}

// For code in both/ outside the phase machine that moves the rankings: a rename, an
// admin's delete. Same injected function; the default no-op is never reached, for the
// reason above.
export function buildHighscoresAsync() {
  return buildHighscores();
}

// The boot grace lives in server/boot.ts, out of reach for the same reason. After a restart
// mizzao:user-status shows everybody offline until their browser is back, and the boot sweep
// and the board nudge replay a stalled deal at exactly that moment: the deal must not take an
// approved guest's seat for it. The server injects the rule as it loads; false until then.
let inBootGrace = () => false;

export function setInBootGrace(fn: () => boolean) {
  inBootGrace = fn;
}

const _NEXT_PHASE_DELAY = 250;
const _ANNOUNCE_NEXT_PHASE = 1000;
const _ANNOUNCE_CARD_TIME = 1750; // match to .fadeInAndOut duration in game.scss
const _EXECUTE_CARD_TIME = 1000;

// game phases:
//
// Every write to the game document below is a claim — `game.advanceAsync(...)`, or one
// of the game methods that wrap it — and a claim that resolves to `false` means another
// driver has advanced this game since this one read it. That is the normal outcome for
// the second of two concurrent drivers (a double-clicked start, a player's timer-0
// submit racing the server's auto-submit, an overlapping recovery sweep), not an error:
// the loser has done nothing since its last successful write except idempotent work, so
// it simply returns and lets the winner carry on. Hence the `if (!(await ...)) return;`
// shape at every write. See `advanceAsync` in collections/games.ts.

async function nextGamePhaseAsync(gameId: string) {
  // All three dispatchers are reached only with the id of a game their caller has just
  // read or written, so each `!` records the TypeError a removed game already throws.
  const game = (await Games.findOneAsync(gameId))!;
  await new Promise((resolve) => Meteor.setTimeout(resolve, _NEXT_PHASE_DELAY));
  switch (game.gamePhase) {
    case GameState.PHASE.IDLE: {
      // The claim that starts the game is also where the deck is fixed: the seats cannot
      // change again in a way that should move a dealt card to the other deck.
      const count = await game.playerCntAsync();
      const deckSize = CardLogic.deckSizeFor(count);
      // Written `false` too: only `false` keeps a game out of the rankings, since a game
      // with no field predates it. A game started alone has nobody to lose to.
      const ranked = count >= 2;
      if (
        !(await game.advanceAsync({
          $set: { started: true, gamePhase: GameState.PHASE.DEAL, deckSize, ranked },
        }))
      )
        return;
      await playDealPhase(game);
      break;
    }
    case GameState.PHASE.DEAL:
      if (!(await game.stopAnnounceAsync())) return;
      await playDealPhase(game);
      break;
    case GameState.PHASE.PROGRAM:
      if (!(await game.startAnnounceAsync())) return;
      await playProgramCardsSubmitted(game);
      break;
    case GameState.PHASE.PLAY:
      if (game.waitingForRespawn.length > 0) {
        // `respawnPlayerId: null` marks "no robot picked yet", which is how a recovery
        // sweep tells this state apart from a respawn waiting on a human.
        const claimed = await game.advanceAsync({
          $set: {
            waitingForRespawn: game.waitingForRespawn.reverse(),
            gamePhase: GameState.PHASE.RESPAWN,
            respawnPlayerId: null,
          },
        });
        if (!claimed) return;
        await game.nextGamePhaseAsync();
      } else {
        await game.nextGamePhaseAsync(GameState.PHASE.DEAL);
      }
      break;
    case GameState.PHASE.RESPAWN:
      await playNextRespawn(game);
      break;
  }
}

async function playDealPhase(game: Game) {
  // Before the players are read, so a robot seated here is dealt in with the rest.
  await seatJoinersAsync(game);
  const players = await game.playersAsync();
  let playersToDeal: Player[] = [];

  // Phase 1: Update player states and return all cards to deck
  for (const player of players) {
    let dealCards = player.lives > 0;
    player.playedCardsCnt = 0;
    player.submitted = false;
    if (player.hasOptionCard('circuit_breaker') && player.damage >= 3) {
      player.powerState = GameLogic.DOWN;
      // Say why in chat: the trigger, the power-down and the discard all land in the
      // same deal pass, far too fast to follow from the UI alone.
      await player.chatAsync('powers down — Circuit Breaker triggered at 30%+ damage');
      await player.discardOptionCardAsync('circuit_breaker');
    }

    if (player.powerState === GameLogic.OFF) {
      // player was powered down last turn
      // -> can choose to stay powered down this turn
      player.optionalInstantPowerDown = true;
    } else if (player.powerState === GameLogic.DOWN) {
      // player announced power down last turn
      player.powerState = GameLogic.OFF;
      if (!player.optionalInstantPowerDown) {
        player.submitted = true;
        player.damage = 0;
        // Covers announced power-downs too — until now no power-down ever reached
        // the chat (togglePowerDown only console.logs), only the panel badge.
        await player.chatAsync('is powered down this turn');
      }
    }

    // A robot that ends the deal powered down holds no hand, whichever way it got there:
    // it stayed down, it was destroyed after announcing and is re-entering, or it is down
    // for the turn outright. Where a choice is still owed, it is made blind — a hand on
    // screen would turn it into a read on the cards rather than on the damage — and
    // `togglePowerDown` deals only once the player powers up.
    if (player.powerState === GameLogic.OFF) {
      dealCards = false;
    }

    await player.saveAsync();
    await CardLogic.discardCardsAsync(game, player);
    if (dealCards) {
      playersToDeal.push(player);
    }
  }

  // Phase 2: Shuffle the deck once after all cards are returned
  const deck = await game.getDeckAsync();
  console.log(`Shuffling deck with ${deck.cards.length} cards`);
  deck.cards = shuffle(deck.cards);
  await deck.saveAsync();

  // Phase 3: Deal cards to all eligible players (randomized order)
  playersToDeal = shuffle(playersToDeal);
  for (const player of playersToDeal) {
    await CardLogic.dealCardsAsync(game, player);
  }

  // A timed game starts its clock in the claim that opens PROGRAM, so no crash can leave a
  // timed round without one. Counted before the claim for that reason, and safely: every
  // `submitted` is saved above, and until the phase is PROGRAM nothing else writes one.
  const timerStart = game.timedRounds && (await owingCountAsync(game._id)) > 0 ? new Date() : null;
  // The mark is "two players at the same time, at least once", and a robot seated above can be
  // the second. In this claim, not beside the seat: a replay of the deal restores the seats
  // but not the game document. Never turned off; a game with no field predates the mark.
  const ranked = game.ranked === false && (await game.playerCntAsync()) >= 2;
  // Entering PROGRAM opens a new programming round. The counter gives every
  // submission a turn identity: playCards rejects a round number that no longer
  // matches, which is what stops a stale or replayed submit from a previous turn
  // from being accepted as this turn's program.
  const claimed = await game.advanceAsync({
    $set: {
      gamePhase: GameState.PHASE.PROGRAM,
      ...(ranked ? { ranked: true } : {}),
      ...(timerStart ? { timer: 1, timerStartedAt: timerStart } : {}),
    },
    $inc: { programRound: 1 },
  });
  if (!claimed) return;
  // Before the timed return below, or a timed game would never clean up.
  await clearSeatedRequestsAsync(game);
  if (timerStart) {
    scheduleAutoSubmit(game._id, timerStart, clockSeconds(game) * 1000);
    return;
  }
  // The deal itself can leave one player, or nobody, still owing an answer: a robot that
  // announced power-down last turn is submitted here without being asked, and eliminated
  // robots never answer at all. A timed game gets here only with nobody owing.
  if ((await startTimerIfLastOwingAsync(game)) === 0) {
    await game.nextGamePhaseAsync();
  }
}

// A guest the owner let in takes a seat first thing in the deal: the one stretch of the turn
// where nothing counts the players and every robot stands still. Oldest answer first. The
// requests stay until the claim that opens PROGRAM, so a replay — which restores the players
// and cards from before this — seats the same guests again.
async function seatJoinersAsync(game: Game) {
  const approved = await JoinRequests.find(
    { gameId: game._id, status: JOIN_REQUEST_STATUS.APPROVED },
    { sort: { answeredAt: 1 } }
  ).fetchAsync();
  for (const request of approved) await seatJoinerAsync(game, request);
}

async function seatJoinerAsync(game: Game, request: JoinRequestDoc) {
  const { _id: gameId } = game;
  // The guest can have given the seat up since the list was read.
  const current = { _id: request._id, status: JOIN_REQUEST_STATUS.APPROVED };
  if (!(await JoinRequests.findOneAsync(current))) return;
  // Read for this request and not once before the loop: a seat this deal gave already counts.
  // A seated user's row is a leftover the cleanup after the PROGRAM claim removes.
  if (await Players.findOneAsync({ gameId, userId: request.userId })) return;
  const user = await Meteor.users.findOneAsync(request.userId);
  const name = user ? getUsername(user) : request.name;
  if (!user?.status?.online) {
    // Passed over and kept for the next deal: after a restart everybody reads as offline.
    if (inBootGrace()) return;
    await dropRequestAsync(request);
    await game.chatAsync(`${name} was not here and lost the seat`);
    return;
  }
  // Two guests let in at the same instant can pass the request limit; the deal seats those
  // that fit.
  if ((await insertJoinerAsync(game, user, name)) === null) {
    await dropRequestAsync(request);
    await game.chatAsync(`No seat left for ${name}`);
    return;
  }
  await game.chatAsync(`${name} joined the game`);
}

// The seat itself, for the deal and for a guest let in while the players program: the lowest
// free robot, its square, and its player and cards rows. The id of the new player, or null
// when no robot is free, or with `startPointOnly` when a robot stands on the start point.
async function insertJoinerAsync(
  game: Game,
  user: Meteor.User,
  name: string,
  startPointOnly = false
) {
  const board = game.board();
  const players = await game.playersAsync();
  const robot = freeRobotId(board, players, seatLimit(game, board));
  if (robot === null) return null;
  // The start point it would have had at the start of the game, which is also its archive.
  const start = board.startpoints[robot];
  const { position, direction } = await entryAsync(game, board, players, start);
  if (startPointOnly && (position.x !== start.x || position.y !== start.y)) return null;
  const playerId = await Players.insertAsync({
    ...newPlayerDoc(game._id, user._id, name, game.boardName),
    // The index as a string, as startGame writes it.
    robotId: String(robot),
    start: { x: start.x, y: start.y, direction: start.direction },
    position,
    direction,
    // Owing cards from the start: the deal resets both anyway, and a seat taken while the
    // players program has no deal to do it.
    submitted: false,
    playedCardsCnt: 0,
  });
  await Cards.insertAsync(newCardsDoc(game._id, playerId, user._id));
  return playerId;
}

// A guest the owner lets in while the players program takes the seat at once, with a hand,
// and the clock makes room: a timed round starts over for everybody, and an untimed game's
// last-player clock stops, since two players now owe cards. Null when the moment is wrong —
// the clock has run out, nobody else still owes cards, a robot is off its archive, the guest
// is not here or no robot is free — and the request then waits for the deal, as before.
// Otherwise the chat line that announces the seat, for the caller to say after its own.
async function seatInProgramAsync(gameId: string, request: JoinRequestDoc) {
  const game = await Games.findOneAsync(gameId);
  if (!game || !programSeatOpen(game)) return null;
  // Nobody owing means a drive may already be starting the turn.
  if ((await owingCountAsync(gameId)) === 0) return null;
  if (!(await robotsOnArchivesAsync(game))) return null;
  // The guest can have given the seat up since the approval.
  const current = { _id: request._id, status: JOIN_REQUEST_STATUS.APPROVED };
  if (!(await JoinRequests.findOneAsync(current))) return null;
  if (await Players.findOneAsync({ gameId, userId: request.userId })) return null;
  const user = await Meteor.users.findOneAsync(request.userId);
  // The deal has the rule for a guest who is not here.
  if (!user?.status?.online) return null;
  const name = getUsername(user);
  // Its own start point or none: a robot on its archive can stand on it, and the square next
  // to that robot is the closeness the archive rule keeps out.
  const playerId = await insertJoinerAsync(game, user, name, true);
  if (playerId === null) return null;

  const claim = await claimProgramSeatAsync(gameId, playerId);
  if (!claim) {
    await unseatAsync(gameId, playerId);
    return null;
  }
  const { claimed, timerStart, clockStopped, clockBefore } = claim;
  if (timerStart) scheduleAutoSubmit(gameId, timerStart, clockSeconds(claimed) * 1000);
  // After the claim, so a seat that has to go again took no cards off the deck. `!`: inserted
  // above, and only a leave, the owner or the abandoned-game job removes a seat while the
  // players program; none of them can have found this one yet.
  const player = (await Players.findOneAsync(playerId))!;
  try {
    await CardLogic.dealCardsAsync(claimed, player);
  } catch (err) {
    // A claimed seat with no hand owes cards it cannot program, and the others would wait
    // on it. It goes, and the request, still approved, waits for the deal as the caller says.
    // The clock goes back to the one the claim replaced, unless a claim since has decided it
    // again. A timeout scheduled for that clock still acts on it if it has not fired yet. One
    // that fired during the claim and the deal found another clock and did nothing; the
    // `Recover stalled programming timers` job in server/cron.ts then ends the clock, 30–90 s
    // after it ran out.
    if (timerStart || clockStopped) await claimed.advanceAsync({ $set: clockBefore });
    await unseatAsync(gameId, playerId);
    throw err;
  }
  // Two players at the same time, at least once, as the claim that opens PROGRAM marks it.
  // Only once the hand is dealt: a seat that goes again never played.
  if (claimed.ranked === false && (await claimed.playerCntAsync()) >= 2) {
    await Games.updateAsync({ _id: gameId, ranked: false }, { $set: { ranked: true } });
  }
  await dropRequestAsync(request);
  // A submit that read the game before the claim could not arm the last-player clock after
  // it, so the count is made again: the new robot can be the only one owing by now.
  if (!timerStart) await startTimerIfLastOwingAsync(claimed);
  if (timerStart) return `${name} joined the game — the clock starts over`;
  if (clockStopped) return `${name} joined the game — the clock stops`;
  return `${name} joined the game`;
}

// Every robot in play stands on its archive, as the board stood at the start. A robot anywhere
// else can stand close to the new robot's start point, to the harm of either, and a program
// already submitted was written without the new robot on the board. Robots don't move while
// the players program, so this is read once. A robot out of lives, or waiting to reenter, is
// out of play wherever it is parked.
async function robotsOnArchivesAsync(game: Game) {
  const inPlay = (await game.playersAsync()).filter((p) => p.lives > 0 && !p.needsRespawn);
  return inPlay.every(
    ({ position, start }) => start && position.x === start.x && position.y === start.y
  );
}

// The clock is running or off. Once it has run out, the late players are being given random
// cards, and a new robot would get them too.
function programSeatOpen(game: Game) {
  return game.gamePhase === GameState.PHASE.PROGRAM && game.timer !== 0;
}

// Tries against the claims of concurrent submits, each judged on a fresh read.
const SEAT_CLAIM_TRIES = 5;

// The claim that makes a seat taken in PROGRAM count, with the clock it calls for. Someone
// besides the new robot has to still owe cards: the count only falls while the players
// program, so then no drive has decided to start the turn, and every later one counts the
// new robot. The game that won the claim, the start of a timed round's new clock, whether an
// untimed clock was running, and the clock the claim replaced; null when the seat has to go
// again.
async function claimProgramSeatAsync(gameId: string, playerId: string) {
  for (let attempt = 0; attempt < SEAT_CLAIM_TRIES; attempt++) {
    const game = await Games.findOneAsync(gameId);
    if (!game || !programSeatOpen(game)) return null;
    if ((await owingCountAsync(gameId)) <= 1) return null;
    // Two approvals from two of the owner's tabs at the same instant can pick the same robot.
    // `!`: inserted by the caller, and too new to have been removed, as above.
    const { robotId } = (await Players.findOneAsync(playerId))!;
    if ((await Players.find({ gameId, robotId }).countAsync()) > 1) return null;
    const timerStart = game.timedRounds ? new Date() : null;
    const clock = timerStart
      ? { timer: 1, timerStartedAt: timerStart }
      : { timer: -1, timerStartedAt: null };
    // Read before the claim, which writes its `$set` onto the game.
    const clockStopped = !timerStart && game.timer === 1;
    const clockBefore = { timer: game.timer, timerStartedAt: game.timerStartedAt };
    if (await game.advanceAsync({ $set: clock })) {
      return { claimed: game, timerStart, clockStopped, clockBefore };
    }
  }
  return null;
}

// A seat taken in PROGRAM that could not be made to count goes again, and the request waits
// for the deal. A drive that counted the robot in the meantime may have held the turn back
// for it, so the count is made again, as a leave makes it. Once the clock has run out, only
// with nobody owing: the force-submit drives only for a player it gives random cards, and a
// count beside one would hand the last late player a fresh clock.
async function unseatAsync(gameId: string, playerId: string) {
  await Cards.removeAsync({ playerId });
  await Players.removeAsync({ _id: playerId });
  const game = await Games.findOneAsync(gameId);
  if (!game) return;
  if (game.timer === 0 && (await owingCountAsync(gameId)) > 0) return;
  void CardLogic.driveAfterSubmitAsync(gameId).catch((err) =>
    console.error(`could not drive game ${gameId} on after a seat went again`, err)
  );
}

// By status, so a row a removal turned to 'dismissed' or 'left' a moment ago stays.
async function dropRequestAsync(request: JoinRequestDoc) {
  await JoinRequests.removeAsync({ _id: request._id, status: JOIN_REQUEST_STATUS.APPROVED });
}

type StartPoint = Board['startpoints'][number];

// A robot seated after the start enters on its start point, facing the way it says. With a
// robot standing there, it takes the square a reentering robot whose clock ran out would,
// facing the first way the reentry rule allows, or the start point's way if none is clear.
async function entryAsync(game: Game, board: Board, players: Player[], start: StartPoint) {
  // A robot waiting to reenter is out of play wherever it is parked.
  const taken = players.some(
    (player) =>
      !player.needsRespawn && player.position.x === start.x && player.position.y === start.y
  );
  if (!taken) return { position: { x: start.x, y: start.y }, direction: start.direction };
  const [square] = await freeSquaresNearAsync(game, board, start.x, start.y);
  if (!square) throw new Error(`No free square for a new robot in game ${game._id}`);
  const [clear] = await clearFacingsAsync(game, board, square.x, square.y);
  return {
    position: { x: square.x, y: square.y },
    direction: clear?.dir ?? start.direction,
  };
}

// Once the claim that opens PROGRAM has won, the requests of the guests this deal seated go;
// until then a replay of the deal needs them. A crash before this leaves them for the next
// deal, which skips a seated user and comes back here. Denied, dismissed and left rows stay:
// they keep the door shut. So does an approved row with no seat yet, passed over in the boot
// grace.
async function clearSeatedRequestsAsync(game: Game) {
  const approved = await JoinRequests.find({
    gameId: game._id,
    status: JOIN_REQUEST_STATUS.APPROVED,
  }).fetchAsync();
  for (const request of approved) {
    if (!(await Players.findOneAsync({ gameId: game._id, userId: request.userId }))) continue;
    await dropRequestAsync(request);
  }
}

async function playProgramCardsSubmitted(game: Game) {
  const claimed = await game.advanceAsync({
    $set: {
      gamePhase: GameState.PHASE.PLAY,
      playPhase: GameState.PLAY_PHASE.IDLE,
      playPhaseCount: 1,
    },
  });
  if (!claimed) return;
  await game.nextPlayPhaseAsync();
}

async function playNextRespawn(game: Game) {
  if (game.waitingForRespawn.length > 0) {
    // The queue is non-empty and holds ids of players of this game, so the pop and the
    // lookup both find one; `start` is written for every player by `startGame`, or by the
    // deal that seats a player after the start, before a robot can need respawning. Each
    // `!` records a TypeError this already throws.
    const player = (await Players.findOneAsync(game.waitingForRespawn.pop()))!;
    let nextPhase;
    const x = player.start!.x;
    const y = player.start!.y;
    // The robot itself never counts as the occupant of its start tile. This step has to
    // reach the same decision when it is run again — a restart replays it — and after
    // the first run the robot is already standing on that tile; without the `_id` check
    // a re-run would find it there and turn a CHOOSE_DIRECTION into a CHOOSE_POSITION.
    const occupant = await game.isPlayerOnTileAsync(x, y);
    if (occupant && occupant._id !== player._id) {
      nextPhase = GameState.RESPAWN_PHASE.CHOOSE_POSITION;
    } else {
      await GameLogic.respawnPlayerAtPosAsync(player, x, y);
      nextPhase = GameState.RESPAWN_PHASE.CHOOSE_DIRECTION;
    }
    // `selectOptions: null` until prepareChooseRespawn* writes this robot's options;
    // the client guards for it, and it is how a sweep knows no human is being waited on.
    // No clock either: this robot's starts when its first options land.
    const claimed = await game.advanceAsync({
      $set: {
        respawnPhase: nextPhase,
        respawnPlayerId: player._id,
        waitingForRespawn: game.waitingForRespawn,
        selectOptions: null,
        respawnUserId: null,
        respawnClockAt: null,
      },
    });
    if (!claimed) return;
    await game.nextRespawnPhaseAsync();
  } else {
    const claimed = await game.advanceAsync({
      $set: {
        gamePhase: GameState.PHASE.DEAL,
        respawnUserId: null,
        respawnPlayerId: null,
        selectOptions: null,
        respawnClockAt: null,
      },
    });
    if (!claimed) return;
    await game.nextGamePhaseAsync();
  }
}

// play phases:

async function nextPlayPhaseAsync(gameId: string) {
  // Same as nextGamePhaseAsync above.
  const game = (await Games.findOneAsync(gameId))!;
  await new Promise((resolve) => Meteor.setTimeout(resolve, _NEXT_PHASE_DELAY));
  switch (game.playPhase) {
    case GameState.PLAY_PHASE.IDLE:
      await game.nextPlayPhaseAsync(GameState.PLAY_PHASE.REVEAL_CARDS);
      break;
    case GameState.PLAY_PHASE.REVEAL_CARDS:
      await playRevealCards(game);
      break;
    case GameState.PLAY_PHASE.MOVE_BOTS:
      await playMoveBots(game);
      break;
    case GameState.PLAY_PHASE.MOVE_BOARD:
      await announceAsync(game, playMoveBoard);
      break;
    case GameState.PLAY_PHASE.LASERS:
      await announceAsync(game, playLasers);
      break;
    case GameState.PLAY_PHASE.CHECKPOINTS:
      await playCheckpoints(game);
      break;
    case GameState.PLAY_PHASE.REPAIRS:
      await announceAsync(game, playRepairs);
      break;
  }
}

async function announceAsync(game: Game, fn: (game: Game) => Promise<void>) {
  await new Promise((resolve) => Meteor.setTimeout(resolve, _ANNOUNCE_NEXT_PHASE));
  await fn(game);
}

async function playRevealCards(game: Game) {
  if (!(await game.advanceAsync({ $set: { playPhase: GameState.PLAY_PHASE.MOVE_BOTS } }))) return;

  const players = await game.livingPlayersAsync();
  for (const player of players) {
    if (player.isActive()) {
      const cards = player.cards;
      // Reset to 0 for every player by the deal phase, so it is a number by the time a
      // register reveals anything.
      const cardIndex = player.playedCardsCnt!;
      const chosenCards = await player.getChosenCardsAsync();
      console.log('reveal', cardIndex, chosenCards[cardIndex]);
      cards[cardIndex] = chosenCards[cardIndex];
      await Players.updateAsync(player._id, { $set: { cards: cards } });
    }
  }
  await GameState.nextPlayPhaseAsync(game._id);
}

// One queued register card. The `announceCard` field holds the same shape.
type QueuedCard = GameDoc['cardsToPlay'][number];

async function playMoveBots(game: Game) {
  const players = await game.activePlayersAsync();
  // play 1 card per player
  game.cardsToPlay = [];

  for (const player of players) {
    const chosenCards = await player.getChosenCardsAsync();
    // `playerId` is written below, on the cards that are actually queued, so the local
    // starts one field short of the document's shape. `playedCardsCnt` is a number by now
    // for the same reason as in playRevealCards.
    const card: { cardId: number; playerId?: string } = {
      cardId: chosenCards[player.playedCardsCnt!],
    };
    await Players.updateAsync(player._id, { $inc: { playedCardsCnt: 1 } });
    if (card.cardId >= 0) {
      card.playerId = player._id;
      game.cardsToPlay.push(card as QueuedCard);
    }
  }
  // cardId has same order as card priority
  game.cardsToPlay.sort((a, b) => b.cardId - a.cardId);
  if (!(await game.advanceAsync({ $set: { cardsToPlay: game.cardsToPlay } }))) return;
  if (game.cardsToPlay.length > 0) {
    await playMoveBot(game);
  } else {
    await game.nextPlayPhaseAsync(GameState.PLAY_PHASE.MOVE_BOARD);
  }
}

async function playMoveBot(game: Game) {
  // Only ever called with cards left to play — both call sites check first.
  const card = game.cardsToPlay.shift()!;
  const player = await Players.findOneAsync(card.playerId);
  // Skip the announce + execute for dead players: their card is dequeued
  // but their robot is off-board, so flashing their card on the bottom-right
  // teleport position would just be visual noise.
  const skip = !player || player.needsRespawn;
  if (skip) {
    if (!(await game.advanceAsync({ $set: { cardsToPlay: game.cardsToPlay } }))) return;
  } else {
    const announced = await game.advanceAsync({
      $set: {
        announceCard: card,
        cardsToPlay: game.cardsToPlay,
      },
    });
    if (!announced) return;
    await new Promise((resolve) => Meteor.setTimeout(resolve, _ANNOUNCE_CARD_TIME));
    if (!(await game.advanceAsync({ $set: { announceCard: null } }))) return;
    await GameLogic.playCard(player, card.cardId);
  }
  if (game.cardsToPlay.length > 0) {
    if (!skip) {
      await new Promise((resolve) => Meteor.setTimeout(resolve, _EXECUTE_CARD_TIME));
    }
    await playMoveBot(game);
  } else {
    await new Promise((resolve) => Meteor.setTimeout(resolve, _EXECUTE_CARD_TIME));
    if (!(await game.advanceAsync({ $set: { announceCard: null } }))) return;
    await game.nextPlayPhaseAsync(GameState.PLAY_PHASE.MOVE_BOARD);
  }
}

async function playMoveBoard(game: Game) {
  const players = await game.playersOnBoardAsync();
  await GameLogic.executeRollers(players);
  await GameLogic.executeExpressRollers(players);
  await GameLogic.executeGears(players);
  await GameLogic.executePushers(players);

  await game.nextPlayPhaseAsync(GameState.PLAY_PHASE.LASERS);
}

async function playLasers(game: Game) {
  const players = await game.playersOnBoardAsync();
  // The claim leaves the phase alone. The board draws the shots in CHECKPOINTS, from where
  // each robot stands, so the phase turns only once every robot has written this register's
  // shots: before that a robot that turned still holds the last ones, pointing the old way.
  // It turns before the damage, though: the death checks wait a second per destroyed robot
  // and take it off the board, and the volley is drawn with its victims still standing.
  if (!(await game.advanceAsync())) return;
  let turned: boolean | null = null;
  const turn = async () =>
    (turned = await game.setPlayPhaseAsync(GameState.PLAY_PHASE.CHECKPOINTS));
  await GameLogic.executeLasers(players, turn);
  // No robot on the board: nothing fired, and the phase turns here.
  if (turned === null) await turn();
  if (turned) await game.nextPlayPhaseAsync();
}

async function playCheckpoints(game: Game) {
  if (!(await checkIfWeHaveAWinner(game))) {
    if (game.playPhaseCount < 5) {
      const claimed = await game.advanceAsync({
        $set: { playPhase: GameState.PLAY_PHASE.REVEAL_CARDS },
        $inc: { playPhaseCount: 1 },
      });
      if (!claimed) return;
      await game.nextPlayPhaseAsync();
    } else {
      await game.nextPlayPhaseAsync(GameState.PLAY_PHASE.REPAIRS);
    }
  }
}

async function playRepairs(game: Game) {
  const players = await game.playersOnBoardAsync();
  await GameLogic.executeRepairs(players);
  await game.nextGamePhaseAsync();
}

async function checkCheckpoints(player: Player) {
  // Rules.pdf p.9 ("Powering Down"): a powered-down robot is inert for the whole turn, so
  // it neither touches a flag nor moves its archive. A dead robot is parked off the board
  // by now, but the guard says so instead of trusting the park to have landed first.
  if (!player.isActive()) return;
  const tile = await player.tileAsync();

  if (tile.checkpoint || tile.repair) {
    player.updateStartPosition();
    if (tile.checkpoint && tile.checkpoint === player.visited_checkpoints + 1) {
      player.visited_checkpoints++;
    }
    await player.saveAsync();
  }
}

// Resolves to true when the caller must not go on: the game ended here, or a lost claim
// showed another driver owns it. A lost claim announces nothing — the winner does.
async function checkIfWeHaveAWinner(game: Game) {
  const players = await Players.find({ gameId: game._id }).fetchAsync();
  const board = game.board();
  let ended = false;
  let lastManStanding: Player | false = false;
  let livingPlayers = 0;
  const messages: string[] = [];
  // An unranked game still names its winner; it only stays out of the rankings.
  const ranked = game.ranked !== false;

  for (const i in players) {
    const player = players[i];
    await checkCheckpoints(player);
    if (player.lives > 0) {
      livingPlayers++;
      lastManStanding = player;
    } else {
      messages.push(`Player ${player.name} ran out of lives`);
      console.log(`Player ran out of lives: ${player.name}`);
    }

    if (player.visited_checkpoints === board.checkpoints.length) {
      const claimed = await game.advanceAsync({
        $set: {
          gamePhase: GameState.PHASE.ENDED,
          winner: player.name,
          // The account key. `winner` is a display name and display names are not unique:
          // the rankings count wins per account, and the game list shows the winner's
          // current name, an unranked game's too.
          winnerUserId: player.userId,
          stopped: new Date().getTime(),
        },
      });
      if (!claimed) return true;
      messages.push(`Player ${player.name} won the game!!`);
      console.log(`Player won: ${player.name}`);
      if (ranked) {
        await buildHighscores();
        console.log('after build highscores');
      }
      ended = true;
      break;
    }
  }

  // `!ended` is not redundant with the `break` above: the break leaves every player after
  // the winner uncounted, so `livingPlayers` can read 1 on a legitimate checkpoint win and
  // fire the elimination branch on top of it — announcing and rebuilding a second time.
  if (!ended && livingPlayers === 0) {
    messages.push('All robots are dead');
    const claimed = await game.advanceAsync({
      $set: {
        gamePhase: GameState.PHASE.ENDED,
        winner: 'Nobody',
        stopped: new Date().getTime(),
      },
    });
    if (!claimed) return true;
    ended = true;
  } else if (!ended && livingPlayers === 1 && players.length > 1) {
    // `livingPlayers === 1` is exactly "the loop assigned this once", so the `false` it
    // started as cannot be what is here; the assertion records that rather than guarding.
    const survivor = lastManStanding as Player;
    messages.push(`Player ${survivor.name} won the game!!`);
    console.log(`Last player standing: ${survivor.name}`);
    const claimed = await game.advanceAsync({
      $set: {
        gamePhase: GameState.PHASE.ENDED,
        winner: survivor.name,
        winnerUserId: survivor.userId,
        stopped: new Date().getTime(),
      },
    });
    if (!claimed) return true;
    if (ranked) await buildHighscores();
    ended = true;
  }
  for (const msg of messages) {
    await game.chatAsync(msg);
  }
  return ended;
}

// respawn phases
async function nextRespawnPhaseAsync(gameId: string) {
  // Same as nextGamePhaseAsync above.
  const game = (await Games.findOneAsync(gameId))!;
  await new Promise((resolve) => Meteor.setTimeout(resolve, _NEXT_PHASE_DELAY));
  switch (game.respawnPhase) {
    case GameState.RESPAWN_PHASE.CHOOSE_POSITION:
      await prepareChooseRespawnPosition(game);
      break;
    case GameState.RESPAWN_PHASE.CHOOSE_DIRECTION:
      await prepareChooseRespawnDirection(game);
      break;
  }
}

// A respawn tile on offer. `dir` is filled in only in the choose-direction round, and
// `Doc` can only make a schema's *top-level* keys optional — the same nested gap
// `updateStartPosition` in collections/players.ts records.
type RespawnOption = NonNullable<GameDoc['selectOptions']>[number];

async function prepareChooseRespawnPosition(game: Game) {
  // Both respawn phases are dispatched by `playNextRespawn`, which picks the robot and
  // writes its id in the same claim; `start` is written by `startGame`, or by the deal that
  // seats a player after the start.
  const player = (await Players.findOneAsync(game.respawnPlayerId!))!;
  const x = player.start!.x;
  const y = player.start!.y;
  const selectOptions = await freeSquaresNearAsync(game, game.board(), x, y);
  await offerRespawnOptionsAsync(game, player, selectOptions);
}

// The free squares nearest (x,y), in the order a reentering robot is offered them; the first
// is where one whose clock runs out lands, and where a robot seated after the start enters
// when its start point is taken.
async function freeSquaresNearAsync(game: Game, board: Board, x: number, y: number) {
  const squares: RespawnOption[] = [];
  // House rule: the base game says "adjacent space" (radius 1). If every
  // adjacent square is a pit, off-board, or occupied, expand outward ring
  // by ring until at least one valid square is found, capped at the board's
  // longer dimension so the loop always terminates.
  const maxR = Math.max(board.width, board.height);
  for (let r = 1; r <= maxR && squares.length === 0; ++r) {
    // The first pass has always taken in (x,y) itself: the nearest square of all.
    const offsets = r === 1 ? [[0, 0], ...ringOrder(1)] : ringOrder(r);
    for (const [dx, dy] of offsets) {
      if (
        board.onBoard(x + dx, y + dy) &&
        !(await game.isPlayerOnTileAsync(x + dx, y + dy)) &&
        board.getTile(x + dx, y + dy).type !== Tile.VOID
      ) {
        squares.push({ x: x + dx, y: y + dy } as RespawnOption);
      }
    }
  }
  return squares;
}

async function prepareChooseRespawnDirection(game: Game) {
  // Same two invariants as prepareChooseRespawnPosition above.
  const player = (await Players.findOneAsync(game.respawnPlayerId!))!;
  const x = player.position.x;
  const y = player.position.y;
  const board = game.board();
  const onArchive = player.start!.x === x && player.start!.y === y;
  const facings = [0, 1, 2, 3].map((dir) => facingAt(x, y, dir));
  const selectOptions = onArchive ? facings : await clearFacingsAsync(game, board, x, y);
  // Nothing clear means robots close on all four lines: the rule cannot be met, so the player
  // still gets a choice rather than nothing to click until the clock runs out.
  await offerRespawnOptionsAsync(game, player, selectOptions.length > 0 ? selectOptions : facings);
}

// Direction `dir` from (x,y), with the square the robot faces.
function facingAt(x: number, y: number, dir: number): RespawnOption {
  const step = Board.to_step(dir);
  return { x: x + step.x, y: y + step.y, dir };
}

// Rules p.8: on any square but its archive, a robot cannot face another robot in its line of
// sight 3 spaces away or closer. The facings from (x,y) that leaves: up, right, down, left.
async function clearFacingsAsync(game: Game, board: Board, x: number, y: number) {
  const clear: RespawnOption[] = [];
  for (let dir = 0; dir < 4; ++dir) {
    if (!(await robotInSightAsync(game, board, x, y, Board.to_step(dir)))) {
      clear.push(facingAt(x, y, dir));
    }
  }
  return clear;
}

// End of the server's part: the options go on the table and the robot's clock starts, or
// goes on from where its position choice started it. The timeout gets what is left of the
// clock, so a direction offered after it ran out is taken at once.
async function offerRespawnOptionsAsync(
  game: Game,
  player: Player,
  selectOptions: RespawnOption[]
) {
  const respawnClockAt = game.respawnClockAt ?? new Date();
  const claimed = await game.advanceAsync({
    $set: { selectOptions, respawnUserId: player.userId, respawnClockAt },
  });
  if (!claimed) return;
  GameState.scheduleRespawnTimeout(game._id, respawnClockAt, respawnMsLeft(respawnClockAt));
}

// Whether a robot stands within 3 squares of (x,y) along `step`. The line ends at the board's
// edge and at a wall, as a robot laser's does.
async function robotInSightAsync(
  game: Game,
  board: Board,
  x: number,
  y: number,
  step: { x: number; y: number }
) {
  for (let seen = 0; seen < 3; ++seen) {
    if (!board.onBoard(x + step.x, y + step.y) || !board.canMove(x, y, step)) return false;
    x += step.x;
    y += step.y;
    if (await game.isPlayerOnTileAsync(x, y)) return true;
  }
  return false;
}

// The two answers a robot that reenters needs, each given by its player's method or by the
// clock's timeout. The two can race and nothing here is a transaction, so each half is safe
// when it lands second: the player write matches nothing, and the claim stops its caller.
// A crash between the halves leaves the options on the table for a robot already moved or
// turned; the next answer writes nothing and claims. `announce` is for the caller whose
// claim won, and runs before the drive so its line lands ahead of the next phase's.

// The robot moves only while it is still parked. No options after the claim until the
// directions land, which is also the state a sweep re-drives after a crash here.
async function respawnAtAsync(
  game: Game,
  player: Player,
  x: number,
  y: number,
  announce?: () => Promise<void>
) {
  await Players.updateAsync(
    { _id: player._id, needsRespawn: true, 'position.y': game.board().height },
    { $set: { position: { x, y } } }
  );
  await GameLogic.closeParkingGapAsync(player);
  const claimed = await game.advanceAsync({
    $set: { respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_DIRECTION, selectOptions: null },
  });
  if (!claimed) return;
  await announce?.();
  await GameState.nextRespawnPhaseAsync(game._id);
}

// The robot turns only while it still needs to. No robot picked after the claim is the
// respawn queue's own "next robot" state, which a sweep also re-drives; the clock ends here.
async function faceAsync(
  game: Game,
  player: Player,
  direction: number,
  announce?: () => Promise<void>
) {
  await Players.updateAsync(
    { _id: player._id, needsRespawn: true },
    { $set: { direction, needsRespawn: false } }
  );
  const claimed = await game.advanceAsync({
    $set: {
      respawnPlayerId: null,
      respawnUserId: null,
      selectOptions: null,
      respawnClockAt: null,
    },
  });
  if (!claimed) return;
  await announce?.();
  await GameState.nextGamePhaseAsync(game._id);
}

// The in-process end of a respawn clock, after `scheduleAutoSubmit` in cardlogic.ts.
// `delayMs` is what is left of the clock: all of it, part of it for a direction offered
// after a position, or for a clock the boot picks up, and 0 for one already past.
function scheduleRespawnTimeout(gameId: string, clockAt: Date, delayMs: number) {
  Meteor.setTimeout(
    Meteor.bindEnvironment(() =>
      // Fire-and-forget, so the catch is load-bearing. It cannot recover: the choice stays
      // on the table for the player, and the stalled-turn sweep tries again a minute on.
      GameState.autoRespawnIfTimedOutAsync(gameId, clockAt).catch(async (err) => {
        console.error(`autoRespawnIfTimedOutAsync failed for game ${gameId}`, err);
        // Guarded because the likeliest reason for getting here is a game that is gone.
        try {
          const game = await Games.findOneAsync(gameId);
          await game?.chatAsync('The reentry timer failed — please choose to continue.');
        } catch (announceErr) {
          console.error(`could not announce respawn timer failure for ${gameId}`, announceErr);
        }
      })
    ),
    delayMs
  );
}

// Indexed by direction: GameLogic.UP, RIGHT, DOWN, LEFT.
const FACING = ['up', 'right', 'down', 'left'];

// Up when it is on offer, else the first on offer going clockwise; up when nothing is.
function defaultRespawnDirection(options: RespawnOption[]) {
  const clockwise = [GameLogic.UP, GameLogic.RIGHT, GameLogic.DOWN, GameLogic.LEFT];
  return clockwise.find((dir) => options.some((option) => option.dir === dir)) ?? GameLogic.UP;
}

// The end of a respawn clock: the server gives the answer still owed. `clockAt` is the
// clock's identity, so a timeout left over from an earlier robot does nothing, and neither
// does one whose player answered in time. Running twice for one clock is safe — the timeout
// of the position step beside the direction step's, or beside the boot's or the sweep's —
// for the reason above `respawnAtAsync`.
async function autoRespawnIfTimedOutAsync(gameId: string, clockAt: Date) {
  const game = await Games.findOneAsync(gameId);
  if (
    !game ||
    game.gamePhase !== GameState.PHASE.RESPAWN ||
    game.respawnClockAt?.getTime() !== clockAt.getTime() ||
    game.selectOptions == null ||
    game.respawnPlayerId == null
  ) {
    return;
  }
  // Picked by `playNextRespawn`, and nobody can leave a game while a robot reenters.
  const player = (await Players.findOneAsync(game.respawnPlayerId))!;
  if (game.respawnPhase === GameState.RESPAWN_PHASE.CHOOSE_POSITION) {
    // The squares are offered nearest first, so the first is the default. The direction
    // step that follows finds the clock past and comes back here at once.
    const square = game.selectOptions[0];
    if (!square) throw new Error(`No square on offer for the robot reentering game ${gameId}`);
    await GameState.respawnAtAsync(game, player, square.x, square.y);
    return;
  }
  const direction = defaultRespawnDirection(game.selectOptions);
  await GameState.faceAsync(game, player, direction, async () => {
    // Read back: a player's own answer can land between this timeout's write and its
    // claim, and the line has to name where the robot really stands and faces.
    const placed = (await Players.findOneAsync(player._id)) ?? player;
    const { x, y } = placed.position;
    const facing = FACING[placed.direction ?? direction];
    await placed.chatAsync(`ran out of time and was placed at (${x},${y}), facing ${facing}`);
  });
}

// re-entry

const RESUME_CHAT = 'Server restarted — replaying this turn from the start';

// Pick a game up again after the process that was driving it died — or, from the sweep,
// after it has not moved for long enough to be presumed dead. One rule: the game document
// says where the turn is, its snapshot says where the current segment started, and nothing
// that happened in between is trusted.
async function resumeAsync(gameId: string) {
  const game = await Games.findOneAsync(gameId);
  if (!game) return;
  const replay = await resumeStepFor(game);
  if (!replay) return;
  // The touch: a claim with nothing to set. It moves `step` and `lastStepAt`, so a second
  // sweeper looking at the same game loses right here and never restores anything, and a
  // driver that turns out to be alive after all loses its next claim instead of fighting
  // the replay. It comes after the decision so that a game nobody needs to touch is not.
  if (!(await game.advanceAsync())) return;
  // Logged here rather than at the sweep's call site so that the line means work has
  // started, not work was considered. The sweep's filter is deliberately coarse — a PROGRAM
  // game passes it whether or not a human still owes cards — so a line at the call site
  // repeats every minute for the rest of such a game's life and says nothing.
  console.log(`Resuming stalled turn for game ${gameId}`);
  await replay();
}

// What re-entry means for the phase the game is in, as a function to run once the touch
// has been won — or null when a human is expected to act (PROGRAM with players still
// programming, RESPAWN with options on the table and time on the clock) or there is
// nothing to drive.
async function resumeStepFor(game: Game) {
  switch (game.gamePhase) {
    case GameState.PHASE.PLAY:
      if (!hasSnapshotFor(game)) return null;
      return async () => {
        // The game document's own play-start state — constants, because the respawn
        // queue is always empty when play begins and the rest is exactly what
        // playProgramCardsSubmitted writes. Claimed before the collections are restored,
        // so a loss here has changed nothing yet.
        const claimed = await game.advanceAsync({
          $set: {
            playPhase: GameState.PLAY_PHASE.IDLE,
            playPhaseCount: 1,
            cardsToPlay: [],
            announceCard: null,
            waitingForRespawn: [],
          },
        });
        if (!claimed) return;
        await game.restoreSnapshotAsync();
        await game.chatAsync(RESUME_CHAT);
        await GameState.nextPlayPhaseAsync(game._id);
      };
    case GameState.PHASE.DEAL:
      if (!hasSnapshotFor(game)) return null;
      return async () => {
        // The deal handler's own writes cover the game document; only the collections
        // go back. Re-entering through the dispatcher runs the DEAL case as usual.
        await game.restoreSnapshotAsync();
        await GameState.nextGamePhaseAsync(game._id);
      };
    case GameState.PHASE.RESPAWN: {
      // Two server-driven pieces, both safe to run again: pick the next robot, then compute
      // its options. Options already written means a human is choosing — leave it alone.
      if (game.respawnPlayerId == null) return () => GameState.nextGamePhaseAsync(game._id);
      if (game.selectOptions == null) return () => GameState.nextRespawnPhaseAsync(game._id);
      // Only while the robot's clock runs, though. A choice still on the table after it has
      // lost the timeout that should have answered, so answering is the third piece.
      const clockAt = game.respawnClockAt;
      if (clockAt == null || respawnMsLeft(clockAt) > 0) return null;
      return () => GameState.autoRespawnIfTimedOutAsync(game._id, clockAt);
    }
    case GameState.PHASE.PROGRAM: {
      // Everyone submitted and nobody drove on: the process died in the ~250 ms between
      // the last submit and the PLAY write, or the last submitter's claim lost to another
      // player's concurrent submit. No human is expected to act, so kick it.
      const programming = await Players.find({
        gameId: game._id,
        lives: { $gt: 0 },
        submitted: false,
      }).countAsync();
      if (programming > 0) return null;
      return async () => {
        // What the last submitter's claim would have written. Without it a `timer: 0`
        // left behind by a timeout that found nobody left to submit would follow the game
        // into its next program phase — where every client auto-submits on sight of it.
        if (!(await game.advanceAsync({ $set: { timer: -1, timerStartedAt: null } }))) return;
        await GameState.nextGamePhaseAsync(game._id);
      };
    }
    default:
      // IDLE and ENDED: nothing to resume.
      return null;
  }
}

// The claim that enters a segment writes `gamePhase` and the snapshot together, so a
// mismatch cannot come from this code — treat one as a bug and leave the game alone.
function hasSnapshotFor(game: Game) {
  // The schema says `Any` on that field on purpose, so the shape is asserted here — the
  // second of the two read sites, next to `restoreSnapshotAsync` in collections/games.ts.
  const segment = (game.segmentSnapshot as SegmentSnapshot | undefined)?.segment;
  if (segment === game.gamePhase) return true;
  console.error(
    `resumeAsync: game ${game._id} is in ${game.gamePhase} but its snapshot is for ${segment ?? 'nothing'}`
  );
  return false;
}

Object.assign(GameState, {
  nextGamePhaseAsync,
  nextPlayPhaseAsync,
  nextRespawnPhaseAsync,
  resumeAsync,
  respawnAtAsync,
  faceAsync,
  scheduleRespawnTimeout,
  autoRespawnIfTimedOutAsync,
  seatInProgramAsync,
});
