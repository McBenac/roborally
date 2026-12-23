// @vitest-environment jsdom
// The route table and the five pages: which components each page puts in which column,
// the two started-game redirects, the loading state and the unknown-id bounces that the
// FlowRouter actions used to own. Mounted through the real route table in a memory router,
// so a test drives a URL and reads the page that comes out.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { routes } from '../../client/views/router.tsx';
import { Games } from '../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../collections/joinRequests.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, logout, resetFakeCollections } from '../setup.js';
import { setSubscriptionsLoading } from '../stubs/react-meteor-data.js';

beforeEach(async () => {
  resetFakeCollections();
  setSubscriptionsLoading(false);
  // The chat scrolls its message list on mount; jsdom has no scrollTo.
  Element.prototype.scrollTo = () => {};
  await loginAs('me');
});
afterEach(cleanup);

function open(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

// The stubbed hooks read once, so a test that changes a collection re-renders the page itself.
const refresh = (router: ReturnType<typeof open>) => act(() => router.revalidate());
const notFound = () => screen.queryByRole('heading', { name: 'Off the board' });

const headings = () => screen.getAllByRole('heading').map((h) => h.textContent);
const rightPanel = () => document.querySelector('.right-panel')!;
const panels = () => document.querySelectorAll('.panel');

describe('the pages', () => {
  it('/ is the game lists, with the create form and the chat on the right', () => {
    open('/');

    expect(headings()).toEqual(
      expect.arrayContaining([
        'Open games',
        'Active games',
        'Finished games',
        'Create game',
        'Chat',
      ])
    );
    expect(rightPanel()).toContainElement(screen.getByRole('heading', { name: 'Create game' }));
    expect(rightPanel()).toContainElement(screen.getByRole('heading', { name: 'Chat' }));
    expect(panels()).toHaveLength(3);
  });

  it('/ranking is the ranking, a tab per list, with the chat on the right', () => {
    open('/ranking');

    expect(screen.getByRole('heading', { name: 'Ranking' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Most wins' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Most games' })).toBeVisible();
    expect(rightPanel()).toContainElement(screen.getByRole('heading', { name: 'Chat' }));
    expect(panels()).toHaveLength(2);
  });

  describe('/games/:id', () => {
    it('is the lobby: the board and the options on the left; actions, players and chat on the right', async () => {
      const game = (await insertGame({ started: false, userId: 'them', author: 'them' }))!;
      await insertPlayer(game._id, { userId: 'them', name: 'them' });

      open(`/games/${game._id}`);

      for (const name of ['Board', 'Game options', 'Player options']) {
        expect(rightPanel()).not.toContainElement(screen.getByRole('heading', { name }));
      }
      // The two option panels under the board, side by side in one row.
      const order = headings();
      expect(order.indexOf('Game options')).toBeGreaterThan(order.indexOf('Board'));
      const gameOptions = screen.getByRole('heading', { name: 'Game options' }).closest('.panel');
      const playerOptions = screen
        .getByRole('heading', { name: 'Player options' })
        .closest('.panel');
      expect(gameOptions?.parentElement).toHaveClass('grid', 'grid-cols-2');
      expect(playerOptions?.previousElementSibling).toBe(gameOptions);
      expect(rightPanel()).toContainElement(screen.getByRole('heading', { level: 2 }));
      for (const name of ['Players', 'Chat']) {
        expect(rightPanel()).toContainElement(screen.getByRole('heading', { name }));
      }
      // The chat last, where every page keeps it.
      expect(order.indexOf('Chat')).toBeGreaterThan(order.indexOf('Players'));
      // Board, the two options; actions, players, chat.
      expect(panels()).toHaveLength(6);
    });

    // The browser journey clicks these by name, and Playwright matches a name as a substring
    // whatever its case: beside the seat numbers, each must still be the only one.
    it("gives the owner's three radio groups no radio name the journey could mistake", async () => {
      const game = (await insertGame({ started: false, userId: 'me', author: 'me' }))!;
      await insertPlayer(game._id, { userId: 'me', name: 'me' });

      open(`/games/${game._id}`);

      expect(screen.getAllByRole('radiogroup', { name: /timed rounds/i })).toHaveLength(1);
      expect(screen.getAllByRole('radio', { name: /60s/i })).toHaveLength(1);
      expect(screen.getAllByRole('radio', { name: /off/i })).toHaveLength(1);
      // Timed rounds, Max players, and the robots: "Player profile" and the four shapes.
      expect(screen.getAllByRole('radio')).toHaveLength(5 + 8 + 5);
    });

    it('redirects to the board, replacing the entry, once the game has started', async () => {
      const game = (await insertGame({ started: true }))!;

      const router = open(`/games/${game._id}`);

      expect(router.state.location.pathname).toBe(`/board/${game._id}`);
      // One history entry, so the back button does not bounce forward again.
      expect(router.state.historyAction).toBe('REPLACE');
    });
  });

  describe('/select/:id', () => {
    it('is board select alone, with no right column', async () => {
      const game = (await insertGame({ started: false, userId: 'me' }))!;

      open(`/select/${game._id}`);

      expect(screen.getByRole('heading', { name: 'Select board' })).toBeVisible();
      expect(screen.getByRole('tablist')).toBeVisible();
      expect(document.querySelector('.right-panel')).toBeNull();
      for (const name of ['Players', 'Game options']) {
        expect(screen.queryByRole('heading', { name })).toBeNull();
      }
      expect(panels()).toHaveLength(1);
    });

    it('holds the page on Loading while the subscriptions are in flight', async () => {
      const game = (await insertGame({ started: false }))!;
      setSubscriptionsLoading(true);

      open(`/select/${game._id}`);

      expect(screen.getByText('Loading...')).toBeVisible();
      expect(screen.queryByRole('tablist')).toBeNull();
    });

    it('is the not-found page for an id that names no game', () => {
      const router = open('/select/no-such-game');

      expect(router.state.location.pathname).toBe('/select/no-such-game');
      expect(notFound()).toBeVisible();
    });

    it('sends a game removed under the reader home, replacing the entry', async () => {
      const game = (await insertGame({ started: false, userId: 'me' }))!;
      const router = open(`/select/${game._id}`);
      expect(screen.getByRole('tablist')).toBeVisible();

      await Games.removeAsync(game._id);
      await refresh(router);

      expect(router.state.location.pathname).toBe('/');
      expect(router.state.historyAction).toBe('REPLACE');
      expect(notFound()).toBeNull();
    });

    it('redirects to the board once the game has started', async () => {
      const game = (await insertGame({ started: true }))!;

      const router = open(`/select/${game._id}`);

      expect(router.state.location.pathname).toBe(`/board/${game._id}`);
    });

    // Only the owner can choose; the link is the owner's alone, but the address is not.
    it('sends a player who is not the owner to the lobby, replacing the entry', async () => {
      const game = (await insertGame({ started: false, userId: 'them', author: 'them' }))!;
      await insertPlayer(game._id, { userId: 'them', name: 'them' });
      await insertPlayer(game._id, { userId: 'me', name: 'me' });

      const router = open(`/select/${game._id}`);

      expect(router.state.location.pathname).toBe(`/games/${game._id}`);
      expect(router.state.historyAction).toBe('REPLACE');
      expect(screen.queryByRole('heading', { name: 'Select board' })).toBeNull();
    });
  });

  it('/board/:id is the board on the left, the card panel and chat on the right', async () => {
    const game = (await insertGame({ started: true }))!;
    await insertPlayer(game._id, { userId: 'me', name: 'me', robotId: '0', start: { x: 1, y: 2 } });

    open(`/board/${game._id}`);

    expect(document.getElementById('board')).not.toBeNull();
    expect(document.querySelector('.panel-tight')).toContainElement(
      document.getElementById('board')
    );
    expect(rightPanel()).toContainElement(screen.getByRole('heading', { name: 'Program cards' }));
    expect(rightPanel()).toContainElement(screen.getByRole('heading', { name: 'Chat' }));
    expect(panels()).toHaveLength(3);
  });

  // A shared or saved board address, opened before the owner starts: the robots have no
  // start point yet, and the lobby is where the game is.
  it('/board/:id sends a game that has not started to its lobby, replacing the entry', async () => {
    const game = (await insertGame({ started: false, userId: 'them', author: 'them' }))!;
    await insertPlayer(game._id, { userId: 'them', name: 'them' });
    await insertPlayer(game._id, { userId: 'me', name: 'me' });

    const router = open(`/board/${game._id}`);

    expect(router.state.location.pathname).toBe(`/games/${game._id}`);
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('/board/:id draws the board when a robot has no start point, with no marker for it', async () => {
    const game = (await insertGame({ started: true }))!;
    await insertPlayer(game._id, { userId: 'me', name: 'me', robotId: '0', start: { x: 1, y: 2 } });
    await insertPlayer(game._id, { userId: 'late', name: 'late' });

    open(`/board/${game._id}`);

    expect(document.getElementById('board')).not.toBeNull();
    expect(document.querySelectorAll('#board .marker')).toHaveLength(1);
  });

  it("/board/:id puts the owner's join requests in a panel of their own above the card panel", async () => {
    const game = (await insertGame({ started: true, userId: 'me', author: 'me' }))!;
    await insertPlayer(game._id, { userId: 'me', name: 'me', robotId: '0', start: { x: 1, y: 2 } });
    await JoinRequests.insertAsync({
      _id: joinRequestId(game._id, 'trundle'),
      gameId: game._id,
      userId: 'trundle',
      name: 'trundle',
      status: JOIN_REQUEST_STATUS.PENDING,
      askedAt: 1000,
      answeredAt: null,
    });

    open(`/board/${game._id}`);

    const [strip, cards] = rightPanel().querySelectorAll(':scope > .panel');
    expect(strip).toHaveTextContent('Join requests · 1');
    expect(cards).toContainElement(screen.getByRole('heading', { name: 'Program cards' }));
    expect(panels()).toHaveLength(4);
  });

  describe("/board/:id and an onlooker's box", () => {
    /** A running game whose owner is seated and online, and the caller watching it. */
    async function watched() {
      await loginAs('owner');
      const game = (await insertGame({ started: true, userId: 'owner', author: 'owner' }))!;
      await insertPlayer(game._id, {
        userId: 'owner',
        name: 'owner',
        robotId: '0',
        start: { x: 1, y: 2 },
      });
      await loginAs('me');
      return game;
    }

    it('offers the seat on the card panel, in no panel of its own', async () => {
      const game = await watched();

      open(`/board/${game._id}`);

      const cards = screen.getByRole('heading', { name: 'Players thinking' }).closest('.panel');
      expect(cards).toContainElement(screen.getByRole('button', { name: 'Ask to join' }));
      expect(panels()).toHaveLength(3);
    });

    // Until the players arrive, a seated player has no row either.
    it('holds it back while the subscriptions are in flight', async () => {
      const game = await watched();
      setSubscriptionsLoading(true);

      open(`/board/${game._id}`);

      expect(screen.getByRole('heading', { name: 'Players thinking' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Ask to join' })).toBeNull();
    });
  });

  // A game everyone left is removed, and whoever still watches its board goes to the list.
  it('/board/:id sends a game removed under the reader to the list, replacing the entry', async () => {
    const game = (await insertGame({ userId: 'them' }))!;
    const router = open(`/board/${game._id}`);
    expect(document.getElementById('board')).not.toBeNull();

    await Games.removeAsync(game._id);
    await refresh(router);

    expect(router.state.location.pathname).toBe('/');
    expect(router.state.historyAction).toBe('REPLACE');
    expect(notFound()).toBeNull();
  });

  // A typed or stale address: no game by that id in the ten newest, and none by the id.
  it.each(['/games/no-such-game', '/select/no-such-game', '/board/no-such-game'])(
    '%s is the not-found page, at its own address',
    (path) => {
      const router = open(path);

      expect(router.state.location.pathname).toBe(path);
      expect(screen.getByText('404')).toBeVisible();
      expect(notFound()).toBeVisible();
      expect(screen.getByRole('link', { name: 'Back to the games' })).toHaveAttribute('href', '/');
      expect(panels()).toHaveLength(1);
    }
  );

  it.each(['/games/not-here-yet', '/select/not-here-yet', '/board/not-here-yet'])(
    '%s is not the not-found page while a feed could still bring the game',
    (path) => {
      setSubscriptionsLoading(true);

      const router = open(path);

      expect(router.state.location.pathname).toBe(path);
      expect(notFound()).toBeNull();
    }
  );

  it('/board/:id holds the board on Loading while the subscriptions are in flight', () => {
    setSubscriptionsLoading(true);

    const router = open('/board/not-here-yet');

    expect(router.state.location.pathname).toBe('/board/not-here-yet');
    expect(screen.getByText('Loading...')).toBeVisible();
  });

  describe('an address the route table does not know', () => {
    it('is the not-found page, in the layout, with a way back to the games', () => {
      const router = open('/nowhere');

      expect(router.state.location.pathname).toBe('/nowhere');
      expect(screen.getByText('404')).toBeVisible();
      expect(screen.getByRole('heading', { name: 'Off the board' })).toBeVisible();
      expect(screen.getByRole('link', { name: 'Back to the games' })).toHaveAttribute('href', '/');
      expect(screen.getByRole('link', { name: 'Games' })).toBeVisible();
      expect(panels()).toHaveLength(1);
    });

    it('is the same page under /admin, with no admin strip', () => {
      open('/admin/gamex');

      expect(screen.getByRole('heading', { name: 'Off the board' })).toBeVisible();
      expect(screen.queryByRole('navigation', { name: 'Admin screens' })).toBeNull();
    });

    it('draws a robot of any shape and color in the pit', () => {
      open('/nowhere');

      // Inside the panel: the footer's users pill draws robots of its own.
      expect(document.querySelector('.panel img[src^="/robots/"]')!.getAttribute('src')).toMatch(
        /^\/robots\/(plow|dart|drop|rover)\/robot_[0-7]\.svg$/
      );
    });

    it('is the bare words for a visitor: no landing card, no robot, no way into the game', () => {
      logout();

      open('/admin/gamex');

      expect(headings()).toEqual(['404 Not Found']);
      expect(document.querySelector('.panel img')).toBeNull();
      expect(document.querySelector('.panel a')).toBeNull();
      expect(panels()).toHaveLength(1);
    });
  });

  it('shows the landing card on every route it knows for a visitor', async () => {
    const game = (await insertGame({ started: true }))!;
    logout();

    open(`/board/${game._id}`);

    expect(screen.getByRole('heading', { level: 2, name: 'roborally' })).toBeVisible();
    expect(document.getElementById('board')).toBeNull();
  });
});
