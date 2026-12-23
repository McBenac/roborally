// The card panel on the board page: the phase label and the programming timer, the
// player's hand and registers, their own status row (an onlooker's box to ask for a seat
// instead), and one row per other player, where the owner has an X to remove that player.
// Replaces the `cards` template. `CardPanel` rather than `Cards` because that is the
// collection this file reads — the clash `chat` → `ChatPanel` solved at step 5.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { Mongo } from 'meteor/mongo';
import { useFind, useTracker } from 'meteor/react-meteor-data';
import { BoardBox } from '../../../both/board_box.ts';
import { CardLogic } from '../../../both/cardlogic.ts';
import { RESPAWN_SECONDS, clockSeconds } from '../../../both/clock.ts';
import { GameLogic } from '../../../both/gamelogic.ts';
import { GameState } from '../../../both/gamestate.ts';
import {
  deselectAllCards,
  deselectCard,
  playCards,
  selectCard,
  togglePowerDown,
} from '../../../both/methods/cards.ts';
import { Cards } from '../../../collections/cards.ts';
import { Games } from '../../../collections/games.ts';
import type { Game } from '../../../collections/games.ts';
import { Players } from '../../../collections/players.ts';
import type { Player, PlayerDoc } from '../../../collections/players.ts';
import { addUIData } from '../../lib/cardUI.ts';
import { dismissPrompt, dismissState } from '../../lib/dismiss.ts';
import {
  countdownState,
  pillUrgent,
  respawnCountdownState,
  respawnPillUrgent,
} from '../../lib/countdown.ts';
import type { Countdown } from '../../lib/countdown.ts';
import { firstEmptySlot, nextEmptySlot } from '../../lib/slots.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { dismissAsync } from '../game/DismissButton.tsx';
import { Power } from '../icons/Power.tsx';
import { Panel } from '../layout/Panel.tsx';
import { Card } from './Card.tsx';
import type { UICard } from './Card.tsx';
import { JoinPanel } from './JoinPanel.tsx';
import { OptionCards, PlayerHeader, PlayerStatus } from './PlayerStatus.tsx';

// The label may not wrap, so the font is sized from the button row's own width
// (`@container` on it) and capped at the 14px it reads at when there is room. 5.8cqi is
// what the widest pair fits in: the power button's verb and symbol plus "Play cards"
// measures 17.1em of text, icon and em-based padding.
const BTN =
  'inline-flex h-10 max-md:h-11 items-center justify-center gap-[0.45em] rounded-control px-[0.9em] text-[length:min(0.875rem,5.8cqi)] font-semibold whitespace-nowrap no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
// Sized in `em` so the symbol shrinks with the verb beside it.
const BTN_ICON = 'size-[1.15em] shrink-0';
// Each variant carries the whole of its own cursor and colour, so no two utilities for
// one property ever sit on the element together (the stylesheet, not the class
// attribute, would decide between them).
const PRIMARY =
  'cursor-pointer bg-brand text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)] hover:text-white';
// No `aria-disabled:` variant: the browser journey asserts `not.toHaveClass(/disabled/)`
// against the whole class attribute, so the word may appear only as the marker itself.
const PRIMARY_OFF = 'disabled cursor-not-allowed bg-brand text-white opacity-45';
const DANGER =
  'cursor-pointer border-0 bg-danger text-white hover:bg-[color-mix(in_srgb,var(--color-danger)_88%,white)]';
const WARNING =
  'cursor-pointer border-0 bg-warning text-white hover:bg-[color-mix(in_srgb,var(--color-warning)_88%,white)]';
const GHOST =
  'cursor-pointer border border-white/22 bg-transparent text-white hover:border-white/40 hover:bg-raised';
const TIMER_PILL =
  'inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full px-2.5 font-display text-sm font-bold tabular-nums';
const TIMER_CALM = 'bg-raised text-teal';
const TIMER_URGENT = 'animate-timer-pulse bg-heart text-white';
const TIMER_ON_DARK_RED = 'bg-heart text-white';
// The heart red is the bright red panel's own red, so the pill there takes the dark red.
const TIMER_URGENT_ON_RED = 'animate-timer-pulse bg-countdown text-white';
// Outlined and muted, so it reads as a fact about the game, not a live reading like the pill.
const ROUNDS_TAG =
  'inline-flex h-[22px] shrink-0 items-center rounded-full border border-line px-2.5 text-xs font-semibold whitespace-nowrap text-muted';
const GRID = 'grid grid-cols-[repeat(5,minmax(0,var(--card)))] justify-center gap-1.5';

/** The heading. The template's `gameState` helper, switch for switch. */
function phaseLabel(game: Game, player: Player | undefined, userId: string | null) {
  switch (game.gamePhase) {
    case GameState.PHASE.IDLE:
    case GameState.PHASE.DEAL:
      return 'Dealing cards';
    case GameState.PHASE.ENDED:
      return 'Game over';
    case GameState.PHASE.PROGRAM:
      if (!player) return 'Players thinking';
      if (player.lives <= 0) return 'No archives';
      if (player.isPoweredDown()) return 'Powered down';
      return 'Program cards';
    case GameState.PHASE.PLAY:
      switch (game.playPhase) {
        case GameState.PLAY_PHASE.IDLE:
        case GameState.PLAY_PHASE.REVEAL_CARDS:
          return 'Revealing cards';
        case GameState.PLAY_PHASE.MOVE_BOTS:
          return 'Move bots';
        case GameState.PLAY_PHASE.MOVE_BOARD:
          // Not the template's "Moving board elements": two lines shook the column every register.
          return 'Move board';
        case GameState.PLAY_PHASE.LASERS:
          return 'Fire lasers';
        case GameState.PLAY_PHASE.CHECKPOINTS:
          return 'Checkpoints';
        case GameState.PLAY_PHASE.REPAIRS:
          return 'Repairing bots';
      }
      break;
    case GameState.PHASE.RESPAWN:
      switch (game.respawnPhase) {
        case GameState.RESPAWN_PHASE.CHOOSE_POSITION:
          return game.respawnUserId === userId ? 'Choose POS' : 'Bots reentering';
        case GameState.RESPAWN_PHASE.CHOOSE_DIRECTION:
          return game.respawnUserId === userId ? 'Choose DIR' : 'Bots reentering';
      }
      break;
  }
  console.log(game.gamePhase, game.playPhase, game.respawnPhase);
  return 'Problem?';
}

/**
 * Seconds left on the programming timer at `now`, 0 when it is not running. Clamped at
 * the top as well: `now` is a state value that only advances while the timer runs, so
 * the first render after the server starts it can read a clock from before the start.
 * Outside PROGRAM there is no clock, whatever `timer` says: a game that ended mid-round
 * before the end cleared it still carries `timer: 1`.
 */
function secondsLeft(game: Game, now: number) {
  if (game.gamePhase !== GameState.PHASE.PROGRAM) return 0;
  if (game.timer !== 1 || !game.timerStartedAt) return 0;
  const elapsed = (now - new Date(game.timerStartedAt).getTime()) / 1000;
  const length = clockSeconds(game);
  return Math.min(length, Math.max(0, length - Math.floor(elapsed)));
}

/**
 * Seconds left on the clock of the robot that is reentering, 0 when none runs. The clock
 * is one for the square and the direction, so it shows through the moment between the two,
 * when no options are on the table. Clamped at the top like `secondsLeft`.
 */
function respawnSecondsLeft(game: Game, now: number) {
  if (game.gamePhase !== GameState.PHASE.RESPAWN || !game.respawnClockAt) return 0;
  const elapsed = (now - new Date(game.respawnClockAt).getTime()) / 1000;
  return Math.min(RESPAWN_SECONDS, Math.max(0, RESPAWN_SECONDS - Math.floor(elapsed)));
}

function timerPillClass(countdown: Countdown, urgent: boolean) {
  if (countdown === 'urgent') return TIMER_URGENT_ON_RED;
  if (urgent) return TIMER_URGENT;
  return countdown === 'running' ? TIMER_ON_DARK_RED : TIMER_CALM;
}

// The power symbol stands in for the words "power down", which leaves the button a verb
// wide. The full wording is what `aria-label` carries, and the visible verb is a substring
// of it, so the accessible name still contains the visible label.
function powerButton(powerState: number): [verb: string, label: string, variant: string] {
  switch (powerState) {
    case GameLogic.DOWN:
      return ['Withdraw', 'Withdraw power down', DANGER];
    case GameLogic.OFF:
      return ['Cancel', 'Cancel power down', WARNING];
    default:
      return ['Announce', 'Announce power down', GHOST];
  }
}

export interface CardPanelProps {
  // The seats and the join requests have arrived. Until then a seated player has no row
  // yet either, and must not be offered a seat.
  seatsLoaded?: boolean;
  // What scrolls under the other robots: the chat.
  children?: ReactNode;
}

export function CardPanel({ seatsLoaded = true, children }: CardPanelProps) {
  const gameId = useRouteParam('_id');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  // Unfiltered by game on purpose, as the helper this replaces was: the `players`
  // publication sends one game's seats, so the local collection is that game's.
  const player = useTracker(() => (userId ? Players.findOne({ userId }) : undefined), [userId]);
  const others =
    useFind<Player>(() => {
      if (!gameId) return null;
      // `$ne` against an id that may be null: PlayerDoc types `userId` as a string, so the
      // selector type has no way to say "everyone but nobody" for a logged-out reader.
      const selector = { gameId, userId: { $ne: userId } } as unknown as Mongo.Selector<PlayerDoc>;
      return Players.find(selector);
    }, [gameId, userId]) ?? [];
  // The `cards` publication sends the reader's own document for this game, so this is
  // their hand. Filtered by game anyway: a stale document from a previous game would
  // otherwise render as this one's hand.
  const cardDoc = useTracker(() => (gameId ? Cards.findOne({ gameId }) : undefined), [gameId]);
  const playerCnt = useTracker(() => (gameId ? Players.find({ gameId }).count() : 0), [gameId]);
  // Whether a removal ends the game, as the server counts it.
  const living = useTracker(
    () => (gameId ? Players.find({ gameId, lives: { $gt: 0 } }).count() : 0),
    [gameId]
  );
  // The game carries the deck it started with; the live count is only the fallback for a
  // game that started before that field existed.
  const deckSize = game?.deckSize ?? CardLogic.deckSizeFor(playerCnt);
  const boardName = game?.boardName;
  const checkpointCnt = useMemo(
    () =>
      boardName === undefined ? 0 : BoardBox.getBoardOrPlaceholder(boardName).checkpoints.length,
    [boardName]
  );

  // The register slot the next hand click fills; null until the player picks one, so
  // the first empty slot decides. The template kept it in a module-level ReactiveDict.
  const [pickedSlot, setPickedSlot] = useState<number | null>(null);
  // The clock both countdowns are computed from, advanced once a second while one runs.
  const [now, setNow] = useState(0);
  // The auto-submit latch. The effect below runs on every render while the server holds
  // `timer` at 0, and each extra playCards would queue behind the first — whose result
  // only arrives after the whole turn has played out — and execute against the NEXT
  // turn's program phase. Not state: nothing renders differently for it.
  const autoSubmitted = useRef(false);

  const timerRunning = game?.timer === 1 && game.gamePhase === GameState.PHASE.PROGRAM;
  const respawnClockRunning =
    game?.gamePhase === GameState.PHASE.RESPAWN && game.respawnClockAt != null;
  const ticking = timerRunning || respawnClockRunning;
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setNow(Date.now());
    // The first reading straight away — deferred a task, not taken synchronously in the
    // effect — so a page opened mid-countdown does not show 30 for its first second.
    const first = setTimeout(tick, 0);
    const handle = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(handle);
    };
  }, [ticking]);

  const isNonPlayer = !player || player.lives <= 0;
  const submitted = player?.submitted ?? false;
  useEffect(() => {
    if (!game) return;
    // `playCards` refuses a submit outside PROGRAM, and an ended game can still carry the 0.
    if (game.timer !== 0 || game.gamePhase !== GameState.PHASE.PROGRAM) {
      autoSubmitted.current = false;
      return;
    }
    // The submitted check also keeps every other player's client, which sees the same
    // `timer: 0`, from calling in at all.
    if (isNonPlayer || submitted || autoSubmitted.current) return;
    autoSubmitted.current = true;
    submitCards(game, () => setPickedSlot(0));
  }, [game, isNonPlayer, submitted]);

  if (!game) return children;

  const programTimeLeft = secondsLeft(game, now);
  const clock = {
    timed: game.timedRounds,
    roundSeconds: game.roundSeconds,
    running: timerRunning,
    owing: !isNonPlayer && !submitted,
    timeLeft: programTimeLeft,
  };
  // The other clock, on the robot that is reentering. Everybody seated sees it count; only
  // the player who has to choose sees red. The server answers at the end, not this panel.
  const respawning = game.gamePhase === GameState.PHASE.RESPAWN;
  const respawnClock = {
    choosing: respawnClockRunning && userId !== null && game.respawnUserId === userId,
    timeLeft: respawnSecondsLeft(game, now),
  };
  // The two never run together: each is 0 outside its own phase.
  const timeLeft = respawning ? respawnClock.timeLeft : programTimeLeft;
  // Read by tailwind.css's `.panel:has([data-countdown])` rules, which color the panel.
  const countdown = respawning ? respawnCountdownState(respawnClock) : countdownState(clock);
  const timerPill = timerPillClass(
    countdown,
    respawning ? respawnPillUrgent(respawnClock) : pillUrgent(clock)
  );

  const chosen = cardDoc?.chosenCards ?? [];
  const slotIndex = pickedSlot ?? firstEmptySlot(chosen);
  const showCards = game.gamePhase === GameState.PHASE.PROGRAM && !submitted && !isNonPlayer;
  // The hand always shows nine slots; the ones damage took are drawn as lost.
  const hand = [...(cardDoc?.handCards ?? [])];
  while (hand.length < CardLogic._MAX_NUMBER_OF_CARDS) hand.push(CardLogic.DAMAGE);
  const chosenIds = new Set(chosen.filter((id) => id !== CardLogic.EMPTY));

  const onHandClick = (card: UICard) => {
    if (card.chosen) return;
    if (!player || player.submitted) return;
    if (chosen[slotIndex] !== CardLogic.EMPTY) return;

    setPickedSlot(nextEmptySlot(chosen, slotIndex));
    selectCard({ gameId: player.gameId, card: card.cardId, index: slotIndex }).catch((error) =>
      modalAlert(error.reason)
    );
  };

  const onRegisterClick = (card: UICard) => {
    if (card.slot === undefined || !player || player.submitted) return;
    if (chosen[card.slot] === CardLogic.EMPTY) {
      setPickedSlot(card.slot);
      return;
    }
    if (card.locked) return;
    deselectCard({ gameId: player.gameId, index: card.slot }).catch((error) =>
      modalAlert(error.reason)
    );
    setPickedSlot(card.slot);
  };

  const onPowerClick = () => {
    togglePowerDown({ gameId: game._id }).then(
      (powerState) => {
        // Kept from the template. `togglePowerDownAsync` never returns OFF — it only ever
        // toggles ON ↔ DOWN, and OFF → ON — so this branch has never run.
        if (powerState === GameLogic.OFF && player) {
          setPickedSlot(0);
          deselectAllCards({ gameId: player.gameId }).catch((error) => modalAlert(error.reason));
        }
      },
      (error) => modalAlert(error.reason)
    );
  };

  const power = powerButton(player?.powerState ?? GameLogic.ON);
  // A powered-down robot submits nothing — the button confirms it is staying down — so it
  // says so, and it says so the same way every other power button here does: a verb, with
  // the symbol standing in for the words "power down". The moment the player cancels and is
  // dealt a hand this is the ordinary programming button again.
  const stayingDown = player?.isPoweredDown() ?? false;
  const submitVerb = stayingDown ? 'Continue' : 'Play cards';
  const submitLabel = stayingDown ? 'Continue power down' : 'Play cards';
  const canSubmit = player !== undefined && (player.chosenCardsCnt === 5 || player.isPoweredDown());
  const onPlayClick = (event: MouseEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    submitCards(game, () => setPickedSlot(0));
  };

  return (
    <>
      {/* The panel's stylesheet recolors it from `data-countdown`, through `:has()`. */}
      <Panel className="[--card:var(--own-card)]">
        <div data-countdown={countdown}>
          <div className="flex items-center justify-center gap-3">
            <h3 className="mt-0 mb-0 text-lg md:text-base lg:text-lg">
              {phaseLabel(game, player, userId)}
            </h3>
            {!isNonPlayer && timeLeft > 0 && (
              <span
                className={`${TIMER_PILL} ${timerPill}`}
                aria-label={`${timeLeft} seconds left`}
              >
                {timeLeft}
              </span>
            )}
          </div>
          {/* For every reader, spectators included: the lobby that showed the option is gone. */}
          {game.timedRounds && (
            <div className="mt-1 flex justify-center">
              <span className={ROUNDS_TAG}>{game.roundSeconds}s rounds</span>
            </div>
          )}
          <hr className="star-well mt-2 mb-3.5" />
          {player && showCards ? (
            // `player-robot`, `hand` and `playing` are contract: the browser journey programs
            // its five cards through them.
            <div className="player-robot">
              {/* No hand and no registers while the robot is still down: the server deals
              nothing until the player cancels, so the choice is made blind. */}
              {!player.isPoweredDown() && (
                <>
                  <h4 className="sr-only">Your hand</h4>
                  <div className={`hand ${GRID}`}>
                    {addUIData(hand, true, false, false, deckSize, chosenIds).map((card, index) => (
                      // Keyed by card, so the deal replaces the placeholder nodes rather than
                      // cross-fading each one into a card through the stylesheet's transition.
                      <Card
                        key={card.class ? card.cardId : `lost-${index}`}
                        card={card}
                        // A slot lost to damage has no card and, as in the template, no handler.
                        onClick={card.class ? () => onHandClick(card) : undefined}
                      />
                    ))}
                  </div>
                </>
              )}
              <div className="mt-2">
                <PlayerHeader
                  player={player}
                  own
                  checkpointCnt={checkpointCnt}
                  gameShape={game.robotShape}
                />
              </div>
              {player.isPoweredDown() ? (
                <div className="mt-2">
                  <p className="mb-0 text-base">Your robot is powered down</p>
                  <p className="mb-0 text-xs text-muted">
                    Click Cancel to power up and take a hand. Click Continue to stay powered down
                    for this turn.
                  </p>
                </div>
              ) : (
                <>
                  <h4 className="sr-only">Registers</h4>
                  <div className={`playing mt-1.5 ${GRID}`}>
                    {addUIData(chosen, false, player.lockedCnt(), true, deckSize).map((card) => (
                      // Keyed by slot and content, as the template's per-item nodes were: a slot
                      // that fills or empties is a new node, not a transition between two looks.
                      <Card
                        key={`${card.slot}-${card.cardId}`}
                        card={card}
                        selected={card.slot === slotIndex}
                        timeLeft={programTimeLeft}
                        onClick={() => onRegisterClick(card)}
                      />
                    ))}
                  </div>
                </>
              )}
              <OptionCards optionCards={player.optionCards} />
              <div className="play-buttons @container mt-2.5 flex justify-center gap-3">
                <button
                  type="button"
                  className={`${BTN} ${power[2]}`}
                  aria-label={power[1]}
                  onClick={onPowerClick}
                >
                  {power[0]}
                  <Power className={BTN_ICON} />
                </button>
                {/* `a.playBtn` and its `disabled` class are contract: the browser journey waits
                for the class to go and then clicks the anchor. */}
                <a
                  href="#"
                  className={`${BTN} ${canSubmit ? PRIMARY : PRIMARY_OFF} playBtn`}
                  aria-disabled={!canSubmit}
                  aria-label={submitLabel}
                  onClick={onPlayClick}
                >
                  {submitVerb}
                  {stayingDown && <Power className={BTN_ICON} />}
                </a>
              </div>
            </div>
          ) : player ? (
            <div className="player-robot">
              <PlayerStatus
                player={player}
                game={game}
                own
                checkpointCnt={checkpointCnt}
                deckSize={deckSize}
              />
            </div>
          ) : (
            // A reader with no seat: where their own row would be, the box to ask for one, or nothing.
            seatsLoaded && <JoinPanel game={game} userId={userId} />
          )}
        </div>
      </Panel>
      <div className="right-scroll">
        {others.length > 0 && (
          <Panel className="[--card:var(--robot-card)] flex flex-col gap-2">
            {others.map((other) => {
              const dismiss = dismissState({
                owner: userId !== null && game.userId === userId,
                own: false,
                lives: other.lives,
                started: game.started,
                ended: game.gamePhase === GameState.PHASE.ENDED,
                programming: game.gamePhase === GameState.PHASE.PROGRAM,
              });
              return (
                // `relative` holds the owner's X in the box's corner.
                <div
                  key={other._id}
                  className="other-robot relative rounded-control bg-raised px-2.5 pt-2 pb-2.5"
                >
                  <PlayerStatus
                    player={other}
                    game={game}
                    own={false}
                    checkpointCnt={checkpointCnt}
                    deckSize={deckSize}
                    onDismiss={
                      dismiss === 'hidden'
                        ? undefined
                        : (name) =>
                            dismissAsync(
                              game._id,
                              other.userId,
                              dismissPrompt(name, game.started, living)
                            )
                    }
                    dismissOff={dismiss === 'off'}
                  />
                </div>
              );
            })}
          </Panel>
        )}
        {children}
      </div>
    </>
  );
}

// The round number lets the server reject this call if it arrives after the turn it was
// meant for (queued duplicate, or a Meteor retry after a reconnect).
function submitCards(game: Game, done: () => void) {
  playCards({ gameId: game._id, programRound: game.programRound }).then(done, (error) => {
    done();
    modalAlert(error.reason);
  });
}
