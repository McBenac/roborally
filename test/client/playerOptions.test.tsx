// @vitest-environment jsdom
// The lobby's player options: the owner's seat count, robot shape and join request switch, and
// the three answers everybody else reads. modalDialogs is mocked so a rejection's message is
// what gets asserted.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { PlayerOptions } from '../../client/views/game/PlayerOptions.tsx';
import { modalAlert } from '../../client/helper/modalDialogs.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, logout, resetFakeCollections } from '../setup.js';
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

/** A lobby on `default` (1 to 8) the caller is looking at, with `seated` players in it. */
async function openLobby({
  ownerId = 'me',
  seated = 1,
  ...overrides
}: {
  ownerId?: string;
  seated?: number;
  started?: boolean;
  boardName?: string;
  max_player?: number;
  joinRequestsClosed?: boolean;
  robotShape?: string;
} = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({
    userId: ownerId,
    author: ownerId,
    started: false,
    max_player: 8,
    ...overrides,
  }))!;
  for (let i = 0; i < seated; i++) {
    await insertPlayer(game._id, { userId: `u${i}`, name: `u${i}` });
  }
  setRoute(`/games/${game._id}`);
  return game;
}

const radio = (name: string) => screen.getByRole('radio', { name });
// The Max players radios: the Robots group beside them has radios of its own.
const radios = () => {
  const group = screen.queryByRole('radiogroup', { name: 'Max players' });
  return group ? within(group).queryAllByRole('radio') : [];
};
const shapeGroup = () => screen.getByRole('radiogroup', { name: 'Robots' });
const noShapeGroup = () => screen.queryByRole('radiogroup', { name: 'Robots' }) === null;
const shapeRadios = () => within(shapeGroup()).getAllByRole('radio');
const checkedShapes = () =>
  shapeRadios()
    .filter((r) => r.getAttribute('aria-checked') === 'true')
    .map((r) => r.textContent);
const theSwitch = () => screen.queryByRole('switch', { name: 'Disable join requests' });
const answer = (label: string) => screen.getByText(label).nextElementSibling;

describe('PlayerOptions for the owner', () => {
  it('offers the board’s numbers with the game’s checked, then the switch, off', async () => {
    await openLobby({ max_player: 4 });

    renderAt(<PlayerOptions />);

    expect(screen.getByRole('heading', { name: 'Player options' })).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: 'Max players' })).toBeVisible();
    expect(radios().map((r) => r.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(radios().filter((r) => r.getAttribute('aria-checked') === 'true')).toEqual([radio('4')]);
    expect(theSwitch()).not.toBeChecked();
    // No answers for the owner: the controls are the answers.
    expect(screen.queryByText('Join requests')).toBeNull();
  });

  it('offers a board with fewer seats only its own numbers', async () => {
    await openLobby({ boardName: 'test', max_player: 4 });

    renderAt(<PlayerOptions />);

    expect(radios().map((r) => r.textContent)).toEqual(['1', '2', '3', '4']);
  });

  it('turns off every number under the seated count, in its own look', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await openLobby({ seated: 3, max_player: 4 });
    renderAt(<PlayerOptions />);

    for (const n of ['1', '2']) {
      expect(radio(n)).toBeDisabled();
      expect(radio(n)).toHaveClass('cursor-not-allowed', 'text-white/25');
    }
    for (const n of ['3', '5', '8']) {
      expect(radio(n)).toBeEnabled();
      expect(radio(n)).toHaveClass('cursor-pointer', 'text-white/70');
    }

    await userEvent.click(radio('2'));
    expect(call).not.toHaveBeenCalled();
  });

  it('sends the number picked, and nothing for the one already checked', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ max_player: 4 });
    renderAt(<PlayerOptions />);

    await userEvent.click(radio('4'));
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(radio('6'));
    expect(call).toHaveBeenCalledWith('setMaxPlayers', { gameId: game._id, maxPlayers: 6 });
  });

  it('moves the choice with the arrow keys, over the numbers that are off, wrapping', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ seated: 3, max_player: 4 });
    renderAt(<PlayerOptions />);
    radio('4').focus();

    await userEvent.keyboard('{ArrowLeft}');
    expect(radio('3')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setMaxPlayers', { gameId: game._id, maxPlayers: 3 });

    // 2 and 1 are off, so the next step back wraps around to 8.
    await userEvent.keyboard('{ArrowUp}');
    expect(radio('8')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setMaxPlayers', { gameId: game._id, maxPlayers: 8 });

    // The stub never re-renders, so 4 is still the one checked: a step onto it sends nothing.
    await userEvent.keyboard('{ArrowRight}');
    expect(radio('3')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(radio('4')).toHaveFocus();
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('keeps one tab stop, on the checked number', async () => {
    await openLobby({ max_player: 6 });

    renderAt(<PlayerOptions />);

    expect(radios().map((r) => r.getAttribute('tabindex'))).toEqual([
      '-1',
      '-1',
      '-1',
      '-1',
      '-1',
      '0',
      '-1',
      '-1',
    ]);
  });

  // Two joins in the same instant can seat more than the number; a disabled radio takes no
  // focus, so the group's one stop moves on.
  it('moves the tab stop to the first number that is on when the checked one is off', async () => {
    await openLobby({ seated: 3, max_player: 2 });

    renderAt(<PlayerOptions />);

    expect(radio('2')).toHaveAttribute('aria-checked', 'true');
    expect(radio('3')).toHaveAttribute('tabindex', '0');
  });

  it('sends the switch on after a click on its words', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<PlayerOptions />);

    await userEvent.click(screen.getByText('Disable join requests'));

    expect(call).toHaveBeenCalledWith('setJoinRequests', { gameId: game._id, closed: true });
  });

  it('sends the switch on after Space', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<PlayerOptions />);

    theSwitch()!.focus();
    await userEvent.keyboard(' ');

    expect(call).toHaveBeenCalledWith('setJoinRequests', { gameId: game._id, closed: true });
  });

  it('shows the switch on for a game closed to requests, and sends it off', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ joinRequestsClosed: true });
    renderAt(<PlayerOptions />);

    expect(theSwitch()).toBeChecked();
    await userEvent.click(theSwitch()!);

    expect(call).toHaveBeenCalledWith('setJoinRequests', { gameId: game._id, closed: false });
  });

  it.each([
    ['a number', () => userEvent.click(radio('6')), 'Board not available'],
    ['the switch', () => userEvent.click(theSwitch()!), 'Game already started.'],
  ])('surfaces a refusal of %s to the owner', async (_, act, reason) => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason });
    await openLobby();
    renderAt(<PlayerOptions />);

    await act();

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith(reason));
  });

  // setMaxPlayers refuses it; setJoinRequests does not.
  it('reads the number on a board the catalog lost, and keeps the switch', async () => {
    await openLobby({ boardName: 'gone_board', max_player: 8 });

    renderAt(<PlayerOptions />);

    expect(radios()).toHaveLength(0);
    expect(answer('Max players')).toHaveTextContent('8');
    expect(theSwitch()).toBeInTheDocument();
  });

  it('shows the answers only, once the game has started', async () => {
    await openLobby({ started: true, max_player: 4 });

    renderAt(<PlayerOptions />);

    expect(radios()).toHaveLength(0);
    expect(theSwitch()).toBeNull();
    expect(answer('Max players')).toHaveTextContent('4');
  });

  it('shows nothing until the seats have arrived', async () => {
    await openLobby({ seated: 3 });
    setSubscriptionsLoading(true);

    renderAt(<PlayerOptions />);

    expect(screen.queryByRole('heading', { name: 'Player options' })).toBeNull();
    expect(radios()).toHaveLength(0);
  });
});

describe('PlayerOptions for everybody else', () => {
  it.each([
    [false, 'Allowed'],
    [true, 'Disabled'],
  ])('reads join requests closed %s as "%s" to a seated guest', async (closed, text) => {
    const game = await openLobby({ ownerId: 'them', max_player: 4, joinRequestsClosed: closed });
    await insertPlayer(game._id, { userId: 'me', name: 'me' });

    renderAt(<PlayerOptions />);

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(theSwitch()).toBeNull();
    expect(answer('Max players')).toHaveTextContent('4');
    expect(answer('Join requests')).toHaveTextContent(text);
    // Pills in the look of the game options' answer.
    for (const pill of [screen.getByText('4'), screen.getByText(text)]) {
      expect(pill).toHaveClass('rounded-full', 'border-line', 'text-white');
      expect(pill).not.toHaveClass('bg-teal');
    }
  });

  it('reads the answers to a logged-out reader', async () => {
    await openLobby({ ownerId: 'them', max_player: 6 });
    logout();

    renderAt(<PlayerOptions />);

    expect(radios()).toHaveLength(0);
    expect(answer('Max players')).toHaveTextContent('6');
    expect(answer('Join requests')).toHaveTextContent('Allowed');
  });
});

describe('PlayerOptions robots, for the owner', () => {
  it('offers "Player profile" and the four shapes under Max players, above the switch', async () => {
    await openLobby();

    renderAt(<PlayerOptions />);

    expect(shapeRadios().map((r) => r.textContent)).toEqual([
      'Player profile',
      'Plow',
      'Dart',
      'Drop',
      'Rover',
    ]);
    // Absent is "players choose".
    expect(checkedShapes()).toEqual(['Player profile']);
    const terms = screen.getAllByRole('term').map((term) => term.textContent);
    expect(terms).toEqual(['Max players', 'Robots']);
    const switchElement = screen.getByRole('switch', { name: 'Disable join requests' });
    expect(
      shapeGroup().compareDocumentPosition(switchElement) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('names each tile by its shape and shows its White robot, a picture nobody can drag', async () => {
    await openLobby();

    renderAt(<PlayerOptions />);

    for (const [name, shape] of [
      ['Plow', 'plow'],
      ['Dart', 'dart'],
      ['Drop', 'drop'],
      ['Rover', 'rover'],
    ]) {
      const picture = radio(name).querySelector('img');
      expect(picture).toHaveAttribute('src', `/robots/${shape}/robot_4.svg`);
      expect(picture).toHaveAttribute('alt', '');
      expect(picture).toHaveAttribute('draggable', 'false');
    }
    expect(radio('Player profile').querySelector('img')).toBeNull();
  });

  it('checks the game’s shape, in the checked look', async () => {
    await openLobby({ robotShape: 'dart' });

    renderAt(<PlayerOptions />);

    expect(checkedShapes()).toEqual(['Dart']);
    expect(radio('Dart')).toHaveClass('bg-teal', 'text-navy');
    expect(radio('Player profile')).toHaveClass('bg-transparent', 'text-white/70');
    expect(radio('Dart')).toHaveAttribute('tabindex', '0');
    expect(radio('Plow')).toHaveAttribute('tabindex', '-1');
  });

  // The board draws an unknown value as if none were set, so the option reads that way too.
  it('checks "Player profile" for a shape this release does not know', async () => {
    await openLobby({ robotShape: 'tank' });

    renderAt(<PlayerOptions />);

    expect(checkedShapes()).toEqual(['Player profile']);
  });

  it('sends the shape picked, and nothing for the one already checked', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<PlayerOptions />);

    await userEvent.click(radio('Player profile'));
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(radio('Rover'));
    expect(call).toHaveBeenCalledWith('setGameRobotShape', { gameId: game._id, shape: 'rover' });
  });

  it('sends an empty shape for "Player profile"', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ robotShape: 'drop' });
    renderAt(<PlayerOptions />);

    await userEvent.click(radio('Player profile'));

    expect(call).toHaveBeenCalledWith('setGameRobotShape', { gameId: game._id, shape: '' });
  });

  it('moves the choice with the arrow keys, wrapping', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<PlayerOptions />);
    radio('Player profile').focus();

    await userEvent.keyboard('{ArrowRight}');
    expect(radio('Plow')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setGameRobotShape', { gameId: game._id, shape: 'plow' });

    // Back over "Player profile", which the stub still holds checked, and around to Rover.
    await userEvent.keyboard('{ArrowUp}');
    expect(radio('Player profile')).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(radio('Rover')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setGameRobotShape', {
      gameId: game._id,
      shape: 'rover',
    });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('surfaces a refusal to the owner', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'Game already started.' });
    await openLobby();
    renderAt(<PlayerOptions />);

    await userEvent.click(radio('Dart'));

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith('Game already started.'));
  });

  // setGameRobotShape does not care about the board.
  it('keeps the shapes on a board the catalog lost', async () => {
    await openLobby({ boardName: 'gone_board' });

    renderAt(<PlayerOptions />);

    expect(shapeRadios()).toHaveLength(5);
  });

  it('reads the answer once the game has started', async () => {
    await openLobby({ started: true, robotShape: 'rover' });

    renderAt(<PlayerOptions />);

    expect(noShapeGroup()).toBe(true);
    expect(answer('Robots')).toHaveTextContent('Rover');
  });
});

describe('PlayerOptions robots, for everybody else', () => {
  async function asGuest(robotShape?: string) {
    const game = await openLobby({ ownerId: 'them', max_player: 4, robotShape });
    await insertPlayer(game._id, { userId: 'me', name: 'me' });
    renderAt(<PlayerOptions />);
  }

  it('reads "Player profile" with no picture, between Max players and Join requests', async () => {
    await asGuest();

    expect(noShapeGroup()).toBe(true);
    expect(answer('Robots')).toHaveTextContent('Player profile');
    expect(answer('Robots')?.querySelector('img')).toBeNull();
    const pill = screen.getByText('Player profile');
    expect(pill).toHaveClass('rounded-full', 'border-line', 'text-white');
    expect(pill).not.toHaveClass('bg-teal');
    const terms = screen.getAllByRole('term').map((term) => term.textContent);
    expect(terms).toEqual(['Max players', 'Robots', 'Join requests']);
  });

  it('reads a set shape by name, its White robot to the left of the pill', async () => {
    await asGuest('dart');

    expect(answer('Robots')).toHaveTextContent('Dart');
    const pill = screen.getByText('Dart');
    expect(pill).toHaveClass('rounded-full', 'border-line', 'text-white');
    const picture = pill.previousElementSibling;
    expect(picture?.tagName).toBe('IMG');
    expect(picture).toHaveAttribute('src', '/robots/dart/robot_4.svg');
    expect(picture).toHaveAttribute('alt', '');
    expect(picture).toHaveAttribute('draggable', 'false');
  });

  it('reads a shape this release does not know as "Player profile"', async () => {
    await asGuest('tank');

    expect(answer('Robots')).toHaveTextContent('Player profile');
    expect(answer('Robots')?.querySelector('img')).toBeNull();
  });
});
