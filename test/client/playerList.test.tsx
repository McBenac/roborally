// @vitest-environment jsdom
// The lobby's seat list. The browser journey reads it as `ol li`, so the list stays an
// ordered list with one item per player. modalDialogs is mocked so the owner's X can be
// confirmed or declined.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { PlayerList } from '../../client/views/game/PlayerList.tsx';
import { modalAlert, modalConfirm } from '../../client/helper/modalDialogs.ts';
import { GameState } from '../../both/gamestate.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { renderAt, resetRouter, setRoute } from '../helpers/router.tsx';
import { setSubscriptionsLoading } from '../stubs/react-meteor-data.js';

beforeEach(async () => {
  resetFakeCollections();
  resetRouter();
  setSubscriptionsLoading(false);
  await loginAs('me');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

/** A routed game, as the fixture stores it. */
async function openLobby(overrides = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({ started: false, ...overrides }))!;
  setRoute(`/games/${game._id}`);
  return game;
}

describe('PlayerList', () => {
  it('numbers every seat and names who is in it', async () => {
    const game = await openLobby();
    await insertPlayer(game._id, { userId: 'me', name: 'twonky' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot' });

    renderAt(<PlayerList />);

    const seats = screen.getAllByRole('listitem');
    expect(seats).toHaveLength(2);
    expect(seats[0]).toHaveTextContent('1twonky');
    expect(seats[1]).toHaveTextContent('2spinbot');
  });

  const robots = () =>
    screen.getAllByRole('listitem').map((seat) => seat.querySelector('img')?.getAttribute('src'));

  it("draws each seat's robot before the name: the list place's color, the account's shape", async () => {
    const game = await openLobby();
    await Meteor.users.insertAsync({ _id: 'her', profile: { name: 'twonky', robotShape: 'dart' } });
    await Meteor.users.insertAsync({ _id: 'them', profile: { name: 'spinbot' } });
    await insertPlayer(game._id, { userId: 'her', name: 'twonky' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot' });

    renderAt(<PlayerList />);

    // Plow for an account with no choice, as the board draws it.
    expect(robots()).toEqual(['/robots/dart/robot_0.svg', '/robots/plow/robot_1.svg']);
    const picture = screen.getAllByRole('listitem')[0].querySelector('img');
    expect(picture).toHaveAttribute('alt', '');
    expect(picture).toHaveAttribute('draggable', 'false');
    expect(picture?.nextElementSibling).toHaveTextContent('twonky');
  });

  it("draws every seat in the game's shape when the owner set one", async () => {
    const game = await openLobby({ robotShape: 'rover' });
    await Meteor.users.insertAsync({ _id: 'her', profile: { name: 'twonky', robotShape: 'dart' } });
    await insertPlayer(game._id, { userId: 'her', name: 'twonky' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot' });

    renderAt(<PlayerList />);

    expect(robots()).toEqual(['/robots/rover/robot_0.svg', '/robots/rover/robot_1.svg']);
  });

  it('draws the robot a started game gave the seat, and none past the eighth picture', async () => {
    const game = await openLobby({ started: true });
    await insertPlayer(game._id, { userId: 'me', name: 'twonky', robotId: '5' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot', robotId: '8' });

    renderAt(<PlayerList />);

    expect(robots()).toEqual(['/robots/plow/robot_5.svg', undefined]);
  });

  it("shows a renamed player's current name, not the one the seat stored", async () => {
    const game = await openLobby();
    await Meteor.users.insertAsync({ _id: 'them', profile: { name: 'Spinner' } });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot' });

    renderAt(<PlayerList />);

    expect(screen.getByRole('listitem')).toHaveTextContent('1Spinner');
  });

  it('says so when nobody has joined', async () => {
    await openLobby();

    renderAt(<PlayerList />);

    expect(screen.getByText('nobody joined yet :-(')).toBeVisible();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it.each([
    [1, 8, '1 to 8 players to start the game'],
    [5, 8, '5 to 8 players to start the game'],
    [8, 12, '8 to 12 players to start the game'],
  ])('states the seat range %i-%i', async (min_player, max_player, expected) => {
    await openLobby({ min_player, max_player });

    renderAt(<PlayerList />);

    expect(screen.getByText(expected)).toBeVisible();
  });

  it('says nothing at all until the subscriptions have landed', async () => {
    await openLobby();
    setSubscriptionsLoading(true);

    const { container } = renderAt(<PlayerList />);

    expect(container).toBeEmptyDOMElement();
  });
});

describe("the owner's X", () => {
  /** A lobby the caller owns, with the caller and two others seated. */
  async function ownLobby(overrides = {}, spinbot = {}) {
    const game = await openLobby({ userId: 'me', author: 'me', ...overrides });
    await insertPlayer(game._id, { userId: 'me', name: 'twonky' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot', ...spinbot });
    await insertPlayer(game._id, { userId: 'other', name: 'trundle' });
    return game;
  }

  const xs = () => screen.queryAllByRole('button', { name: /^Remove .* from the game$/ });
  const removeSpinbot = () => screen.getByRole('button', { name: 'Remove spinbot from the game' });

  it("sits at the right end of every seat but the owner's own", async () => {
    await ownLobby();

    renderAt(<PlayerList />);

    const seats = screen.getAllByRole('listitem');
    expect(seats[0].querySelector('button')).toBeNull();
    expect(xs()).toHaveLength(2);
    for (const [i, name] of [
      [1, 'spinbot'],
      [2, 'trundle'],
    ] as const) {
      const x = seats[i].lastElementChild;
      expect(x).toHaveAccessibleName(`Remove ${name} from the game`);
      expect(x).toHaveAttribute('title', `Remove ${name}`);
      expect(x).toBeEnabled();
      expect(x).toHaveClass('ml-auto', 'cursor-pointer', 'text-white/50');
      expect(x?.querySelector('[data-icon="x"]')).toBeInTheDocument();
    }
    // The X has no text, so the journey's `ol li` still reads number and name.
    expect(seats[1]).toHaveTextContent(/^2spinbot$/);
  });

  it('is not there for anybody but the owner', async () => {
    const game = await openLobby({ userId: 'them', author: 'them' });
    await insertPlayer(game._id, { userId: 'them', name: 'spinbot' });
    await insertPlayer(game._id, { userId: 'me', name: 'twonky' });

    renderAt(<PlayerList />);

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  // The lobby redirects a started game to its board, but the rule is the card panel's.
  it('is off in a started game outside the program phase, and gone for a player out of lives', async () => {
    await ownLobby({ started: true, gamePhase: GameState.PHASE.PLAY }, { lives: 0 });

    renderAt(<PlayerList />);

    expect(xs()).toHaveLength(1);
    const x = screen.getByRole('button', { name: 'Remove trundle from the game' });
    expect(x).toBeDisabled();
    expect(x).toHaveAttribute('title', 'You can only remove a player during the program phase');
    expect(x).toHaveClass('cursor-not-allowed', 'text-white/20');
    expect(x.className).not.toMatch(/disabled/);
  });

  it('asks first, and Cancel sends nothing', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    vi.mocked(modalConfirm).mockResolvedValueOnce(false);
    await ownLobby();
    renderAt(<PlayerList />);

    await userEvent.click(removeSpinbot());

    await vi.waitFor(() => {
      expect(modalConfirm).toHaveBeenCalledWith('Remove spinbot from the game?');
      expect(removeSpinbot()).toBeEnabled();
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('sends the removal after Ok', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await ownLobby();
    renderAt(<PlayerList />);

    await userEvent.click(removeSpinbot());

    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith('dismissPlayer', { gameId: game._id, userId: 'them' })
    );
    // The lobby's confirmation never says the game ends: nothing ends before the start.
    expect(modalConfirm).toHaveBeenCalledWith('Remove spinbot from the game?');
  });

  it('shows a refusal as the server worded it', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'Game is over.' });
    await ownLobby();
    renderAt(<PlayerList />);

    await userEvent.click(removeSpinbot());

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith('Game is over.'));
  });

  it('turns off until the answer is back, so a double click sends one call', async () => {
    let settle = () => {};
    const waiting = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const call = vi.spyOn(Meteor, 'callAsync').mockReturnValue(waiting);
    await ownLobby();
    renderAt(<PlayerList />);
    const x = removeSpinbot();

    await userEvent.click(x);
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledTimes(1);
      expect(x).toBeDisabled();
    });
    await userEvent.click(x);
    expect(call).toHaveBeenCalledTimes(1);
    // Only this row's X.
    expect(screen.getByRole('button', { name: 'Remove trundle from the game' })).toBeEnabled();

    settle();
    await vi.waitFor(() => expect(x).toBeEnabled());
  });
});
