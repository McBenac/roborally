// @vitest-environment jsdom
// The board preview. Its `id` is contract: the board-select click handler and the browser
// journey both read the chosen board's name off it.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Thumbnail } from '../../client/views/board/Thumbnail.tsx';
import { BoardBox } from '../../both/board_box.ts';
import { loginAs, resetFakeCollections } from '../setup.js';

beforeEach(async () => {
  resetFakeCollections();
  await loginAs('me');
});
afterEach(cleanup);

const defaultBoard = () => BoardBox.getBoard('default');

describe('Thumbnail', () => {
  it('names the board on the element the click handler reads', () => {
    const { container } = render(<Thumbnail board={defaultBoard()} />);

    const preview = container.querySelector('.board-thumbnail');
    expect(preview).toHaveAttribute('id', 'default');
  });

  // One number sizes the box and the tiles drawn in it, so the two cannot disagree.
  it.each([
    [undefined, 20],
    [32, 32],
  ])('sizes the box and the tiles from one tile size (%s → %i px)', (tileSize, px) => {
    const board = defaultBoard();

    const { container } = render(<Thumbnail board={board} tileSize={tileSize} />);

    const preview = container.querySelector<HTMLElement>('.board-thumbnail');
    expect(preview).toHaveStyle({
      width: `${board.width * px}px`,
      height: `${board.height * px}px`,
    });
    expect(preview?.style.getPropertyValue('--tile-size')).toBe(`${px}px`);
  });

  // The lobby's: whole pixels, so no seam shows between two tiles.
  it('caps the tile at the width of its container when it has to fit', () => {
    const board = defaultBoard();

    const { container } = render(<Thumbnail board={board} tileSize={32} fit />);

    const preview = container.querySelector<HTMLElement>('.board-thumbnail');
    expect(preview?.style.getPropertyValue('--tile-size')).toBe(
      `min(32px, round(down, 100cqw / ${board.width}, 1px))`
    );
  });

  it('shows the title and the two captions', () => {
    const board = defaultBoard();

    render(<Thumbnail board={board} />);

    expect(screen.getByRole('heading', { name: board.title })).toBeInTheDocument();
    expect(screen.getByText(`Flags: ${board.checkpoints.length}`)).toBeVisible();
    expect(screen.queryByText(/Players:/)).not.toBeInTheDocument();
    expect(screen.getByText(`Length: ${board.length}`)).toBeVisible();
  });

  it('leaves the title out for a caller that names the board itself', () => {
    render(<Thumbnail board={defaultBoard()} showTitle={false} />);

    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByText('Length: short')).toBeVisible();
  });

  it('carries the caller’s extra class, and only its own two without one', () => {
    const { container, rerender } = render(<Thumbnail board={defaultBoard()} />);
    expect(container.querySelector('.board-thumbnail')).toHaveAttribute(
      'class',
      'pointer board-thumbnail'
    );

    rerender(<Thumbnail board={defaultBoard()} extraClass="selected" />);
    expect(container.querySelector('.board-thumbnail')).toHaveClass('selected');
  });

  it('draws the board’s tiles, with a start square for every seat', () => {
    const board = defaultBoard();

    const { container } = render(<Thumbnail board={board} />);

    expect(container.querySelectorAll('span.tile')).toHaveLength(board.width * board.height);
    expect(container.querySelectorAll('img[src="/pieces/start.svg"]')).toHaveLength(
      board.max_player
    );
  });

  it('draws nothing while the game document is missing', () => {
    const { container } = render(<Thumbnail board={undefined} />);

    expect(container).toBeEmptyDOMElement();
  });
});
