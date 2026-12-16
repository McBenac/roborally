// @vitest-environment jsdom
// The ranking: one list at a time, picked by tab; the first three on a podium with their
// medals, and the rest in rows under it. Both lists share one collection, told apart by `type`.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatFullDate } from '../../client/helper/datehelper.ts';
import { Ranking } from '../../client/views/ranking/Ranking.tsx';
import { Highscores } from '../../collections/highscores.ts';
import { resetFakeCollections } from '../setup.js';

beforeEach(() => resetFakeCollections());
afterEach(cleanup);

/** One list's rows, best first. Inserted worst first, so the screen has to sort them. */
async function list(type: string, ...rows: [string, number][]) {
  for (const [i, [name, value]] of [...rows.entries()].reverse()) {
    await Highscores.insertAsync({ type, name, value, rank: i + 1 });
  }
}

/** An element's text, one word group per text node: "ann 9 wins 1". */
function words(element: Element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.trim();
    if (text) parts.push(text);
  }
  return parts.join(' ');
}

/** The podium's pictures in page order: the robots, or the awards on the steps. */
const pictures = (container: HTMLElement, robots: boolean) =>
  [...container.querySelectorAll('img')]
    .map((img) => img.getAttribute('src'))
    .filter((src) => src?.startsWith('/robots/') === robots);

const tab = (name: string) => screen.getByRole('tab', { name });
/** The podium's places, then the rows under it, each list read item by item. */
const lists = () =>
  screen.getAllByRole('list').map((ol) => within(ol).getAllByRole('listitem').map(words));

describe('Ranking', () => {
  it('opens on most wins: the first three on the podium, the rest in rows', async () => {
    await list('mostWon', ['ann', 9], ['bob', 5], ['cal', 3], ['dee', 2], ['eve', 1]);
    await list('mostPlayed', ['zed', 20]);

    render(<Ranking />);

    expect(tab('Most wins')).toHaveAttribute('aria-selected', 'true');
    expect(lists()).toEqual([
      ['ann 9 wins 1', 'bob 5 wins 2', 'cal 3 wins 3'],
      ['4 dee 2 wins', '5 eve 1 win'],
    ]);
    expect(screen.queryByText('zed')).not.toBeInTheDocument();
  });

  it('gives the first three their medal robots, and their steps a trophy and two medals', async () => {
    await list('mostWon', ['ann', 9], ['bob', 5], ['cal', 3]);

    const { container } = render(<Ranking />);

    const robots = pictures(container, true);
    expect(robots).toEqual([
      '/robots/plow/robot_0.svg',
      '/robots/plow/robot_4.svg',
      '/robots/plow/robot_7.svg',
    ]);
    // On the steps, in place of the rank's number: a trophy, then a medal in the place's color.
    expect(pictures(container, false)).toEqual([
      '/pieces/trophy.svg',
      '/pieces/medal-silver.svg',
      '/pieces/medal-bronze.svg',
    ]);
    for (const img of container.querySelectorAll('img')) {
      expect(img).toHaveAttribute('alt', '');
      expect(img).toHaveAttribute('draggable', 'false');
    }
    // The crown over the winner went when the trophy came.
    expect(container.querySelector('[data-icon="crown"]')).toBeNull();
  });

  it("draws each medal robot in its account's own shape, Plow with none or an unknown one", async () => {
    await Highscores.insertAsync({
      type: 'mostWon',
      name: 'ann',
      value: 9,
      rank: 1,
      robotShape: 'dart',
    });
    await Highscores.insertAsync({ type: 'mostWon', name: 'bob', value: 5, rank: 2 });
    await Highscores.insertAsync({
      type: 'mostWon',
      name: 'cal',
      value: 3,
      rank: 3,
      robotShape: 'tank',
    });

    const { container } = render(<Ranking />);

    // The medal sets the color, the account the shape.
    const robots = pictures(container, true);
    expect(robots).toEqual([
      '/robots/dart/robot_0.svg',
      '/robots/plow/robot_4.svg',
      '/robots/plow/robot_7.svg',
    ]);
  });

  it("draws the Black robot in the account's own shape before each name under the podium", async () => {
    await list('mostWon', ['ann', 9], ['bob', 5], ['cal', 3]);
    await Highscores.insertAsync({
      type: 'mostWon',
      name: 'dee',
      value: 2,
      rank: 4,
      robotShape: 'rover',
    });
    await Highscores.insertAsync({ type: 'mostWon', name: 'eve', value: 1, rank: 5 });
    await Highscores.insertAsync({
      type: 'mostWon',
      name: 'fay',
      value: 1,
      rank: 6,
      robotShape: 'tank',
    });

    render(<Ranking />);

    const rowRobot = (name: string) => screen.getByText(name).previousElementSibling;
    expect(rowRobot('dee')).toHaveAttribute('src', '/robots/rover/robot_3.svg');
    // Plow with no shape, and for one this release does not know.
    expect(rowRobot('eve')).toHaveAttribute('src', '/robots/plow/robot_3.svg');
    expect(rowRobot('fay')).toHaveAttribute('src', '/robots/plow/robot_3.svg');
    expect(rowRobot('dee')).toHaveAttribute('alt', '');
    expect(rowRobot('dee')).toHaveAttribute('draggable', 'false');
  });

  it("numbers a tie in the server's order, one medal each", async () => {
    await list('mostWon', ['ann', 5], ['bob', 5], ['cal', 3], ['dee', 3]);

    const { container } = render(<Ranking />);

    expect(lists()).toEqual([['ann 5 wins 1', 'bob 5 wins 2', 'cal 3 wins 3'], ['4 dee 3 wins']]);
    // The podium's three, then the row's own.
    const robots = pictures(container, true);
    expect(robots).toEqual([
      '/robots/plow/robot_0.svg',
      '/robots/plow/robot_4.svg',
      '/robots/plow/robot_7.svg',
      '/robots/plow/robot_3.svg',
    ]);
  });

  it("fills each row to its share of the leader's count", async () => {
    await list('mostWon', ['ann', 8], ['bob', 6], ['cal', 4], ['dee', 2]);

    render(<Ranking />);

    // `!`s: the name sits in a row, and every row has one share bar, hidden from a screen reader.
    const bar = screen.getByText('dee').closest('li')!.querySelector('[aria-hidden="true"]')!;
    expect(bar).toHaveStyle({ width: '25%' });
  });

  it('gives each count the date it was reached as its hover text, when known', async () => {
    const at = new Date(2026, 10, 10, 21, 26).getTime();
    for (const [rank, name, reachedAt] of [
      [1, 'ann', at],
      [2, 'bob', undefined],
      [3, 'cal', at],
      [4, 'dee', at],
    ] as const) {
      await Highscores.insertAsync({ type: 'mostWon', name, value: 5 - rank, rank, reachedAt });
    }

    render(<Ranking />);

    const count = (name: string) => screen.getByText(name).nextElementSibling;
    expect(count('ann')).toHaveAttribute('title', formatFullDate(at));
    expect(count('ann')).toHaveTextContent(/^4\s*wins$/);
    expect(count('bob')).not.toHaveAttribute('title');
    expect(count('dee')).toHaveAttribute('title', formatFullDate(at));
    expect(count('dee')).toHaveTextContent(/^1\s*win$/);
  });

  it('switches lists by tab, and the arrows move between the tabs', async () => {
    await list('mostWon', ['ann', 9]);
    await list('mostPlayed', ['zed', 20]);
    render(<Ranking />);

    fireEvent.click(tab('Most games'));

    expect(tab('Most games')).toHaveAttribute('aria-selected', 'true');
    expect(lists()).toEqual([['zed 20 games 1']]);

    fireEvent.keyDown(tab('Most games'), { key: 'ArrowRight' });

    expect(tab('Most wins')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Most wins')).toHaveFocus();
    expect(lists()).toEqual([['ann 9 wins 1']]);
  });

  it('leaves the empty steps bare when fewer than three have played', async () => {
    await list('mostWon', ['ann', 2]);

    render(<Ranking />);

    expect(lists()).toEqual([['ann 2 wins 1']]);
  });

  it('says so when a list is empty', () => {
    render(<Ranking />);

    expect(screen.getByText('Nobody has won a game yet.')).toBeVisible();
    fireEvent.click(tab('Most games'));
    expect(screen.getByText('Nobody has played a game yet.')).toBeVisible();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });
});
