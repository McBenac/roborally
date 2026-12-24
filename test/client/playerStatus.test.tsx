// @vitest-environment jsdom
// One player's row on the card panel: the header, the five register slots as the table
// sees them, the status pill and the option chips. Rendered against real transform-wrapped
// documents from FakeCollection, so `lockedCnt()` and friends are the production ones.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PlayerStatus } from '../../client/views/cards/PlayerStatus.tsx';
import { CardLogic } from '../../both/cardlogic.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import type { Game } from '../../collections/games.ts';
import type { Player } from '../../collections/players.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { resetFakeCollections } from '../setup.js';

const E = CardLogic.EMPTY;
const C = CardLogic.COVERED;
const TURN_RIGHT = 6;

let game: Game;
let checkpointCnt: number;

beforeEach(async () => {
  resetFakeCollections();
  // The fixture reads the document straight back, so there is always one.
  game = (await insertGame())!;
  checkpointCnt = game.board().checkpoints.length;
});
afterEach(cleanup);

async function renderRow(overrides: Record<string, unknown> = {}, own = false) {
  const player = (await insertPlayer(game._id, {
    userId: 'them',
    name: 'them',
    robotId: '2',
    ...overrides,
  }))!;
  return render(
    <PlayerStatus
      player={player as Player}
      game={game}
      own={own}
      checkpointCnt={checkpointCnt}
      deckSize={84}
    />
  );
}

const pill = () => document.querySelector('.rounded-full.uppercase');

describe('PlayerStatus', () => {
  it('keeps the robot with the name so only the hearts can wrap away', async () => {
    // A long name used to push the robot and the hearts out of the row. The header wraps
    // now, and this is the grouping that decides where: the robot and the name are one
    // flex item, the hearts the other, so the line can only break between them.
    await renderRow({ name: 'e2e-1789067806666' });

    const robot = document.querySelector('img[src*="robot_"]')!;
    const name = screen.getByText('e2e-1789067806666');
    const hearts = screen.getByRole('img', { name: '3 of 3 lives' });

    expect(robot.parentElement).toBe(name.parentElement);
    expect(hearts.parentElement).not.toBe(name.parentElement);
    expect(hearts.parentElement).toBe(name.parentElement!.parentElement);
  });

  it('names the caller "Your robot" and everyone else by name', async () => {
    const { unmount } = await renderRow({}, true);
    expect(screen.getByText('Your robot')).toBeInTheDocument();
    unmount();

    await renderRow();
    expect(screen.getByText('them')).toBeInTheDocument();
  });

  it('shows the robot, the lives and the damage', async () => {
    const { container } = await renderRow({ lives: 2, damage: 3 });

    expect(container.querySelector('img')).toHaveAttribute('src', '/robots/plow/robot_2.svg');
    // An `<img>` drags by default, which lifts a ghost image out of the window.
    expect(container.querySelector('img')).toHaveAttribute('draggable', 'false');
    expect(screen.getByRole('img', { name: '2 of 3 lives' })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-icon="heart"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-icon="heart-outline"]')).toHaveLength(1);
    expect(screen.getByText('30% damaged')).toBeInTheDocument();
  });

  it('renders the register as the table sees it, and hides it once the player is out', async () => {
    const { container, unmount } = await renderRow({ cards: [TURN_RIGHT, C, C, C, C] });
    const cards = container.querySelectorAll('.smallhand .gamecard');
    expect(cards).toHaveLength(5);
    expect(cards[0]).toHaveClass('turn-right', 'played');
    expect(cards[1]).toHaveClass('covered');
    unmount();

    const dead = await renderRow({ lives: 0, cards: [TURN_RIGHT, C, C, C, C] });
    expect(dead.container.querySelector('.smallhand')).not.toBeInTheDocument();
    expect(screen.getByText('unrepairable')).toBeInTheDocument();
    expect(pill()).toHaveTextContent('no archives');
  });

  it('marks the locked tail of a damaged register', async () => {
    // lockedCnt() = max(0, 5 + damage - 9); damage 5 locks the last slot.
    const { container } = await renderRow({ damage: 5, cards: [C, C, C, C, TURN_RIGHT] });

    const cards = container.querySelectorAll('.smallhand .gamecard');
    expect(cards[4]).toHaveClass('locked');
    expect(cards[4].querySelector('img.locked')).toBeInTheDocument();
  });

  it('points at the next checkpoint, then the finish, then the trophy', async () => {
    const early = await renderRow({ visited_checkpoints: 1 });
    expect(screen.getByText('next')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    early.unmount();

    const nearly = await renderRow({ visited_checkpoints: checkpointCnt - 1 });
    expect(screen.getByAltText('the finish')).toHaveAttribute('draggable', 'false');
    nearly.unmount();

    await renderRow({ visited_checkpoints: checkpointCnt });
    expect(screen.getByText('WINNER!')).toBeInTheDocument();
    expect(screen.getByAltText('Trophy')).toHaveAttribute('draggable', 'false');
  });

  it('shows the submitted pill during programming only', async () => {
    const programming = await renderRow({ submitted: true, cards: [C, C, C, C, C] });
    expect(pill()).toHaveTextContent('submitted');
    programming.unmount();

    game = (await insertGame({ gamePhase: GameState.PHASE.PLAY }))!;
    await renderRow({ submitted: true, cards: [C, C, C, C, C] });
    expect(pill()).not.toBeInTheDocument();
  });

  it('appends the power-down card to an announced power down and widens the row for it', async () => {
    const { container } = await renderRow({
      powerState: GameLogic.DOWN,
      cards: [C, C, C, C, C],
    });

    const row = container.querySelector('.smallhand')!;
    expect(row).toHaveClass('grid-cols-[repeat(6,minmax(0,var(--card)))]');
    expect(row.querySelectorAll('.gamecard')).toHaveLength(6);
    expect(row.lastElementChild).toHaveClass('powerdown');
    // Announced but not yet submitted: no pill.
    expect(pill()).not.toBeInTheDocument();
  });

  it('labels a robot that is powered down this turn', async () => {
    const waiting = await renderRow({ powerState: GameLogic.OFF, submitted: false });
    // During programming the label waits for the submit, as the template's did.
    expect(pill()).not.toBeInTheDocument();
    waiting.unmount();

    const submitted = await renderRow({ powerState: GameLogic.OFF, submitted: true });
    expect(pill()).toHaveTextContent('powered down');
    // The deal skipped this robot, so there is no program to show.
    expect(submitted.container.querySelector('.smallhand')).not.toBeInTheDocument();
    submitted.unmount();

    game = (await insertGame({ gamePhase: GameState.PHASE.PLAY }))!;
    await renderRow({ powerState: GameLogic.OFF, submitted: false });
    expect(pill()).toHaveTextContent('powered down');
  });

  it('lists the option cards the player holds, with the description as the tooltip', async () => {
    const none = await renderRow();
    expect(screen.queryByText('Option cards')).not.toBeInTheDocument();
    none.unmount();

    await renderRow({ optionCards: { extra_memory: true } });
    expect(screen.getByText('Option cards')).toBeInTheDocument();
    const chip = screen.getByText(CardLogic.getOptionTitle('extra_memory'));
    expect(chip).toHaveAttribute('title', CardLogic.getOptionDesc('extra_memory'));
    // The chips sit centred under the centred heading. jsdom lays nothing out, so this
    // only pins the rule; the look was checked in the browser.
    expect(chip.parentElement).toHaveClass('justify-center');
  });

  it('draws no chip for an option the deck no longer has', async () => {
    // The server strips these at boot; a client already holding the row must not render
    // one either, because the description lookup throws on an unknown name.
    await renderRow({ optionCards: { extra_memory: true, dual_processor: true } });

    expect(screen.getByText('Extra Memory')).toBeInTheDocument();
    expect(screen.queryByText('Dual Processor')).not.toBeInTheDocument();
  });

  it('draws five empty slots for a register nothing has gone into yet', async () => {
    const { container } = await renderRow({ cards: [E, E, E, E, E] });

    // Five empty slots are still a register the table can see.
    expect(container.querySelectorAll('.smallhand .gamecard.empty')).toHaveLength(5);
    expect(pill()).not.toBeInTheDocument();
  });
});

// Read live from the account, as the name is; nothing about the shape is on the player's row.
describe('the robot shape', () => {
  const robotSrc = () => document.querySelector('img[src*="robot_"]')!.getAttribute('src');

  it("draws the game's shape over the account's", async () => {
    await Meteor.users.insertAsync({ _id: 'them', profile: { name: 'them', robotShape: 'dart' } });
    game = (await insertGame({ robotShape: 'rover' }))!;

    await renderRow();

    expect(robotSrc()).toBe('/robots/rover/robot_2.svg');
  });

  it("draws the account's shape when the game sets none", async () => {
    await Meteor.users.insertAsync({ _id: 'them', profile: { name: 'them', robotShape: 'dart' } });

    await renderRow();

    expect(robotSrc()).toBe('/robots/dart/robot_2.svg');
  });

  it('draws Plow with neither, and for a shape it does not know', async () => {
    const { unmount } = await renderRow();
    expect(robotSrc()).toBe('/robots/plow/robot_2.svg');
    unmount();

    await Meteor.users.insertAsync({ _id: 'odd', profile: { name: 'odd', robotShape: 'tank' } });
    game = (await insertGame({ robotShape: 'tank' }))!;
    await renderRow({ userId: 'odd', name: 'odd' });
    expect(robotSrc()).toBe('/robots/plow/robot_2.svg');
  });
});
