// @vitest-environment jsdom
// The onlooker's box on the card panel: each state's eyebrow and button, the method each
// button calls, the seats counted from the rows the client holds, and the button that stays
// off while its call is on its way. modalDialogs is mocked so a refusal's message is what
// gets asserted.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { JoinPanel } from '../../client/views/cards/JoinPanel.tsx';
import { modalAlert } from '../../client/helper/modalDialogs.ts';
import { GameState } from '../../both/gamestate.ts';
import { Games } from '../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, logout, resetFakeCollections } from '../setup.js';
import { renderAt, resetRouter } from '../helpers/router.tsx';

const { PENDING, APPROVED, DENIED, DISMISSED, LEFT } = JOIN_REQUEST_STATUS;

beforeEach(async () => {
  resetFakeCollections();
  resetRouter();
  // Online, as every account `loginAs` makes.
  await loginAs('owner');
  await loginAs('me');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

/** A running game with its owner seated, and room for more unless told otherwise. */
async function openGame(overrides: Record<string, unknown> = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({ userId: 'owner', author: 'owner', ...overrides }))!;
  await insertPlayer(game._id, { userId: 'owner', name: 'owner', robotId: '0' });
  return game;
}

async function ask(gameId: string, userId: string, status: string = PENDING) {
  await JoinRequests.insertAsync({
    _id: joinRequestId(gameId, userId),
    gameId,
    userId,
    name: userId,
    status,
    askedAt: 1000,
    answeredAt: status === PENDING ? null : 2000,
  });
}

// Handed the game as the card panel hands it over, read through the transform.
function render(gameId: string, userId: string | null = 'me') {
  // The test inserted it, so there is one.
  return renderAt(<JoinPanel game={Games.findOne(gameId)!} userId={userId} />);
}

const eyebrow = () => document.querySelector('p');

describe('the states', () => {
  it('offers a seat: "You are watching" over a large primary Ask to join', async () => {
    const game = await openGame();

    render(game._id);

    expect(eyebrow()).toHaveTextContent(/^You are watching$/);
    const button = screen.getByRole('button', { name: 'Ask to join' });
    expect(button).toBeEnabled();
    expect(button).toHaveClass('h-12', 'w-full', 'bg-brand', 'cursor-pointer');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('turns the button off as Waiting for seat while every free seat has a request', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openGame({ max_player: 2 });
    await ask(game._id, 'trundle');

    render(game._id);

    expect(eyebrow()).toHaveTextContent(/^You are watching$/);
    const button = screen.getByRole('button', { name: 'Waiting for seat' });
    expect(button).toBeDisabled();
    expect(button).toHaveClass('h-12', 'w-full', 'opacity-45', 'cursor-not-allowed');
    // The word belongs to `a.playBtn` alone: the browser journey matches it on that class.
    expect(button.className).not.toMatch(/disabled/);
    await userEvent.click(button);
    expect(call).not.toHaveBeenCalled();
  });

  it('shows a pending request: "Request sent" over a ghost Cancel request', async () => {
    const game = await openGame();
    await ask(game._id, 'me');

    render(game._id);

    expect(eyebrow()).toHaveTextContent(/^Request sent$/);
    expect(eyebrow()).toHaveClass('text-muted');
    const button = screen.getByRole('button', { name: 'Cancel request' });
    expect(button).toBeEnabled();
    expect(button).toHaveClass('h-10', 'border-white/22', 'bg-transparent');
    expect(button).not.toHaveClass('w-full');
  });

  it('shows an approval in teal, "Approved · Waiting for deal", over a ghost Give up seat, and no robot', async () => {
    const game = await openGame();
    await ask(game._id, 'me', APPROVED);

    render(game._id);

    expect(eyebrow()).toHaveTextContent(/^Approved · Waiting for deal$/);
    expect(eyebrow()).toHaveClass('text-teal');
    expect(screen.getByRole('button', { name: 'Give up seat' })).toHaveClass(
      'h-10',
      'bg-transparent'
    );
    expect(document.querySelector('img')).toBeNull();
  });

  it.each([
    ['denied', DENIED],
    ['dismissed', DISMISSED],
    ['left', LEFT],
  ])('draws nothing for a %s reader, the rule included', async (_case, status) => {
    const game = await openGame();
    await ask(game._id, 'me', status);

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });

  it('draws nothing for a signed-out reader', async () => {
    const game = await openGame();
    logout();

    const { container } = render(game._id, null);

    expect(container).toBeEmptyDOMElement();
  });

  it('draws nothing on a game that has ended', async () => {
    const game = await openGame({ gamePhase: GameState.PHASE.ENDED });

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });

  it('draws nothing, and does not throw, on a board the catalog lost', async () => {
    const game = await openGame({ boardName: 'no_such_board' });

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });
});

describe('the seats and the owner', () => {
  it('counts an approved guest as a seat taken', async () => {
    const game = await openGame({ max_player: 2 });
    await ask(game._id, 'trundle', APPROVED);

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });

  it('counts a denied row as no seat', async () => {
    const game = await openGame({ max_player: 2 });
    await ask(game._id, 'trundle', DENIED);

    render(game._id);

    expect(screen.getByRole('button', { name: 'Ask to join' })).toBeEnabled();
  });

  it('draws nothing while the owner is offline', async () => {
    const game = await openGame();
    await Meteor.users.updateAsync('owner', { $set: { 'status.online': false } });

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });

  it('draws nothing on a game closed to requests', async () => {
    const game = await openGame({ joinRequestsClosed: true });

    const { container } = render(game._id);

    expect(container).toBeEmptyDOMElement();
  });
});

describe('the buttons', () => {
  it.each([
    ['Ask to join', 'requestJoin', null],
    ['Cancel request', 'cancelJoinRequest', PENDING],
    ['Give up seat', 'cancelJoinRequest', APPROVED],
  ])('%s calls %s for this game', async (label, method, status) => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openGame();
    if (status) await ask(game._id, 'me', status);
    render(game._id);

    await userEvent.click(screen.getByRole('button', { name: label }));

    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(method, { gameId: game._id });
  });

  it('shows a refusal as the server worded it, and turns the button on again', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'The game owner is offline.' });
    const game = await openGame();
    render(game._id);
    const button = screen.getByRole('button', { name: 'Ask to join' });

    await userEvent.click(button);

    await vi.waitFor(() => {
      expect(modalAlert).toHaveBeenCalledWith('The game owner is offline.');
      expect(button).toBeEnabled();
    });
  });

  // The server refuses the second of a double click, and that refusal would be a dialog.
  it.each([
    ['Ask to join', null],
    ['Cancel request', PENDING],
    ['Give up seat', APPROVED],
  ])(
    'keeps %s off while its call is on its way, and on again once it is back',
    async (label, status) => {
      let settle = () => {};
      const waiting = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const call = vi.spyOn(Meteor, 'callAsync').mockReturnValue(waiting);
      const game = await openGame();
      if (status) await ask(game._id, 'me', status);
      render(game._id);
      const button = screen.getByRole('button', { name: label });

      await userEvent.dblClick(button);

      await vi.waitFor(() => {
        expect(button).toBeDisabled();
        expect(button).toHaveClass('opacity-45', 'cursor-not-allowed');
      });
      expect(call).toHaveBeenCalledTimes(1);

      settle();
      await vi.waitFor(() => {
        expect(button).toBeEnabled();
        expect(button).toHaveClass('cursor-pointer');
      });
    }
  );
});
