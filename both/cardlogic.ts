import type { Mongo } from 'meteor/mongo';
import { Cards, type CardDoc } from '../collections/cards.ts';
import { Games, type Game } from '../collections/games.ts';
import { Players, type Player } from '../collections/players.ts';
import { changeDeckCardsAsync, Decks } from '../collections/deck.ts';
import { clockSeconds } from './clock.ts';
import { GameLogic } from './gamelogic.ts';
import { GameState } from './gamestate.ts';

// What a card id means once it is looked up: how far it turns the robot, how far it moves
// it, and the name the board announces.
export interface CardType {
  direction: number;
  position: number;
  name: string;
}

// How often a submit's drive reads the game again after losing its claim. Each retry
// follows a claim somebody else made in between, so a handful covers any burst of them.
const DRIVE_CLAIM_TRIES = 5;

// Exported so the cron watchdog can re-drive a timer the server lost — see
// "Recover stalled programming timers" in server/cron.ts. Recovery deliberately reuses
// this exact function rather than reimplementing it, so the two cannot drift; the guards
// below are what make calling it a second time safe.
export async function autoSubmitIfTimedOut(gameId: string, expectedStart: Date) {
  const game = await Games.findOneAsync(gameId);
  // Bail out if the game is gone (everyone left it while its clock ran), if it has left the
  // program phase, if the timer has been reset (manual submit completed the turn) or if a
  // new timer instance was started for a later turn — without this check, a stale
  // setTimeout from a previous turn can auto-submit a player who still has time on their
  // current programming timer.
  if (
    !game ||
    game.gamePhase !== GameState.PHASE.PROGRAM ||
    game.timer !== 1 ||
    game.timerStartedAt == null ||
    game.timerStartedAt.getTime() !== expectedStart.getTime()
  ) {
    return;
  }
  console.log('time up! setting timer to 0');
  // The check above, made atomic: the selector pins the timer instance, so a second
  // caller for the same timer (the cron sweep beside the live setTimeout) matches nothing
  // and stops. The expiry belongs to the caller whose write landed; a second force-submit
  // beside it would verify the same stragglers again. Not a claim: `step` stays put.
  const expired = await Games.updateAsync(
    { _id: gameId, timer: 1, timerStartedAt: expectedStart },
    { $set: { timer: 0, timerStartedAt: null } }
  );
  if (expired === 0) return;
  await new Promise((resolve) => Meteor.setTimeout(resolve, 2500));
  await forceSubmitStragglersAsync(gameId, game.programRound);
}

// How many players still owe an answer this round. "Owes an answer" is cards, or a
// powered-down robot confirming it is staying down; an eliminated robot never answers, so
// it is never waited for.
export async function owingCountAsync(gameId: string) {
  return await Players.find({ gameId, lives: { $gt: 0 }, submitted: false }).countAsync();
}

// Called from everywhere the set of players who still owe an answer can change: the deal,
// a submit, and a player leaving mid-programming. Two rules for the clock, one per mode.
//
// An untimed game: exactly one player left to hear from starts the 30 s clock. Their own
// submit is what would otherwise start it, and it is never coming. A solo game is the one
// exception: there is nobody to wait for, so its programming stays untimed. A clock already
// running is left alone, which only the leave path can reach: a player who had already
// submitted walking out does not change who is owed, and re-arming there would hand the
// last programmer a fresh 30 s every time somebody else quit.
//
// A timed game: never here. Its one clock per round starts in the claim that opens the
// program phase (`playDealPhase` in gamestate.ts), and no submit, leave or expired clock
// buys the players still owing another 30 s.
//
// Resolves to how many players still owe, in both modes, so the caller can drive the turn
// on when that is none.
export async function startTimerIfLastOwingAsync(game: Game) {
  const owing = await owingCountAsync(game._id);
  if (!game.timedRounds && owing === 1 && game.timer !== 1 && (await game.playerCntAsync()) > 1) {
    await startProgramTimerAsync(game);
  }
  return owing;
}

// Arm the 30 s programming clock of an untimed game, for the one player still owing: the
// submit or the leave that leaves one player programming, or a deal that opens the program
// phase with only one player able to program. A lost claim means another driver owns the
// game, so this one stops.
export async function startProgramTimerAsync(game: Game) {
  // The start time is the clock's identity: the scheduled callback acts only on this one.
  const timerStart = new Date();
  if (!(await game.advanceAsync({ $set: { timer: 1, timerStartedAt: timerStart } }))) return;
  scheduleAutoSubmit(game._id, timerStart, clockSeconds(game) * 1000);
}

// Schedule the force-submit that ends the clock `timerStart` names. Apart from the arming
// claim because that claim has two shapes: the one above, and a timed game's deal, which
// arms inside the claim that opens the program phase. `delayMs` is the clock's length, or
// what is left of it for a clock the boot picks up part-way through. No default: a caller
// that forgot it would cut a 60- or 90-second clock to 30.
export function scheduleAutoSubmit(gameId: string, timerStart: Date, delayMs: number) {
  Meteor.setTimeout(
    Meteor.bindEnvironment(() =>
      // Fire-and-forget, so the catch is load-bearing: without it a rejection here
      // becomes an unhandled promise rejection. It cannot recover, though — if this
      // throws, nobody is force-submitted and the game sits in the program phase
      // indefinitely. The gameId is in the message because this log line is the only
      // trace such a game leaves.
      autoSubmitIfTimedOut(gameId, timerStart).catch(async (err) => {
        console.error(`autoSubmitIfTimedOut failed for game ${gameId}`, err);
        // Say so in the game chat: without this the turn simply stops and the
        // players have no idea why. Guarded because the game can be gone by now.
        try {
          const game = await Games.findOneAsync(gameId);
          await game?.chatAsync(
            'The programming timer failed — please submit your cards to continue.'
          );
        } catch (announceErr) {
          console.error(`could not announce timer failure for ${gameId}`, announceErr);
        }
      })
    ),
    delayMs
  );
}

// The tail of the timeout: submit whatever every player who has not answered has on the
// table, then drive the turn once. On its own so the cron sweep can run it for a game whose
// process died inside the 2.5 s grace above — `timer: 0`, `timerStartedAt` cleared, and
// with the stragglers' tabs gone nothing left to re-send the submits. A straggler has to
// be alive: a robot out of lives keeps `submitted: false` through the program phase, but
// nobody is waiting for it.
//
// `programRound` is the round the caller saw expire. Every caller sleeps or awaits a whole
// turn before it gets here, so anything but that round's open `timer: 0` window is left
// alone: the players of a later round still have their time.
export async function forceSubmitStragglersAsync(gameId: string, programRound: number) {
  const game = await Games.findOneAsync(gameId);
  // No game is an answer too: one removed during the wait has nobody left to submit for.
  if (
    !game ||
    game.gamePhase !== GameState.PHASE.PROGRAM ||
    game.timer !== 0 ||
    game.programRound !== programRound
  ) {
    return;
  }
  const stragglers = await Players.find({
    gameId,
    submitted: false,
    lives: { $gt: 0 },
  }).fetchAsync();
  let marked = 0;
  let failure: unknown = null;
  for (const { _id } of stragglers) {
    // One player failing must not keep the others from being submitted, or the turn from
    // being driven. The first failure is thrown once the rest are done, so the caller still
    // tells the players (`scheduleAutoSubmit`) or logs it.
    try {
      // Read again right before the mark: a player can submit or power up while the ones
      // before are verified, and a stale document would verify twice or repair for free.
      const straggler = await Players.findOneAsync({ _id, submitted: false });
      if (!straggler) continue;
      console.log(`Player ${straggler.name} did not respond, submitting random cards`);
      // Lost to the player's own submit landing in the same moment: that one drives.
      if (await CardLogic.markSubmittedAsync(straggler)) marked++;
    } catch (err) {
      console.error(`Could not submit for player ${_id} in game ${gameId}`, err);
      failure ??= err;
    }
  }
  // Nobody marked means the last submit came from somewhere else, and so does the drive.
  if (marked > 0) await CardLogic.driveAfterSubmitAsync(gameId);
  if (failure) throw failure;
}

// How often a submit's verify reads the cards row again when a write landed between its read
// and its own write. The second read finds what that write left, so a few is plenty.
const VERIFY_TRIES = 3;

async function verifySubmittedCardsAsync(player: Player) {
  for (let tries = 0; tries < VERIFY_TRIES; tries++) {
    const approved = await verifyOnceAsync(player);
    if (approved) return approved;
  }
  throw new Meteor.Error(409, 'The cards moved while the program was being submitted.');
}

// The approved register view, or null when the cards row moved under the verify and nothing
// was written.
async function verifyOnceAsync(player: Player) {
  const shown = [...player.cards];
  // check if all played cards are available from original hand...
  // Except locked cards, those are not in the hand.
  // One read for both lists: a submit running beside this one writes them together, and
  // reading them apart could pair its hand with the registers from before it.
  const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
  const availableCards = [...(cardsDoc?.handCards ?? [])];
  const submittedCards = [...(cardsDoc?.chosenCards ?? [])];
  // compute notLockedCards inline to avoid sync DB call inside notLockedCards()
  const notLockedCnt = player.notLockedCnt();
  const notLockedCardsList =
    player.lockedCnt() === GameLogic.CARD_SLOTS ? [] : submittedCards.slice(0, notLockedCnt);

  // A register card missing from the hand was taken out of it by an earlier run of this
  // verify: `selectCard` only places hand cards. That run was cut short before
  // `submitted` landed, or it is a second submit running beside this one, and either way
  // the card is still the player's. Counted as held, so the retry plays the same program
  // instead of calling every register illegal. Only ids the deck has, so an id that never
  // came from it is still replaced.
  const takenOut = takenFromHand(cardsDoc, notLockedCnt);
  if (takenOut.length > 0) {
    const deckSize = await (await player.gameAsync()).deckSizeAsync();
    availableCards.push(...takenOut.filter((card) => CardLogic.cardType(card, deckSize)));
  }

  // Phase 1: reserve every legally-programmed card. Placing a card in a register does
  // not remove it from the hand, so the hand still contains the programmed cards — a
  // single check-and-fill pass let the random draw for an earlier empty slot consume a
  // card programmed in a later slot, which was then evicted as "illegal". Reserving
  // first means the fills below only ever draw from the unprogrammed remainder.
  const legal = new Array(notLockedCardsList.length).fill(false);
  for (let i = 0; i < notLockedCardsList.length; i++) {
    const card = notLockedCardsList[i];
    if (card >= 0) {
      const handIndex = availableCards.indexOf(card);
      if (handIndex !== -1) {
        availableCards.splice(handIndex, 1);
        legal[i] = true;
      } else {
        console.warn(`illegal card detected: ${card}! (removing card)`);
      }
    } else {
      console.warn('Not enough cards submitted');
    }
  }

  // Phase 2: random-fill the empty and illegal slots from what remains.
  for (let i = 0; i < notLockedCardsList.length; i++) {
    if (legal[i]) continue;
    if (availableCards.length > 0) {
      // grab card from hand
      const cardIdFromHand = availableCards.splice(
        Math.floor(Math.random() * availableCards.length),
        1
      )[0];
      console.warn('Handing out random card', cardIdFromHand);
      submittedCards[i] = cardIdFromHand;
      shown[i] = CardLogic.RANDOM;
    } else {
      console.error(`No available cards to fill slot ${i}!`);
      submittedCards[i] = CardLogic.EMPTY;
      shown[i] = CardLogic.EMPTY;
    }
  }

  if (!cardsDoc) return shown;
  // Written only over the row as it was read. A second submit beside this one (two tabs, or
  // the client's timer-0 submit beside the force-submit) can read the same short program and
  // fill it with other random cards; written after the first one's claim, it would change a
  // submitted program. The one that loses reads again, finds the program taken out of the
  // hand, and plays it as it stands. An array in a selector matches the field whole.
  const { _id, handCards, chosenCards } = cardsDoc;
  const asRead = { _id, handCards, chosenCards } as Mongo.Selector<CardDoc>;
  const written = await Cards.updateAsync(asRead, {
    $set: { handCards: availableCards, chosenCards: submittedCards },
  });
  return written > 0 ? shown : null;
}

// How often a stay-down submit reads the registers again when they changed under its write.
const RELEASE_TRIES = 3;

// The cards in registers `firstLocked`..4 of a robot that stays powered down, back to the
// deck, under the claim the submit just made. The registers are emptied first, on the row
// as it was read, and the cards go to the deck only after: a crash in between loses them
// rather than putting the same card in the game twice.
async function releaseLockedAsync(player: Player, firstLocked: number) {
  for (let attempt = 0; attempt < RELEASE_TRIES; attempt++) {
    const read = await Cards.findOneAsync({ playerId: player._id });
    if (!read) return;
    const released = read.chosenCards.slice(firstLocked).filter((card) => card >= 0);
    if (released.length === 0) return;
    const chosenCards = read.chosenCards.map((card, i) =>
      i < firstLocked ? card : CardLogic.EMPTY
    );
    // An array value matches the whole array field, in order; the selector type knows only
    // the element form, hence the cast.
    const asRead = { _id: read._id, chosenCards: read.chosenCards } as Mongo.Selector<CardDoc>;
    if ((await Cards.updateAsync(asRead, { $set: { chosenCards } })) > 0) {
      await changeDeckCardsAsync(player.gameId, (deck) => deck.push(...released));
      return;
    }
  }
  throw new Error(`The registers of player ${player._id} kept changing under the release`);
}

// The unlocked register cards that are no longer in the hand, each once. Before a submit
// none are: `selectCard` places only hand cards, and placing one leaves it in the hand.
// The submit's verify takes the program out of the hand, so a non-empty answer means a
// submit has verified this program already.
export function takenFromHand(cardsDoc: CardDoc | undefined, notLockedCnt: number) {
  if (!cardsDoc) return [];
  const hand = new Set(cardsDoc.handCards);
  const registers = cardsDoc.chosenCards.slice(0, Math.max(0, notLockedCnt));
  return [...new Set(registers.filter((card) => card >= 0 && !hand.has(card)))];
}

// Card ids are only meaningful against the deck they were dealt from, and the two decks
// disagree about every id past the u-turn band. Sizes, not player counts, are what the
// lookups take — see `deckSizeFor` and `cardType`.
function total(deck: readonly number[]) {
  return deck.reduce((sum, cardTypeCnt) => sum + cardTypeCnt, 0);
}

export class CardLogic {
  static _MAX_NUMBER_OF_CARDS = 9;
  // A deck has to cover every card held at once: nine per player, plus one for the single
  // `extra_memory` option (the option deck holds one of each, so only one player can have
  // it). 12 players need 109 of the 126-card deck; 14 would need 127.
  static MAX_PLAYERS = 12;
  static EMPTY = -1;
  static COVERED = -2;
  static DAMAGE = -3;
  static RANDOM = -4;

  static _cardTypes: Record<number, CardType> = {
    0: { direction: 2, position: 0, name: 'u-turn' },
    1: { direction: 1, position: 0, name: 'turn-right' },
    2: { direction: -1, position: 0, name: 'turn-left' },
    3: { direction: 0, position: -1, name: 'step-backward' },
    4: { direction: 0, position: 1, name: 'step-forward' },
    5: { direction: 0, position: 2, name: 'step-forward-2' },
    6: { direction: 0, position: 3, name: 'step-forward-3' },
  };

  static _8_deck: readonly number[] = [
    6, // u turn
    18, // right turn
    18, // left turn
    6, // step back
    18, // step 1
    12, // step 2
    6, // step 3
  ];

  static _12_deck: readonly number[] = [
    9, // u turn
    27, // right turn
    27, // left turn
    9, // step back
    27, // step 1
    18, // step 2
    9, // step 3
  ];

  // The option cards a game deals, keyed by name. A dictionary rather than a list
  // because nothing may depend on the order: the decks store these names, and a card
  // added in the middle of a list used to re-point every position after it.
  // Commented lines are options the rules have and this app does not implement yet.
  static _option_cards: Readonly<Record<string, string>> = {
    // Abort Switch: Replaces a register card with a random one from the deck, and does the same for all remaining registers.
    ablative_coat: 'Absorbs the next 30% damage your robot receives.',
    // Brakes: Allows your robot to move zero spaces when executing a Move 1 card.
    circuit_breaker:
      'If you have 30% or more damage at the end of your turn, your robot will begin the next turn powered down',
    // Conditional: Triggers an action based on specific board states or events.
    'double-barreled_laser':
      'Whenever your robot fires its main laser, it fires two shots instead of one. You may use this Option with Fire Control and/or High-Power Laser.',
    extra_memory: 'You receive one extra Program card each turn.',
    // Fire Control: Modifies weapon firing capabilities.
    // Flywheel: Extra cards for your robot's movement in a future turn.
    // Fourth Gear: Move 4 instead of 3
    // Gyroscopic Stabilizer: Prevents unwanted rotations.
    'high-power_laser':
      "Your robot's main laser can shoot through one wall or robot to get to a target robot. If you shoot through a robot, that robot also receives full damage. You may use this Option with Fire Control and/or Double-Barreled Laser.",
    // Mechanical Arm: Touch a checkpoint from a square away
    // Mini Howitzer: fires and pushes a robot 5 uses
    // Power-Down Shield: Protects while powered down.
    // Pressor Beam: pushes instead of laser fire
    // Radio Control: Controls another robot's actions.
    ramming_gear:
      'Whenever your robot pushes or bumps into another robot, that robot receives 10% damage.',
    'rear-firing_laser':
      'Your robot has a rear-firing laser in addition to its main laser. This laser follows all the same rules as the main laser',
    // Recompile: Replaces hand once per turn in exchange for a point of damage
    // Reverse Gear: Backup 2 instead of 1
    // Scrambler: Replace a next card in targets hand
    // Shield: Protects against damage during a turn
    superior_archive:
      "When reentering play after being destroyed, your robot doesn't receive the normal 20% damage",
    // Tractor Beam: Pulls a targeted robot toward you
    // Turret: choose which direction laser comes out
  };

  static async discardCardsAsync(game: Game, player: Player) {
    const deck = await game.getDeckAsync();

    const playerCards = await Cards.findOneAsync({ playerId: player._id });
    if (playerCards) {
      for (const unusedCard of playerCards.handCards) {
        if (unusedCard >= 0) {
          deck.cards.push(unusedCard);
        }
      }
      const { chosenCards } = playerCards;
      // compute notLockedCards inline using already-fetched chosenCards
      const notLockedCards =
        player.lockedCnt() === GameLogic.CARD_SLOTS
          ? []
          : chosenCards.slice(0, player.notLockedCnt());
      for (let i = 0; i < notLockedCards.length; i++) {
        // Rule note: You don't keep a discard pile. You always use the complete deck
        const discardCard = notLockedCards[i];
        if (discardCard >= 0) {
          deck.cards.push(discardCard);
        }
        player.cards[i] = this.EMPTY;
        chosenCards[i] = this.EMPTY;
      }

      await Players.updateAsync(player._id, {
        $set: {
          cards: player.cards,
          playedCardsCnt: 0,
          chosenCardsCnt: player.lockedCnt(),
        },
      });
      await Cards.updateAsync(
        { playerId: player._id },
        {
          $set: {
            handCards: [],
            chosenCards,
          },
        }
      );
    }

    console.log(`${player.name}: returned cards, new total: ${deck.cards.length}`);
    return await deck.saveAsync();
  }

  static async dealCardsAsync(game: Game, player: Player) {
    //for every damage you get a card less
    let nrOfNewCards = this._MAX_NUMBER_OF_CARDS - player.damage;
    if (player.hasOptionCard('extra_memory')) {
      nrOfNewCards++;
    }
    // The deal phase saves the deck before it deals. Without one, the deck the game starts
    // with is built and saved first, as `getDeckAsync` has always done here.
    if (!(await Decks.findOneAsync({ gameId: game._id }))) {
      await (await game.getDeckAsync()).saveAsync();
    }
    //grab card from deck, so it can't be handed out twice: a deal running beside this one
    //(two robots powered up at once, a guest seated meanwhile) draws from what this leaves
    const drawn = await changeDeckCardsAsync(game._id, (cards) => {
      const hand: number[] = [];
      for (let i = 0; i < nrOfNewCards; i++) {
        const card = cards.pop();
        // The deck holds more cards than every hand together can, so an empty one is a bug
        // in the deal, not a state to carry on from with `undefined` in a hand.
        if (card === undefined) {
          throw new Error(`Deck exhausted for game ${game._id}`);
        }
        hand.push(card);
      }
      return { hand, left: cards.length };
    });
    // Saved just above, and a game's deck goes only with the game.
    const { hand: handCards, left } = drawn!;
    console.log(`${player.name}: hand cards ${handCards.length}, new total: ${left}`);

    // After the draw. Cut off between the two writes, the drawn cards are in neither the deck
    // nor the hand: chosen over the other order, where a card could be in both.
    const written = await Cards.updateAsync(
      { playerId: player._id },
      {
        $set: {
          handCards,
        },
      }
    );
    // The seat went after the draw (the owner removed the robot as it powered up), and the
    // removal put back what the row held then. The hand has nowhere to go but the deck.
    if (!written) {
      await changeDeckCardsAsync(game._id, (cards) => cards.push(...handCards));
      console.log(`${player.name}: no cards row, hand back in the deck`);
    }
  }

  // `onSubmitted` runs once `submitted: true` is written and before the turn this submit
  // may drive, so `playCards` can free its connection without opening a double submit.
  static async submitCardsAsync(player: Player, onSubmitted?: () => void) {
    // A submit that lost the claim leaves the drive to the one that won it.
    if (!(await this.markSubmittedAsync(player))) return;
    onSubmitted?.();
    return await this.driveAfterSubmitAsync(player.gameId);
  }

  // The write half of a submit, apart from the drive so the timeout can mark every
  // straggler before the turn starts: the drive awaits the whole turn and the next deal.
  //
  // `submitted: true` is a claim on `submitted: false`, and resolves to whether this call
  // made it. Two submits for the same player — two tabs, or the client's timer-0 submit
  // beside the server's own — both get here, and only one of them may count. The cards
  // are written before the claim, so a player marked submitted always has a verified
  // program; the verify above is what makes a second run of it, or a retry after a crash
  // between the two writes, land on the same program.
  static async markSubmittedAsync(player: Player) {
    if (player.isPoweredDown()) {
      // Staying down repairs every point, and only damage locks a register, so the cards
      // the last power-down left locked go back to the deck with it. Left in place they sat
      // in registers nothing locked, until the next lock drew over them and lost them.
      const firstLocked = GameLogic.CARD_SLOTS - player.lockedCnt();
      const cards = player.cards.map((card, i) => (i < firstLocked ? card : this.EMPTY));
      const claimed = await Players.updateAsync(
        { _id: player._id, submitted: false },
        { $set: { submitted: true, damage: 0, cards, chosenCardsCnt: 0 } }
      );
      if (claimed === 0) return false;
      if (firstLocked < GameLogic.CARD_SLOTS) await releaseLockedAsync(player, firstLocked);
      return true;
    }
    const approvedCards = await verifySubmittedCardsAsync(player);
    const claimed = await Players.updateAsync(
      { _id: player._id, submitted: false },
      {
        $set: {
          submitted: true,
          optionalInstantPowerDown: false,
          cards: approvedCards,
        },
      }
    );
    return claimed > 0;
  }

  // The drive half: start the clock for the last player owing, or the turn when nobody is.
  static async driveAfterSubmitAsync(gameId: string) {
    for (let attempt = 0; attempt < DRIVE_CLAIM_TRIES; attempt++) {
      // Read as late as possible: both writes below are claims, and the `step` this read
      // carries is what they are conditional on. Two submits for the same straggler — the
      // client's timer-0 playCards and the server's own auto-submit — both see the same
      // count, but only one of them wins the claim and drives the turn.
      // The id is a player's `gameId` or a game just read, but a retry reads it again after
      // a lost claim, and by then everyone can have left it.
      const game = await Games.findOneAsync(gameId);
      // Past PROGRAM the turn has its driver: a `timer: -1` claim here would take the game
      // from it, and the phase machine's PLAY case would then deal in the middle of a turn.
      if (!game || game.gamePhase !== GameState.PHASE.PROGRAM) return;
      // A lost claim that left the clock stopped was another submit's drive, which has the
      // turn. One that left a clock on the game was armed by a submit that still counted
      // this player as owing, and nobody drives that turn unless this call does.
      if (attempt > 0 && game.timer === -1) return;
      if ((await startTimerIfLastOwingAsync(game)) > 0) return;
      if (await game.advanceAsync({ $set: { timer: -1, timerStartedAt: null } })) {
        return await GameState.nextGamePhaseAsync(gameId);
      }
    }
  }

  static getOptionTitle(name: string) {
    return name
      .replace(/_/g, ' ')
      .replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase());
  }

  // Whether the catalogue still has a card of this name. Player and deck documents outlive
  // it: a name dropped from `_option_cards` stays in the rows of every game already in
  // flight, and the card panel, the discard and the draw all read those names back.
  // `hasOwn`, not `in`: the catalogue is a plain object, so `in` would answer for
  // `toString` too.
  static isOptionCard(name: string) {
    return Object.hasOwn(this._option_cards, name);
  }

  static getOptionDesc(name: string) {
    const description = this._option_cards[name];
    // Every caller passes a name that came off a hand or a deck, so an unknown one is a
    // bug rather than a miss to hand back. `isOptionCard` is the question to ask first.
    if (description === undefined) throw new Error(`Unknown option card: ${name}`);
    return description;
  }

  // The size of the deck a game with this many players deals from. Stored on the game at
  // start, because a player leaving a started game must not change which deck the ids
  // already in play belong to.
  static deckSizeFor(playerCnt: number) {
    return total(playerCnt <= 8 ? this._8_deck : this._12_deck);
  }

  // `undefined` for a card id at or past the end of the deck — the loop falls off its end.
  // Card ids come out of the same deck this walks, so no caller reaches that.
  static cardType(cardId: number, deckSize: number): CardType | undefined {
    // The EMPTY/COVERED/DAMAGE/RANDOM sentinels are negative, so the first band would
    // otherwise claim them as u-turns. A caller maps them before asking for a type.
    if (cardId < 0) {
      throw new Error(`Not a deck card: ${cardId}`);
    }
    const deck = deckSize > total(this._8_deck) ? this._12_deck : this._8_deck;
    let cnt = 0;
    for (let index = 0; index < deck.length; index++) {
      const cardTypeCnt = deck[index];
      cnt += cardTypeCnt;
      if (cardId < cnt) {
        return this._cardTypes[index];
      }
    }
  }

  static priority(index: number) {
    return (index + 1) * 10;
  }
}
