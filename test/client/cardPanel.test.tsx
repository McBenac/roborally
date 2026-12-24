// @vitest-environment jsdom
// The card panel: the phase heading and timer, the hand and registers, the auto-submit
// latch, and the rows for the other players. modalDialogs is mocked so the handlers' own
// decisions are what gets asserted. The inert `useTracker` stub reads the collections
// once per render, so a test that changes a document re-renders the panel itself.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { CardPanel } from '../../client/views/cards/CardPanel.tsx';
import { modalAlert, modalConfirm } from '../../client/helper/modalDialogs.ts';
import { CardLogic } from '../../both/cardlogic.ts';
import { RESPAWN_SECONDS } from '../../both/clock.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Cards } from '../../collections/cards.ts';
import { Games } from '../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { insertCards, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { renderAt, resetRouter, setRoute } from '../helpers/router.tsx';

const E = CardLogic.EMPTY;
const TURN_RIGHT = 6;
const STEP_FORWARD = 48;
const FULL_HAND = [0, 6, 7, 24, 25, 42, 48, 49, 66];

type Overrides = Record<string, unknown>;

/** A live game with the caller seated in it, routed the way FlowRouter would have it. */
async function seat({
  game: gameOverrides = {},
  player: playerOverrides = {},
  cards = {},
}: { game?: Overrides; player?: Overrides; cards?: Overrides } = {}) {
  await loginAs('me');
  // The fixtures read the document straight back, so there is always one.
  const game = (await insertGame(gameOverrides))!;
  const player = (await insertPlayer(game._id, {
    userId: 'me',
    name: 'me',
    robotId: '0',
    ...playerOverrides,
  }))!;
  await insertCards(player._id, game._id, { userId: 'me', handCards: FULL_HAND, ...cards });
  setRoute(`/board/${game._id}`);
  return { game, player };
}

const heading = () => screen.getByRole('heading', { level: 3 });
const hand = () => document.querySelectorAll('.hand .gamecard');
const registers = () => document.querySelectorAll('.playing .gamecard');
const selectedSlot = () => [...registers()].findIndex((el) => el.classList.contains('selected'));
const playButton = () => screen.getByRole('link', { name: 'Play cards' });
// The same button while the robot is powered down: it confirms the robot stays down
// rather than playing anything, so it is worded and labelled for that.
const stayDownButton = () => screen.getByRole('link', { name: 'Continue power down' });
const powerButton = () => screen.getByRole('button', { name: /power down/i });
const timerPill = () => screen.queryByLabelText(/seconds left/);
const countdownState = () => document.querySelector('.panel')!.firstElementChild;

beforeEach(() => {
  resetFakeCollections();
  resetRouter();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('the heading', () => {
  it('renders nothing when the route points at no game', async () => {
    await loginAs('me');

    const { container } = renderAt(<CardPanel />);

    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    [GameState.PHASE.IDLE, 'Dealing cards'],
    [GameState.PHASE.DEAL, 'Dealing cards'],
    [GameState.PHASE.ENDED, 'Game over'],
  ])('labels the %s phase "%s"', async (gamePhase, label) => {
    await seat({ game: { gamePhase } });

    renderAt(<CardPanel />);

    expect(heading()).toHaveTextContent(label);
  });

  it.each([
    [GameState.PLAY_PHASE.IDLE, 'Revealing cards'],
    [GameState.PLAY_PHASE.REVEAL_CARDS, 'Revealing cards'],
    [GameState.PLAY_PHASE.MOVE_BOTS, 'Move bots'],
    [GameState.PLAY_PHASE.MOVE_BOARD, 'Move board'],
    [GameState.PLAY_PHASE.LASERS, 'Fire lasers'],
    [GameState.PLAY_PHASE.CHECKPOINTS, 'Checkpoints'],
    [GameState.PLAY_PHASE.REPAIRS, 'Repairing bots'],
  ])('labels play phase %s "%s"', async (playPhase, label) => {
    await seat({ game: { gamePhase: GameState.PHASE.PLAY, playPhase } });

    renderAt(<CardPanel />);

    expect(heading()).toHaveTextContent(label);
  });

  it('falls through to "Problem?" for a play phase with no label', async () => {
    // LASER_OPTIONS is in the PLAY_PHASE enum but missing from the switch.
    await seat({
      game: { gamePhase: GameState.PHASE.PLAY, playPhase: GameState.PLAY_PHASE.LASER_OPTIONS },
    });

    renderAt(<CardPanel />);

    expect(heading()).toHaveTextContent('Problem?');
  });

  describe('during programming', () => {
    it('tells a live player to program cards', async () => {
      await seat();

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('Program cards');
    });

    it('says "No archives" once the player is out of lives', async () => {
      await seat({ player: { lives: 0 } });

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('No archives');
    });

    it('says "Powered down" for a powered-down player', async () => {
      await seat({ player: { powerState: GameLogic.OFF, optionalInstantPowerDown: false } });

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('Powered down');
    });

    // Still "Powered down" while the player may opt back in: the robot is down until
    // Cancel is pressed, and there are no cards to pick until then.
    it('says "Powered down" for a player who may still opt back in', async () => {
      await seat({ player: { powerState: GameLogic.OFF, optionalInstantPowerDown: true } });

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('Powered down');
    });

    it('says "Players thinking" to a spectator', async () => {
      const game = (await insertGame())!;
      await loginAs('watcher');
      setRoute(`/board/${game._id}`);

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('Players thinking');
    });
  });

  describe('during respawn', () => {
    it.each([
      [GameState.RESPAWN_PHASE.CHOOSE_POSITION, 'Choose POS'],
      [GameState.RESPAWN_PHASE.CHOOSE_DIRECTION, 'Choose DIR'],
    ])('prompts the respawning player: %s', async (respawnPhase, label) => {
      await seat({
        game: { gamePhase: GameState.PHASE.RESPAWN, respawnPhase, respawnUserId: 'me' },
      });

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent(label);
    });

    it('tells everyone else to wait', async () => {
      await seat({
        game: {
          gamePhase: GameState.PHASE.RESPAWN,
          respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION,
          respawnUserId: 'someone-else',
        },
      });

      renderAt(<CardPanel />);

      expect(heading()).toHaveTextContent('Bots reentering');
    });
  });
});

describe('the hand and the registers', () => {
  it('shows the hand to a live, unsubmitted player during programming', async () => {
    await seat();

    renderAt(<CardPanel />);

    expect(screen.getByText('Your hand')).toBeInTheDocument();
    expect(screen.getByText('Registers')).toBeInTheDocument();
    expect(hand()).toHaveLength(9);
    expect(document.querySelectorAll('.hand .gamecard.available')).toHaveLength(9);
    expect(registers()).toHaveLength(5);
    expect(screen.getByText('Your robot')).toBeInTheDocument();
  });

  // The header between the hand and the registers reads the shape as the status row does.
  it.each([
    ['the game sets one', { robotShape: 'dart' }, '/robots/dart/robot_0.svg'],
    ['the game sets none', {}, '/robots/drop/robot_0.svg'],
  ])("draws the caller's robot in its shape when %s", async (_label, gameOverrides, src) => {
    await seat({ game: gameOverrides });
    await Meteor.users.updateAsync('me', { $set: { 'profile.robotShape': 'drop' } });

    renderAt(<CardPanel />);

    expect(document.querySelector('.player-robot img[src*="robot_"]')).toHaveAttribute('src', src);
  });

  it.each([
    ['the player already submitted', { submitted: true }],
    ['the player has no lives left', { lives: 0 }],
  ])('shows the status row instead of the hand when %s', async (_label, playerOverrides) => {
    await seat({ player: playerOverrides });

    renderAt(<CardPanel />);

    expect(document.querySelector('.hand')).not.toBeInTheDocument();
    expect(document.querySelector('.player-robot')).toBeInTheDocument();
  });

  it('shows the status row outside the programming phase', async () => {
    await seat({
      game: { gamePhase: GameState.PHASE.PLAY },
      player: { cards: [TURN_RIGHT, CardLogic.COVERED, E, E, E] },
    });

    renderAt(<CardPanel />);

    expect(document.querySelector('.hand')).not.toBeInTheDocument();
    // The browser journey counts these to see a register resolve.
    expect(document.querySelectorAll('.player-robot .smallhand .gamecard.played')).toHaveLength(1);
  });

  it('pads the hand out to nine cards with slots lost to damage', async () => {
    await seat({ cards: { handCards: [TURN_RIGHT, STEP_FORWARD] } });

    renderAt(<CardPanel />);

    const cards = hand();
    expect(cards).toHaveLength(9);
    expect(cards[0]).toHaveClass('turn-right', 'available');
    expect([...cards].slice(2).every((el) => el.classList.contains('damage'))).toBe(true);
  });

  // The publication only ever sends this game's document, but the read is filtered on the
  // game anyway: an older game's emptied hand, inserted first so an unfiltered findOne
  // would pick it up, must not render as nine lost slots.
  it("reads this game's card document, not a stale one from another game", async () => {
    const older = (await insertGame())!;
    await insertCards('older-seat', older._id, { userId: 'me', handCards: [] });
    await seat();

    renderAt(<CardPanel />);

    const cards = hand();
    expect(cards).toHaveLength(9);
    expect([...cards].every((el) => el.classList.contains('available'))).toBe(true);
    expect(document.querySelector('.hand .damage')).toBeNull();
  });

  it('greys out a hand card already sitting in the register', async () => {
    await seat({
      cards: { handCards: [TURN_RIGHT, STEP_FORWARD], chosenCards: [STEP_FORWARD, E, E, E, E] },
    });

    renderAt(<CardPanel />);

    expect(hand()[0]).not.toHaveClass('chosen');
    expect(hand()[1]).toHaveClass('chosen');
    expect(registers()[0]).toHaveClass('step-forward', 'played');
  });

  it('renders the register with the locked tail and the cursor on the first empty slot', async () => {
    // lockedCnt() = max(0, 5 + damage - 9); damage 5 locks the last slot.
    await seat({
      player: { damage: 5 },
      cards: { chosenCards: [TURN_RIGHT, E, E, E, STEP_FORWARD] },
    });

    renderAt(<CardPanel />);

    expect(registers()[0]).toHaveClass('turn-right');
    expect(registers()[4]).toHaveClass('locked');
    expect(selectedSlot()).toBe(1);
  });

  // The stay-down choice has to be made blind, so neither the hand nor the registers are
  // on screen: the server deals nothing until the player cancels the power down.
  it('replaces the hand and the registers with a notice while the robot is powered down', async () => {
    await seat({ player: { powerState: GameLogic.OFF } });

    renderAt(<CardPanel />);

    expect(registers()).toHaveLength(0);
    expect(hand()).toHaveLength(0);
    expect(screen.getByText('Your robot is powered down')).toBeInTheDocument();
  });

  it('shows the option cards the player holds', async () => {
    await seat({ player: { optionCards: { extra_memory: true } } });

    renderAt(<CardPanel />);

    expect(screen.getByText('Option cards')).toBeInTheDocument();
    expect(screen.getByText(CardLogic.getOptionTitle('extra_memory'))).toHaveAttribute(
      'title',
      CardLogic.getOptionDesc('extra_memory')
    );
  });
});

const BACKGROUNDS = ['bg-transparent', 'bg-danger', 'bg-warning'];

describe('the buttons', () => {
  it.each([
    // Announced reads as danger, cancelled as a warning; only the idle button is a ghost.
    [GameLogic.ON, 'Announce', 'Announce power down', 'bg-transparent'],
    [GameLogic.DOWN, 'Withdraw', 'Withdraw power down', 'bg-danger'],
    [GameLogic.OFF, 'Cancel', 'Cancel power down', 'bg-warning'],
  ])('labels power state %s "%s"', async (powerState, verb, name, background) => {
    await seat({ player: { powerState } });

    renderAt(<CardPanel />);

    // The power symbol says "power down", so only the verb is written out — but the
    // accessible name is the whole wording.
    expect(powerButton()).toHaveTextContent(verb);
    expect(powerButton().querySelector('[data-icon="power"]')).toBeVisible();
    expect(powerButton()).toHaveAccessibleName(name);
    expect(powerButton().className).toContain(background);
    for (const other of BACKGROUNDS.filter((name) => name !== background)) {
      expect(powerButton().className).not.toContain(other);
    }
  });

  it('enables submit only once all five registers are filled', async () => {
    await seat({ player: { chosenCardsCnt: 4 } });
    const { unmount } = renderAt(<CardPanel />);
    expect(playButton()).toHaveClass('disabled');
    expect(playButton()).toHaveAttribute('aria-disabled', 'true');
    unmount();

    resetFakeCollections();
    await seat({ player: { chosenCardsCnt: 5 } });
    renderAt(<CardPanel />);
    expect(playButton()).not.toHaveClass('disabled');
    expect(playButton()).toHaveAttribute('aria-disabled', 'false');
  });

  it('enables submit for a powered-down player with an empty register', async () => {
    await seat({ player: { chosenCardsCnt: 0, powerState: GameLogic.OFF } });

    renderAt(<CardPanel />);

    expect(stayDownButton()).not.toHaveClass('disabled');
  });

  // Nothing is played while the robot is down, so neither button says so: Cancel wakes it
  // up, Continue leaves it down for the turn. Both read as a verb plus the power symbol,
  // the same shape as Announce and Withdraw.
  it('words both buttons for the stay-down choice, symbols and all', async () => {
    await seat({ player: { powerState: GameLogic.OFF } });

    renderAt(<CardPanel />);

    const stay = stayDownButton();
    expect(stay).toHaveTextContent('Continue');
    expect(stay.querySelector('[data-icon="power"]')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Play cards' })).not.toBeInTheDocument();

    const cancel = powerButton();
    expect(cancel).toHaveTextContent('Cancel');
    expect(cancel.querySelector('[data-icon="power"]')).toBeInTheDocument();
    // Cancel is named first because Cancel is the button on the left.
    expect(
      screen.getByText(/Click Cancel to power up and take a hand\. Click Continue to stay/)
    ).toBeInTheDocument();
  });

  // Cancelling the power down deals a hand, and with it the ordinary programming wording.
  it('goes back to the normal programming wording once the robot is powered up', async () => {
    await seat({ player: { powerState: GameLogic.ON } });

    renderAt(<CardPanel />);

    expect(playButton()).toHaveTextContent('Play cards');
    expect(playButton().querySelector('[data-icon="power"]')).not.toBeInTheDocument();
    expect(powerButton()).toHaveTextContent('Announce');
  });

  it('submits the program, tagged with the current programming round', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await seat({ game: { programRound: 3 }, player: { chosenCardsCnt: 5 } });

    renderAt(<CardPanel />);
    fireEvent.click(playButton());

    expect(call).toHaveBeenCalledWith('playCards', { gameId: game._id, programRound: 3 });
  });

  it('does nothing when the disabled submit is clicked', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ player: { chosenCardsCnt: 4 } });

    renderAt(<CardPanel />);
    fireEvent.click(playButton());

    expect(call).not.toHaveBeenCalled();
  });

  it('reports a refused submit', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({
      reason: 'Not all program slots are filled.',
    });
    await seat({ player: { chosenCardsCnt: 5 } });

    renderAt(<CardPanel />);
    fireEvent.click(playButton());

    await vi.waitFor(() =>
      expect(modalAlert).toHaveBeenCalledWith('Not all program slots are filled.')
    );
  });

  it('toggles the power down', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(GameLogic.DOWN);
    const { game } = await seat();

    renderAt(<CardPanel />);
    fireEvent.click(powerButton());

    expect(call).toHaveBeenCalledWith('togglePowerDown', { gameId: game._id });
  });
});

describe('the lives and damage readout', () => {
  it('renders three hearts, filled up to the life count', async () => {
    await seat({ player: { lives: 2, damage: 4 } });

    renderAt(<CardPanel />);

    expect(screen.getByRole('img', { name: '2 of 3 lives' })).toBeInTheDocument();
    expect(document.querySelectorAll('[data-icon="heart"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-icon="heart-outline"]')).toHaveLength(1);
    expect(screen.getByText('40% damaged')).toBeInTheDocument();
  });
});

describe('the countdown', () => {
  const startedAgo = (seconds: number) => ({
    timer: 1,
    timerStartedAt: new Date(Date.now() - seconds * 1000),
  });

  beforeEach(() => vi.useFakeTimers());

  // The first reading is deferred a task, so the clock is a tick behind at mount.
  const firstTick = () => act(() => vi.advanceTimersByTime(0));

  it('counts down in the pill and in the cursor slot, and colours the panel', async () => {
    await seat({ game: startedAgo(10) });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent(`${GameLogic.TIMER - 10}`);
    expect(registers()[0]).toHaveTextContent(`${GameLogic.TIMER - 10}`);
    expect(countdownState()).toHaveAttribute('data-countdown', 'running');
    expect(timerPill()).toHaveClass('bg-heart', 'text-white');
    expect(timerPill()).not.toHaveClass('animate-timer-pulse');
  });

  // The owner's length is a timed game's alone; an untimed clock is 30 s whatever is stored.
  it.each([
    [true, 90, 80],
    [false, 90, GameLogic.TIMER - 10],
  ])('counts down from the length of the clock (timed %s, %i s stored)', async (timed, n, left) => {
    await seat({ game: { ...startedAgo(10), timedRounds: timed, roundSeconds: n } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent(`${left}`);
    expect(registers()[0]).toHaveTextContent(`${left}`);
  });

  it('ticks once a second and stops when the panel goes away', async () => {
    await seat({ game: startedAgo(10) });

    const { unmount } = renderAt(<CardPanel />);
    firstTick();
    act(() => vi.advanceTimersByTime(2000));

    expect(timerPill()).toHaveTextContent(`${GameLogic.TIMER - 12}`);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no clock while the timer is not running', async () => {
    await seat({ game: { timer: -1 } });

    renderAt(<CardPanel />);

    expect(vi.getTimerCount()).toBe(0);
    expect(timerPill()).not.toBeInTheDocument();
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('turns urgent in the last five seconds', async () => {
    await seat({ game: startedAgo(27) });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('3');
    expect(timerPill()).toHaveClass('animate-timer-pulse', 'bg-countdown');
    expect(countdownState()).toHaveAttribute('data-countdown', 'urgent');
  });

  it('shows nothing to a player who is out of the game', async () => {
    await seat({ game: startedAgo(10), player: { lives: 0 } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).not.toBeInTheDocument();
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('keeps the pill but drops the panel colour once the player has submitted', async () => {
    await seat({ game: startedAgo(10), player: { submitted: true } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent(`${GameLogic.TIMER - 10}`);
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  // The old pulse, kept for an untimed game: the last 5 s, submitted or not.
  it('still pulses the pill in the last 5 s of an untimed game after the submit', async () => {
    await seat({ game: startedAgo(27), player: { submitted: true } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('3');
    // The panel stays navy, where the heart red shows.
    expect(timerPill()).toHaveClass('animate-timer-pulse', 'bg-heart');
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  // A timed game's clock runs every round, so its red waits: from 10 s left in a 30-second
  // game, from 30 s in a 60- or 90-second one.
  describe('in a timed game', () => {
    const timed = (roundSeconds: number, left: number) => ({
      ...startedAgo(roundSeconds - left),
      timedRounds: true,
      roundSeconds,
    });

    it.each([
      [30, 20, null],
      [30, 11, null],
      [30, 10, 'running'],
      [30, 4, 'urgent'],
      [60, 45, null],
      [60, 20, 'running'],
      [90, 31, null],
      [90, 3, 'urgent'],
    ])(
      'colors a %i-second round with %i s left as %s for a player who owes cards',
      async (roundSeconds, left, expected) => {
        await seat({ game: timed(roundSeconds, left) });

        renderAt(<CardPanel />);
        firstTick();

        expect(timerPill()).toHaveTextContent(`${left}`);
        if (expected) expect(countdownState()).toHaveAttribute('data-countdown', expected);
        else expect(countdownState()).not.toHaveAttribute('data-countdown');
        const fill = { running: 'bg-heart', urgent: 'bg-countdown' }[expected ?? ''];
        expect(timerPill()).toHaveClass(fill ?? 'bg-raised');
        if (expected === 'urgent') expect(timerPill()).toHaveClass('animate-timer-pulse');
        else expect(timerPill()).not.toHaveClass('animate-timer-pulse');
      }
    );

    it.each([
      [30, 8],
      [30, 3],
      [90, 20],
    ])(
      'keeps a %i-second round calm at %i s left for a player who has submitted',
      async (roundSeconds, left) => {
        await seat({ game: timed(roundSeconds, left), player: { submitted: true } });

        renderAt(<CardPanel />);
        firstTick();

        expect(timerPill()).toHaveTextContent(`${left}`);
        expect(timerPill()).not.toHaveClass('animate-timer-pulse');
        expect(timerPill()).toHaveClass('bg-raised');
        expect(countdownState()).not.toHaveAttribute('data-countdown');
      }
    );
  });

  // `timer: 1` from before the end cleared the clock: the game is over, so is the countdown.
  it('shows no pill and no color for an ended game that still carries a running clock', async () => {
    await seat({ game: { ...startedAgo(10), gamePhase: GameState.PHASE.ENDED } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).not.toBeInTheDocument();
    expect(countdownState()).not.toHaveAttribute('data-countdown');
    expect(vi.getTimerCount()).toBe(0);
  });
});

// The clock on a reentering robot's choice, in every game. The server answers when it ends;
// the panel only shows it: a pill for everybody seated, red for the player who must choose.
describe('the respawn countdown', () => {
  const { CHOOSE_POSITION, CHOOSE_DIRECTION } = GameState.RESPAWN_PHASE;
  const choosing = (left: number, respawnUserId = 'me', overrides: Overrides = {}) => ({
    gamePhase: GameState.PHASE.RESPAWN,
    respawnPhase: CHOOSE_POSITION,
    respawnPlayerId: 'p1',
    respawnUserId,
    selectOptions: [{ x: 1, y: 1 }],
    respawnClockAt: new Date(Date.now() - (RESPAWN_SECONDS - left) * 1000),
    ...overrides,
  });

  beforeEach(() => vi.useFakeTimers());

  const firstTick = () => act(() => vi.advanceTimersByTime(0));

  it('counts down calmly for the chooser while more than 5 s are left', async () => {
    await seat({ game: choosing(10) });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('10');
    expect(timerPill()).toHaveClass('bg-raised');
    expect(timerPill()).not.toHaveClass('animate-timer-pulse');
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('turns the chooser’s panel urgent and pulses the pill in the last 5 s', async () => {
    await seat({ game: choosing(4) });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('4');
    expect(timerPill()).toHaveClass('animate-timer-pulse', 'bg-countdown');
    expect(countdownState()).toHaveAttribute('data-countdown', 'urgent');
  });

  it('shows another player the count and no red, even in the last 5 s', async () => {
    await seat({ game: choosing(4, 'someone-else') });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('4');
    expect(timerPill()).toHaveClass('bg-raised');
    expect(timerPill()).not.toHaveClass('animate-timer-pulse');
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('shows a spectator no pill and no red', async () => {
    const game = (await insertGame(choosing(4, 'someone-else')))!;
    await loginAs('watcher');
    setRoute(`/board/${game._id}`);

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).not.toBeInTheDocument();
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('shows a player who is out of the game nothing either', async () => {
    await seat({ game: choosing(4, 'someone-else'), player: { lives: 0 } });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).not.toBeInTheDocument();
  });

  it('ticks once a second and stops when the panel goes away', async () => {
    await seat({ game: choosing(12) });

    const { unmount } = renderAt(<CardPanel />);
    firstTick();
    act(() => vi.advanceTimersByTime(2000));

    expect(timerPill()).toHaveTextContent('10');

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // One clock for the square and the direction: it shows through the moment between the
  // two, when the squares are gone and the directions have not landed.
  it('keeps counting between the square and the direction', async () => {
    await seat({
      game: choosing(4, 'me', { respawnPhase: CHOOSE_DIRECTION, selectOptions: null }),
    });

    renderAt(<CardPanel />);
    firstTick();

    expect(timerPill()).toHaveTextContent('4');
    expect(countdownState()).toHaveAttribute('data-countdown', 'urgent');
  });

  it.each([
    ['no clock on the game', { respawnClockAt: null }],
    ['a game that has left the respawn phase', { gamePhase: GameState.PHASE.PLAY }],
    ['a game that ended mid-choice', { gamePhase: GameState.PHASE.ENDED }],
  ])('shows no pill, no red and runs no ticker with %s', async (_case, overrides) => {
    await seat({ game: choosing(4, 'me', overrides) });

    renderAt(<CardPanel />);

    expect(vi.getTimerCount()).toBe(0);
    expect(timerPill()).not.toBeInTheDocument();
    expect(countdownState()).not.toHaveAttribute('data-countdown');
  });

  it('sends no submit when the respawn clock runs out', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ game: choosing(1) });

    renderAt(<CardPanel />);
    firstTick();
    act(() => vi.advanceTimersByTime(3000));

    expect(timerPill()).not.toBeInTheDocument();
    expect(call).not.toHaveBeenCalled();
  });
});

describe('the timed rounds tag', () => {
  const tag = () => screen.queryByText(/s rounds$/);

  it.each([30, 60, 90])('names the length of a %i-second game', async (roundSeconds) => {
    await seat({ game: { timedRounds: true, roundSeconds } });

    renderAt(<CardPanel />);

    expect(tag()).toHaveTextContent(`${roundSeconds}s rounds`);
    // On its own line under the heading, not in the row with the heading and the pill.
    expect(tag()?.parentElement).not.toContainElement(heading());
  });

  it('is not there in an untimed game', async () => {
    await seat({ game: { timedRounds: false, roundSeconds: 60 } });

    renderAt(<CardPanel />);

    expect(tag()).not.toBeInTheDocument();
  });

  it('shows for a spectator too', async () => {
    const game = (await insertGame({ timedRounds: true, roundSeconds: 60 }))!;
    await loginAs('watcher');
    setRoute(`/board/${game._id}`);

    renderAt(<CardPanel />);

    expect(tag()).toHaveTextContent('60s rounds');
  });
});

describe('the auto-submit', () => {
  it('submits, tagged with the current programming round, when the server timer reaches zero', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await seat({ game: { timer: 0, programRound: 3 } });

    renderAt(<CardPanel />);

    expect(call).toHaveBeenCalledWith('playCards', { gameId: game._id, programRound: 3 });
  });

  // Regression: the Blaze helper re-ran on every reactive invalidation while the timer sat
  // at 0, and every run used to fire another playCards. The duplicates queued behind the
  // first call — which only returns after the whole turn has played out — and then
  // executed against the NEXT turn's program phase, submitting five random cards. A React
  // re-render is the same window, and there are more of them.
  it('submits only once while the timer stays at zero, however often the panel renders', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ game: { timer: 0 } });

    const { rerender } = renderAt(<CardPanel />);
    rerender(<CardPanel />);
    rerender(<CardPanel />);

    expect(call).toHaveBeenCalledTimes(1);
  });

  it('re-arms once the timer leaves zero', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await seat({ game: { timer: 0 } });

    const { rerender } = renderAt(<CardPanel />);
    await Games.updateAsync(game._id, { $set: { timer: -1 } });
    rerender(<CardPanel />);
    await Games.updateAsync(game._id, { $set: { timer: 0 } });
    rerender(<CardPanel />);

    expect(call).toHaveBeenCalledTimes(2);
  });

  it('does not submit for a player who already submitted', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ game: { timer: 0 }, player: { submitted: true } });

    renderAt(<CardPanel />);

    expect(call).not.toHaveBeenCalled();
  });

  it('does not submit for a player who is out of the game', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ game: { timer: 0 }, player: { lives: 0 } });

    renderAt(<CardPanel />);

    expect(call).not.toHaveBeenCalled();
  });

  // `playCards` would refuse it, and the player would see the refusal in a dialog.
  it('does not submit for an ended game that still carries an expired clock', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ game: { timer: 0, gamePhase: GameState.PHASE.ENDED } });

    renderAt(<CardPanel />);

    expect(call).not.toHaveBeenCalled();
  });

  it('does not submit on behalf of a spectator', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = (await insertGame({ timer: 0 }))!;
    await loginAs('watcher');
    setRoute(`/board/${game._id}`);

    renderAt(<CardPanel />);

    expect(call).not.toHaveBeenCalled();
  });
});

describe('the other players', () => {
  it('lists everyone but the caller, in a panel under their own', async () => {
    const { game } = await seat();
    await insertPlayer(game._id, { userId: 'them', name: 'them', robotId: '1' });

    renderAt(<CardPanel />);

    const rows = document.querySelectorAll('.other-robot');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('them');
    expect(document.querySelectorAll('hr.star-well')).toHaveLength(1);
    const [own, robots] = document.querySelectorAll('.panel');
    expect(own).toContainElement(document.querySelector('.player-robot'));
    expect(robots.parentElement).toHaveClass('right-scroll');
    expect(robots).toContainElement(rows[0] as HTMLElement);
  });

  it('draws no panel for the other robots when there are none', async () => {
    await seat();

    renderAt(
      <CardPanel>
        <p>the chat</p>
      </CardPanel>
    );

    expect(document.querySelectorAll('.panel')).toHaveLength(1);
    expect(screen.getByText('the chat').parentElement).toHaveClass('right-scroll');
  });

  it('lists every player for a spectator, who has no row of their own', async () => {
    const game = (await insertGame())!;
    await insertPlayer(game._id, { userId: 'them', name: 'them', robotId: '1' });
    await loginAs('watcher');
    setRoute(`/board/${game._id}`);

    renderAt(<CardPanel />);

    expect(document.querySelectorAll('.other-robot')).toHaveLength(1);
    expect(document.querySelector('.player-robot')).not.toBeInTheDocument();
    expect(document.querySelectorAll('hr.star-well')).toHaveLength(1);
  });
});

// The owner removes a player at the moments that player could leave: the program phase of a
// game that has not ended.
describe("the owner's X", () => {
  /** A running game the caller owns and sits in, with spinbot and trundle beside them. */
  async function ownTable({
    game = {},
    me = {},
    them = {},
    other = {},
  }: { game?: Overrides; me?: Overrides; them?: Overrides; other?: Overrides | null } = {}) {
    const seated = await seat({ game: { userId: 'me', author: 'me', ...game }, player: me });
    const gameId = seated.game._id;
    await insertPlayer(gameId, { userId: 'them', name: 'spinbot', robotId: '1', ...them });
    if (other) {
      await insertPlayer(gameId, { userId: 'other', name: 'trundle', robotId: '2', ...other });
    }
    return seated.game;
  }

  const xs = () => screen.queryAllByRole('button', { name: /^Remove .* from the game$/ });
  const removeSpinbot = () => screen.getByRole('button', { name: 'Remove spinbot from the game' });

  it("sits in the corner of every other player's box, live in the program phase", async () => {
    await ownTable();

    renderAt(<CardPanel />);

    const rows = [...document.querySelectorAll('.other-robot')];
    expect(rows).toHaveLength(2);
    expect(xs()).toHaveLength(2);
    for (const row of rows) {
      expect(row).toHaveClass('relative');
      const x = row.querySelector('button[aria-label$="from the game"]');
      expect(x).toHaveClass('absolute', 'top-1.5', 'right-1.5', 'cursor-pointer', 'text-white/50');
      expect(x).toBeEnabled();
      expect(x?.querySelector('[data-icon="x"]')).toBeInTheDocument();
    }
    expect(removeSpinbot()).toHaveAttribute('title', 'Remove spinbot');
    expect(document.querySelector('.player-robot button[aria-label$="from the game"]')).toBeNull();
  });

  it('is not there for anybody but the owner', async () => {
    await ownTable({ game: { userId: 'them', author: 'them' } });

    renderAt(<CardPanel />);

    expect(xs()).toHaveLength(0);
  });

  it('is never on a player out of lives', async () => {
    await ownTable({ them: { lives: 0 } });

    renderAt(<CardPanel />);

    expect(xs().map((x) => x.getAttribute('aria-label'))).toEqual(['Remove trundle from the game']);
  });

  it('is gone once the game has ended', async () => {
    await ownTable({ game: { gamePhase: GameState.PHASE.ENDED } });

    renderAt(<CardPanel />);

    expect(xs()).toHaveLength(0);
  });

  it.each([
    ['dealing', { gamePhase: GameState.PHASE.DEAL }],
    ['playing', { gamePhase: GameState.PHASE.PLAY }],
    [
      'respawning',
      {
        gamePhase: GameState.PHASE.RESPAWN,
        respawnPhase: GameState.RESPAWN_PHASE.CHOOSE_POSITION,
        respawnUserId: 'them',
      },
    ],
  ])('is off while %s, with the reason in its title', async (_phase, game) => {
    await ownTable({ game });

    renderAt(<CardPanel />);

    expect(xs()).toHaveLength(2);
    for (const x of xs()) {
      expect(x).toBeDisabled();
      expect(x).toHaveAttribute('title', 'You can only remove a player during the program phase');
      expect(x).toHaveClass('cursor-not-allowed', 'text-white/20');
      expect(x.className).not.toMatch(/disabled|cursor-pointer|text-white\/50/);
    }
  });

  it('asks first, and Cancel sends nothing', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    vi.mocked(modalConfirm).mockResolvedValueOnce(false);
    await ownTable();
    renderAt(<CardPanel />);

    fireEvent.click(removeSpinbot());

    await vi.waitFor(() => {
      expect(modalConfirm).toHaveBeenCalledWith('Remove spinbot from the game?');
      expect(removeSpinbot()).toBeEnabled();
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('sends the removal after Ok', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await ownTable();
    renderAt(<CardPanel />);

    fireEvent.click(removeSpinbot());

    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith('dismissPlayer', { gameId: game._id, userId: 'them' })
    );
  });

  // Counted by lives, as the server counts: an eliminated player keeps a row.
  it.each([
    ['one other player', { other: null }],
    ['the third out of lives', { other: { lives: 0 } }],
    ['the owner out of lives', { me: { lives: 0 } }],
  ])('warns that nobody wins when the removal leaves one living player: %s', async (_c, table) => {
    vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await ownTable(table);
    renderAt(<CardPanel />);

    fireEvent.click(removeSpinbot());

    await vi.waitFor(() =>
      expect(modalConfirm).toHaveBeenCalledWith('Remove spinbot from the game? Nobody wins.')
    );
  });

  it('shows a refusal as the server worded it', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValueOnce({
      reason: 'You can only remove a player during the program phase',
    });
    await ownTable();
    renderAt(<CardPanel />);

    fireEvent.click(removeSpinbot());

    await vi.waitFor(() =>
      expect(modalAlert).toHaveBeenCalledWith(
        'You can only remove a player during the program phase'
      )
    );
  });
});

describe("the onlooker's box", () => {
  /** A running game whose owner is seated and online, and the caller watching it. */
  async function watch() {
    await loginAs('owner');
    // The fixtures read the document straight back, so there is always one.
    const game = (await insertGame({ userId: 'owner', author: 'owner' }))!;
    await insertPlayer(game._id, { userId: 'owner', name: 'owner', robotId: '0' });
    await loginAs('watcher');
    setRoute(`/board/${game._id}`);
    return game;
  }

  async function ask(gameId: string, userId: string, status: string) {
    await JoinRequests.insertAsync({
      _id: joinRequestId(gameId, userId),
      gameId,
      userId,
      name: userId,
      status,
      askedAt: 1000,
      answeredAt: status === JOIN_REQUEST_STATUS.PENDING ? null : 2000,
    });
  }

  const rules = () => [...document.querySelectorAll('hr.star-well')];
  const anyBox = () =>
    screen.queryByText(/^(You are watching|Request sent|Approved · Waiting for deal)$/);

  it("sits under the heading's rule, in the panel above the other players", async () => {
    await watch();

    renderAt(<CardPanel />);

    const box = screen.getByRole('button', { name: 'Ask to join' }).parentElement;
    expect(rules()).toHaveLength(1);
    expect(rules()[0].nextElementSibling).toBe(box);
    expect(box?.closest('.panel')).not.toContainElement(document.querySelector('.other-robot'));
  });

  it('draws no box when there is nothing to ask for', async () => {
    const game = await watch();
    await ask(game._id, 'watcher', JOIN_REQUEST_STATUS.DENIED);

    renderAt(<CardPanel />);

    expect(anyBox()).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(rules()).toHaveLength(1);
    expect(rules()[0].nextElementSibling).toBeNull();
  });

  // Until the rows arrive a seated player has no row either.
  it('draws no box until the seats and the requests have arrived', async () => {
    await watch();

    renderAt(<CardPanel seatsLoaded={false} />);

    expect(anyBox()).not.toBeInTheDocument();
    expect(rules()).toHaveLength(1);
  });

  // The caller owns the game and is online, so with no seat they would be offered one.
  it.each([
    ['programming', {}, {}, null],
    ['outside the program phase', { gamePhase: GameState.PHASE.PLAY }, {}, null],
    ['out of lives', {}, { lives: 0 }, null],
    ['seated, the approved request not cleaned up yet', {}, {}, JOIN_REQUEST_STATUS.APPROVED],
    ['seated, a pending request left over', {}, {}, JOIN_REQUEST_STATUS.PENDING],
  ])('is never shown to a seated player: %s', async (_case, game, player, status) => {
    const seated = await seat({ game: { userId: 'me', author: 'me', ...game }, player });
    if (status) await ask(seated.game._id, 'me', status);

    renderAt(<CardPanel />);

    expect(anyBox()).not.toBeInTheDocument();
    for (const name of ['Ask to join', 'Waiting for seat', 'Cancel request', 'Give up seat']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });
});

describe('card clicks', () => {
  it('places a hand card in the cursor slot and advances the cursor', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await seat();

    renderAt(<CardPanel />);
    expect(selectedSlot()).toBe(0);
    fireEvent.click(hand()[1]);

    expect(call).toHaveBeenCalledWith('selectCard', {
      gameId: game._id,
      card: TURN_RIGHT,
      index: 0,
    });
    // The cursor moved on, so the next click fills slot 1.
    expect(selectedSlot()).toBe(1);
  });

  it('ignores a click on a hand card already in the register', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ cards: { chosenCards: [TURN_RIGHT, E, E, E, E] } });

    renderAt(<CardPanel />);
    fireEvent.click(hand()[1]);

    expect(call).not.toHaveBeenCalled();
    expect(selectedSlot()).toBe(1);
  });

  it('ignores a hand click while the cursor sits on a filled slot', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({ cards: { chosenCards: [TURN_RIGHT, E, E, E, E] } });

    renderAt(<CardPanel />);
    // Pulling the card out parks the cursor on slot 0; the stub writes nothing back, so
    // the data still says the slot is filled — the state a slow round trip leaves behind.
    // Had the cursor stayed on slot 1, the hand click below would have filled it.
    fireEvent.click(registers()[0]);
    call.mockClear();

    fireEvent.click(hand()[2]);

    expect(call).not.toHaveBeenCalled();
  });

  it('pulls a card back out of a filled slot and parks the cursor there', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game, player } = await seat({ cards: { chosenCards: [E, STEP_FORWARD, E, E, E] } });

    const { rerender } = renderAt(<CardPanel />);
    expect(selectedSlot()).toBe(0);
    fireEvent.click(registers()[1]);

    expect(call).toHaveBeenCalledWith('deselectCard', { gameId: game._id, index: 1 });
    // The slot shows the cursor once the write lands — slot 1, where the click was, not
    // slot 0, which is where the first empty slot would have put it.
    await Cards.updateAsync({ playerId: player._id }, { $set: { chosenCards: [E, E, E, E, E] } });
    rerender(<CardPanel />);
    expect(selectedSlot()).toBe(1);
  });

  it('refuses to pull a card out of a locked slot', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat({
      player: { damage: 5 },
      cards: { chosenCards: [TURN_RIGHT, E, E, E, TURN_RIGHT] },
    });

    renderAt(<CardPanel />);
    fireEvent.click(registers()[4]);

    expect(call).not.toHaveBeenCalled();
  });

  it('moves the cursor when an empty slot is clicked', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await seat();

    renderAt(<CardPanel />);
    fireEvent.click(registers()[3]);

    expect(selectedSlot()).toBe(3);
    expect(call).not.toHaveBeenCalled();
  });

  // The `card` template served every player's small hand as well as the caller's own, so
  // its handlers fired for an onlooker with no `Players` row and read `.submitted` off an
  // undefined player. There is no handler on a small-hand card now; this pins that.
  it('does nothing for an onlooker who is not in the game', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = (await insertGame())!;
    const other = (await insertPlayer(game._id, {
      userId: 'someone-else',
      name: 'them',
      robotId: '1',
      cards: [TURN_RIGHT, E, E, E, E],
    }))!;
    await insertCards(other._id, game._id, { userId: 'someone-else' });
    await loginAs('onlooker');
    setRoute(`/board/${game._id}`);

    renderAt(<CardPanel />);
    const theirs = document.querySelectorAll('.other-robot .smallhand .gamecard');
    expect(theirs).toHaveLength(5);
    expect(() => {
      fireEvent.click(theirs[0]);
      fireEvent.click(theirs[1]);
    }).not.toThrow();

    expect(call).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  // The other half of the same problem: a seated player clicking a card in somebody
  // else's small hand used to move their own cursor, or send a deselect for slot
  // `undefined`.
  it("does nothing for a seated player clicking another player's cards", async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await seat({ cards: { chosenCards: [TURN_RIGHT, E, E, E, E] } });
    await insertPlayer(game._id, {
      userId: 'someone-else',
      name: 'them',
      robotId: '1',
      cards: [STEP_FORWARD, E, E, E, E],
    });

    renderAt(<CardPanel />);
    expect(selectedSlot()).toBe(1);

    const theirs = document.querySelectorAll('.other-robot .smallhand .gamecard');
    fireEvent.click(theirs[0]);
    fireEvent.click(theirs[1]);

    expect(call).not.toHaveBeenCalled();
    expect(selectedSlot()).toBe(1);
  });
});
