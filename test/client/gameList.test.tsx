// @vitest-environment jsdom
// The lobby index. One collection split three ways, so what the rows say about a game and
// which list it lands in is the whole of it.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatFullDate } from '../../client/helper/datehelper.ts';
import { GameList } from '../../client/views/game/GameList.tsx';
import { insertGame } from '../helpers/fixtures.js';
import { resetFakeCollections } from '../setup.js';
import { renderAt } from '../helpers/router.tsx';

beforeEach(() => resetFakeCollections());
afterEach(cleanup);

/** The row titles under one heading, in the order they are rendered. */
function rows(heading: string) {
  const list = screen
    .getByRole('heading', { name: heading })
    .parentElement?.querySelector<HTMLElement>('ul');
  if (!list) return [];
  // The whole row is the link; its first span is the title, the second the meta text.
  return within(list)
    .getAllByRole('link')
    .map((row) => row.firstElementChild?.textContent);
}

describe('GameList', () => {
  it('splits games into open, active and ended, newest first', async () => {
    await insertGame({ name: 'open old', started: false, submitted: 1 });
    await insertGame({ name: 'open new', started: false, submitted: 2 });
    await insertGame({ name: 'running', started: true, submitted: 3 });
    await insertGame({ name: 'done first', started: true, winner: 'ann', stopped: 10 });
    await insertGame({ name: 'done last', started: true, winner: 'bob', stopped: 20 });

    renderAt(<GameList />);

    // `{winner: null}` is Mongo's "null or missing", so a game in progress counts as open.
    expect(rows('Open games')).toEqual(['open new', 'open old']);
    expect(rows('Active games')).toEqual(['running']);
    expect(rows('Finished games')).toEqual(['done last', 'done first']);
  });

  it('keeps a finished game out of the open and active lists', async () => {
    await insertGame({ name: 'done', started: true, winner: 'Nobody', stopped: 1 });

    renderAt(<GameList />);

    expect(rows('Open games')).toEqual([]);
    expect(rows('Active games')).toEqual([]);
    expect(rows('Finished games')).toEqual(['done']);
  });

  // The feed sends every game still open or running, so one created long ago is still
  // listed where it belongs, however many have been created since.
  it('lists an old running game under active games beside newer finished ones', async () => {
    await insertGame({ name: 'old running', started: true, submitted: 1 });
    for (let i = 0; i < 10; i++) {
      await insertGame({
        name: `done ${i}`,
        started: true,
        winner: 'ann',
        submitted: 100 + i,
        stopped: 200 + i,
      });
    }

    renderAt(<GameList />);

    expect(rows('Active games')).toEqual(['old running']);
  });

  // The feed's finished games grow by every game that ends while the list is open, so the
  // list keeps to the ten that ended last.
  it('lists only the ten most recently finished games', async () => {
    for (let i = 0; i < 11; i++) {
      await insertGame({ name: `done ${i}`, started: true, winner: 'ann', stopped: 100 + i });
    }

    renderAt(<GameList />);

    expect(rows('Finished games')).toEqual(Array.from({ length: 10 }, (_, i) => `done ${10 - i}`));
  });

  it('cuts two games that ended at the same time by id, whatever order they arrived in', async () => {
    for (let i = 0; i < 9; i++) {
      await insertGame({ name: `done ${i}`, started: true, winner: 'ann', stopped: 100 + i });
    }
    await insertGame({ _id: 'b', name: 'tie b', started: true, winner: 'ann', stopped: 50 });
    await insertGame({ _id: 'a', name: 'tie a', started: true, winner: 'ann', stopped: 50 });

    renderAt(<GameList />);

    expect(rows('Finished games').at(-1)).toBe('tie a');
  });

  it('dates an open game and names the winner of a finished one', async () => {
    const submitted = Date.now() - 5 * 60_000;
    await insertGame({ name: 'open', started: false, submitted });
    await insertGame({
      name: 'done',
      started: true,
      winner: 'ann',
      stopped: Date.now() - 3 * 3_600_000,
    });

    renderAt(<GameList />);

    const created = screen.getByText('5 minutes ago');
    expect(created.parentElement).toHaveTextContent('created 5 minutes ago');
    expect(created).toHaveAttribute('title', formatFullDate(submitted));
    expect(screen.getByText('3 hours ago').parentElement).toHaveTextContent(
      'won by ann 3 hours ago'
    );
  });

  it('links every row to the game’s own page', async () => {
    // The fixture reads the document straight back, so there is always one.
    const game = (await insertGame({ name: 'open', started: false, submitted: 1 }))!;

    renderAt(<GameList />);

    // The row's accessible name is the title with the meta text run on after it.
    expect(screen.getByRole('link', { name: /^open/ })).toHaveAttribute(
      'href',
      `/games/${game._id}`
    );
  });

  describe('the timed rounds tag', () => {
    // Inside the title, the row's first span; the meta text's <time> carries a title too.
    const tag = (name: string) =>
      screen
        .getByRole('link', { name: new RegExp(`^${name}`) })
        .firstElementChild?.querySelector('[title]');

    it.each([30, 60, 90])('marks an open %i-second game beside its name', async (seconds) => {
      await insertGame({
        name: 'open',
        started: false,
        submitted: 1,
        timedRounds: true,
        roundSeconds: seconds,
      });

      renderAt(<GameList />);

      expect(tag('open')).toHaveTextContent(`${seconds}s`);
      expect(tag('open')).toHaveAttribute('title', `${seconds}-second rounds`);
      // Read out in words, where the visible "60s" would be read as a decade.
      expect(screen.getByRole('link', { name: /^open/ })).toHaveAccessibleName(
        expect.stringContaining(`open${seconds}-second rounds`)
      );
    });

    it('marks an active game too', async () => {
      await insertGame({
        name: 'running',
        started: true,
        submitted: 1,
        timedRounds: true,
        roundSeconds: 60,
      });

      renderAt(<GameList />);

      expect(tag('running')).toHaveTextContent('60s');
    });

    it('leaves an untimed game and a finished timed game unmarked', async () => {
      await insertGame({
        name: 'plain',
        started: false,
        submitted: 1,
        timedRounds: false,
        roundSeconds: 60,
      });
      await insertGame({
        name: 'done',
        started: true,
        winner: 'ann',
        stopped: 1,
        timedRounds: true,
        roundSeconds: 60,
      });

      renderAt(<GameList />);

      expect(tag('plain')).toBeNull();
      expect(tag('done')).toBeNull();
    });
  });

  it('says so under each heading when there is nothing to list', () => {
    renderAt(<GameList />);

    expect(screen.getByText('No open games at the moment, create one.')).toBeVisible();
    expect(screen.getByText('No active games at the moment.')).toBeVisible();
  });
});
