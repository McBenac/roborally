// @vitest-environment jsdom
// The feed a game page stands on: the ten newest games as every page gets them, and one
// more feed, by id, only for a game those ten did not bring. Out here every game is in the
// one fake collection, so "in the ten" is "in the collection", and what is pinned is the
// answer and which feeds were asked for. That an older game really arrives is the browser's.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useGameFeed } from '../../client/views/game/useGameFeed.ts';
import { Games } from '../../collections/games.ts';
import { insertGame } from '../helpers/fixtures.js';
import { resetFakeCollections } from '../setup.js';
import {
  resetSubscriptions,
  setSubscriptionsLoading,
  subscriptions_,
} from '../stubs/react-meteor-data.js';

beforeEach(() => {
  resetFakeCollections();
  resetSubscriptions();
  setSubscriptionsLoading(false);
});
afterEach(cleanup);

function Probe({ gameId }: { gameId?: string }) {
  return <output>{useGameFeed(gameId)}</output>;
}
const feed = () => screen.getByRole('status').textContent;
const askedFor = (name: string) => subscriptions_().filter(([asked]) => asked === name);

describe('useGameFeed', () => {
  it('finds a game the ten newest brought, and asks for nothing more', async () => {
    const game = (await insertGame())!;

    render(<Probe gameId={game._id} />);

    expect(feed()).toBe('found');
    expect(askedFor('games')).not.toEqual([]);
    expect(askedFor('game')).toEqual([]);
  });

  it('waits for the ten newest before it asks for the game by id', () => {
    setSubscriptionsLoading(true);

    render(<Probe gameId="not-here-yet" />);

    expect(feed()).toBe('loading');
    expect(askedFor('game')).toEqual([]);
  });

  it('asks for a game the ten did not bring by its id, and waits for that too', () => {
    setSubscriptionsLoading(true);
    const { rerender } = render(<Probe gameId="older" />);
    // The ten are in, without it; the stub has one flag, so the by-id feed reads as in too.
    setSubscriptionsLoading(false);
    rerender(<Probe gameId="older" />);

    expect(askedFor('game')).toContainEqual(['game', 'older']);
  });

  it('is missing when neither feed has the game', () => {
    render(<Probe gameId="no-such-game" />);

    expect(feed()).toBe('missing');
    expect(askedFor('game')).toContainEqual(['game', 'no-such-game']);
  });

  it('is missing with no id at all, and asks for no game', () => {
    render(<Probe />);

    expect(feed()).toBe('missing');
    expect(askedFor('game')).toEqual([]);
  });

  // The by-id feed is what holds an older game in the collection, so it is never dropped.
  it('finds the game the by-id feed brings, and keeps that feed', async () => {
    const { rerender } = render(<Probe gameId="older" />);
    expect(feed()).toBe('missing');

    await insertGame({ _id: 'older' });
    resetSubscriptions();
    rerender(<Probe gameId="older" />);

    expect(feed()).toBe('found');
    expect(askedFor('game')).toContainEqual(['game', 'older']);
  });

  it('is gone, not missing, when a game that was here is removed', async () => {
    const game = (await insertGame())!;
    const { rerender } = render(<Probe gameId={game._id} />);
    expect(feed()).toBe('found');

    await Games.removeAsync(game._id);
    rerender(<Probe gameId={game._id} />);

    expect(feed()).toBe('gone');
    // Asked by id first: a game that only left the ten newest is still a game.
    expect(askedFor('game')).toContainEqual(['game', game._id]);
  });

  it('holds a game that left the ten on loading until the by-id feed answers', async () => {
    const game = (await insertGame())!;
    const { rerender } = render(<Probe gameId={game._id} />);

    await Games.removeAsync(game._id);
    setSubscriptionsLoading(true);
    rerender(<Probe gameId={game._id} />);

    expect(feed()).toBe('loading');
  });

  it('starts clean for another id: one game seen does not make the next one gone', async () => {
    const game = (await insertGame())!;
    const { rerender } = render(<Probe gameId={game._id} />);
    expect(feed()).toBe('found');

    rerender(<Probe gameId="no-such-game" />);

    expect(feed()).toBe('missing');
  });
});
