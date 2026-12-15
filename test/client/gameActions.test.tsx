// @vitest-environment jsdom
// The lobby's action panel, and with it the two redirects off the page — the piece the
// Blaze template drove from an `onCreated` autorun with a `gameLoaded` latch. modalDialogs
// is mocked so the handlers' own decisions are what gets asserted.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { GameActions } from '../../client/views/game/GameActions.tsx';
import { modalAlert, modalConfirm } from '../../client/helper/modalDialogs.ts';
import { Games } from '../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { navigations_, renderAt, resetRouter, setRoute } from '../helpers/router.tsx';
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
  // A `Meteor.callAsync` spy left standing would answer the next test's method calls —
  // harmless while the handlers were never reached, load-bearing now that one test asserts
  // a method was called and another asserts it was not.
  vi.restoreAllMocks();
});

/** A lobby the caller is looking at, routed the way FlowRouter would have it. */
async function openLobby({ ownerId = 'me', seated = false, started = false, max_player = 8 } = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({
    userId: ownerId,
    author: ownerId,
    started,
    min_player: 2,
    max_player,
  }))!;
  if (seated) await insertPlayer(game._id, { userId: 'me', name: 'me' });
  setRoute(`/games/${game._id}`);
  return game;
}

describe('GameActions', () => {
  it('names the owner over an eyebrow, in one heading', async () => {
    await openLobby({ ownerId: 'them' });

    renderAt(<GameActions />);

    // The browser journey matches an h2 carrying both halves.
    const heading = screen.getByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('Game owner');
    expect(heading).toHaveTextContent('them');
    // The eyebrow comes first in the markup, so the heading reads in that order, and the
    // reversed column draws it under the name.
    expect(heading.firstElementChild).toHaveTextContent('Game owner');
    expect(heading).toHaveClass('flex-col-reverse');
  });

  it('offers a seat to a stranger and not to somebody already seated', async () => {
    const game = await openLobby({ ownerId: 'them' });
    const { rerender } = renderAt(<GameActions />);
    expect(screen.getByRole('link', { name: 'Join game' })).toBeVisible();

    await insertPlayer(game._id, { userId: 'me', name: 'me' });
    rerender(<GameActions />);

    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();
  });

  it("closes the game to newcomers at the board's own maximum, not a fixed eight", async () => {
    // A 12-player board still seats a ninth player; the gate used to be a hardcoded 8.
    const big = await openLobby({ ownerId: 'them', max_player: 12 });
    for (let i = 0; i < 8; i++) await insertPlayer(big._id, { userId: `p${i}` });
    const { rerender } = renderAt(<GameActions />);
    expect(screen.getByRole('link', { name: 'Join game' })).toBeVisible();

    const full = await openLobby({ ownerId: 'them', max_player: 4 });
    for (let i = 0; i < 4; i++) await insertPlayer(full._id, { userId: `q${i}` });
    rerender(<GameActions />);

    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();
  });

  it('tells a stranger at a full lobby to wait, on a button that is off', async () => {
    const game = await openLobby({ ownerId: 'them', max_player: 2 });
    await insertPlayer(game._id, { userId: 'p0' });
    const { rerender } = renderAt(<GameActions />);
    expect(screen.queryByRole('button', { name: 'Waiting for seat' })).not.toBeInTheDocument();

    await insertPlayer(game._id, { userId: 'p1' });
    rerender(<GameActions />);

    const button = screen.getByRole('button', { name: 'Waiting for seat' });
    expect(button).toBeDisabled();
    expect(button).toHaveClass('cursor-not-allowed', 'opacity-45');
    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();
  });

  it('does not tell a seated player at a full lobby to wait', async () => {
    const game = await openLobby({ ownerId: 'them', seated: true, max_player: 2 });
    await insertPlayer(game._id, { userId: 'p0' });

    renderAt(<GameActions />);

    expect(screen.queryByRole('button', { name: 'Waiting for seat' })).not.toBeInTheDocument();
  });

  // `joinGame` refuses a user the owner removed, and the reader is told nothing.
  it('offers a removed reader neither a seat nor a wait', async () => {
    const game = await openLobby({ ownerId: 'them', max_player: 2 });
    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'me'),
      gameId: game._id,
      userId: 'me',
      name: 'me',
      status: JOIN_REQUEST_STATUS.DISMISSED,
      askedAt: 1,
      answeredAt: 1,
    });
    const { rerender } = renderAt(<GameActions />);
    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();

    for (const userId of ['p0', 'p1']) await insertPlayer(game._id, { userId });
    rerender(<GameActions />);

    expect(screen.queryByRole('button', { name: 'Waiting for seat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  // A removed reader's row comes with `joinRequests`; until it is in, nobody is offered anything.
  it('offers neither a seat nor a wait until the join requests are in', async () => {
    const game = await openLobby({ ownerId: 'them', max_player: 2 });
    setSubscriptionsLoading(true);
    const { rerender } = renderAt(<GameActions />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('them');
    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();

    for (const userId of ['p0', 'p1']) await insertPlayer(game._id, { userId });
    rerender(<GameActions />);
    expect(screen.queryByRole('button', { name: 'Waiting for seat' })).not.toBeInTheDocument();

    setSubscriptionsLoading(false);
    rerender(<GameActions />);
    expect(screen.getByRole('button', { name: 'Waiting for seat' })).toBeDisabled();
  });

  it('offers the seat once the join requests are in', async () => {
    await openLobby({ ownerId: 'them' });
    setSubscriptionsLoading(true);
    const { rerender } = renderAt(<GameActions />);
    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();

    setSubscriptionsLoading(false);
    rerender(<GameActions />);

    expect(screen.getByRole('link', { name: 'Join game' })).toBeVisible();
  });

  // Only the reader's own row in this game shuts the door.
  it("still offers the seat beside somebody else's removal", async () => {
    const game = await openLobby({ ownerId: 'them' });
    const other = (await insertGame({ started: false }))!;
    for (const [gameId, userId] of [
      [game._id, 'you'],
      [other._id, 'me'],
    ]) {
      await JoinRequests.insertAsync({
        _id: joinRequestId(gameId, userId),
        gameId,
        userId,
        name: userId,
        status: JOIN_REQUEST_STATUS.DISMISSED,
        askedAt: 1,
        answeredAt: 1,
      });
    }

    renderAt(<GameActions />);

    expect(screen.getByRole('link', { name: 'Join game' })).toBeVisible();
  });

  it('offers no seat once the game has started', async () => {
    const game = await openLobby({ ownerId: 'them', started: true, max_player: 1 });
    await insertPlayer(game._id, { userId: 'p0' });

    renderAt(<GameActions />);

    expect(screen.queryByRole('link', { name: 'Join game' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Waiting for seat' })).not.toBeInTheDocument();
  });

  it.each([
    ['the owner', { ownerId: 'me', seated: true }, 'Cancel game', ['Give up seat', 'Join game']],
    [
      'a seated player',
      { ownerId: 'them', seated: true },
      'Give up seat',
      ['Cancel game', 'Join game'],
    ],
    ['an onlooker', { ownerId: 'them' }, 'Join game', ['Cancel game', 'Give up seat']],
  ])('shows %s exactly one action', async (_who, lobby, shown, hidden) => {
    await openLobby(lobby);

    renderAt(<GameActions />);

    expect(screen.getByRole('link', { name: shown })).toBeVisible();
    for (const name of hidden) {
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
    }
  });

  it('lets only the owner start, and only with somebody seated', async () => {
    await openLobby({ ownerId: 'me' });
    const { rerender } = renderAt(<GameActions />);
    expect(screen.queryByRole('link', { name: 'Start game' })).not.toBeInTheDocument();

    const game = await openLobby({ ownerId: 'me', seated: true });
    rerender(<GameActions />);
    expect(screen.getByRole('link', { name: 'Start game' })).toHaveClass('start');

    await Games.updateAsync(game._id, { $set: { userId: 'them' } });
    rerender(<GameActions />);
    expect(screen.queryByRole('link', { name: 'Start game' })).not.toBeInTheDocument();
  });

  it.each([
    ['Join game', 'joinGame'],
    ['Give up seat', 'leaveGame'],
    ['Start game', 'startGame'],
  ])('sends %s to the server', async (label, method) => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    // Join goes to somebody with no seat, Leave to a seated player who is not the owner,
    // Start to the seated owner.
    const owned = label === 'Start game';
    const game = await openLobby({ ownerId: owned ? 'me' : 'them', seated: label !== 'Join game' });

    renderAt(<GameActions />);
    await userEvent.click(screen.getByRole('link', { name: label }));

    expect(call).toHaveBeenCalledWith(method, { gameId: game._id });
  });

  it('surfaces a rejected start to the player', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'Too many players.' });
    await openLobby({ ownerId: 'me', seated: true });

    renderAt(<GameActions />);
    await userEvent.click(screen.getByRole('link', { name: 'Start game' }));

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith('Too many players.'));
  });

  it('sends the cancel to the server after confirmation and returns to the list', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ ownerId: 'me' });

    renderAt(<GameActions />);
    await userEvent.click(screen.getByRole('link', { name: 'Cancel game' }));

    expect(modalConfirm).toHaveBeenCalledWith('Remove this game?');
    await vi.waitFor(() => expect(navigations_()).toEqual(['/']));
    // A method now, not the client-side `Games.remove` the app's last allow rule permitted;
    // what it takes with it is pinned in test/server/methods.test.js.
    expect(call).toHaveBeenCalledWith('cancelGame', { gameId: game._id });
    // The owner asked for this, so the effect's "cancelled under you" alert must not fire.
    expect(modalAlert).not.toHaveBeenCalled();
  });

  it('keeps the game when the confirmation is declined', async () => {
    vi.mocked(modalConfirm).mockResolvedValueOnce(false);
    const game = await openLobby({ ownerId: 'me' });

    renderAt(<GameActions />);
    await userEvent.click(screen.getByRole('link', { name: 'Cancel game' }));

    await vi.waitFor(() => expect(modalConfirm).toHaveBeenCalled());
    expect(await Games.findOneAsync(game._id)).toBeDefined();
    expect(navigations_()).toEqual([]);
  });

  it('returns to the list with a notice when the game is cancelled under the reader', async () => {
    const game = await openLobby({ ownerId: 'them' });
    const { rerender } = renderAt(<GameActions />);
    expect(navigations_()).toEqual([]);

    await Games.removeAsync(game._id);
    rerender(<GameActions />);

    await vi.waitFor(() => expect(navigations_()).toEqual(['/']));
    expect(modalAlert).toHaveBeenCalledWith('The game was canceled.');
  });

  it('waits for the subscription before deciding a game is gone', async () => {
    setSubscriptionsLoading(true);
    setRoute('/games/not-here-yet');

    renderAt(<GameActions />);

    expect(navigations_()).toEqual([]);
    expect(modalAlert).not.toHaveBeenCalled();
  });

  // The page draws its 404 for such an id; this panel used to send the reader to the list.
  it('goes nowhere and says nothing when the id names no game', async () => {
    setRoute('/games/never-existed');

    const { container } = renderAt(<GameActions />);

    expect(container).toBeEmptyDOMElement();
    expect(navigations_()).toEqual([]);
    expect(modalAlert).not.toHaveBeenCalled();
  });
});
