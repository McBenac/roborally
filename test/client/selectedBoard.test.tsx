// @vitest-environment jsdom
// The lobby's board panel. It wraps the Thumbnail component and owns the one link into
// board select, which the browser journey clicks as `a.select`.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SelectedBoard } from '../../client/views/game/SelectedBoard.tsx';
import { Games } from '../../collections/games.ts';
import { insertGame } from '../helpers/fixtures.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { navigations_, renderAt, resetRouter, setRoute } from '../helpers/router.tsx';

beforeEach(async () => {
  resetFakeCollections();
  resetRouter();
  await loginAs('me');
});
afterEach(cleanup);

async function openLobby(overrides = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({
    started: false,
    boardName: 'default',
    userId: 'me',
    ...overrides,
  }))!;
  setRoute(`/games/${game._id}`);
  return game;
}

describe('SelectedBoard', () => {
  it('draws the pit placeholder for a board name it cannot build', async () => {
    await openLobby({ boardName: 'gone_board' });

    const { container } = renderAt(<SelectedBoard />);

    const preview = container.querySelector('.selected-board .board-thumbnail');
    expect(preview).toHaveAttribute('id', 'gone_board');
    expect(preview).toHaveStyle({ width: '384px', height: '512px' });
    expect(screen.getByText('Board not available')).toBeVisible();
    expect(container.querySelector('.selected-board .checkpoints')).toHaveTextContent(
      'Not in the catalog'
    );
    expect(container.querySelector('.selected-board .length')).toBeNull();
  });

  it('draws the game’s board larger than board select does, at 32px a tile', async () => {
    const game = await openLobby();
    const board = game.board();

    const { container } = renderAt(<SelectedBoard />);

    const preview = container.querySelector('.selected-board .board-thumbnail');
    expect(preview).toHaveAttribute('id', board.name);
    expect(preview).toHaveStyle({
      width: `${board.width * 32}px`,
      height: `${board.height * 32}px`,
    });
  });

  it('shrinks a tall board to keep the preview within 640px', async () => {
    // 28 rows: 640 / 28 is 22px a tile, 616px tall.
    await openLobby({ boardName: 'around_the_world' });

    const { container } = renderAt(<SelectedBoard />);

    const preview = container.querySelector<HTMLElement>('.selected-board .board-thumbnail');
    expect(preview).toHaveStyle({ width: '264px', height: '616px' });
    expect(preview?.style.getPropertyValue('--tile-size')).toMatch(/^min\(22px, /);
  });

  // `default` has eight start squares.
  it('draws only the seats the game has, and every one again once the number goes up', async () => {
    const game = await openLobby({ max_player: 4 });
    const { container, rerender } = renderAt(<SelectedBoard />);
    const starts = () => container.querySelectorAll('.selected-board img[src="/pieces/start.svg"]');

    expect(starts()).toHaveLength(4);

    await Games.updateAsync(game._id, { $set: { seatCap: 8, max_player: 8 } });
    rerender(<SelectedBoard />);

    expect(starts()).toHaveLength(8);
  });

  it('names the board under the panel heading, above the rule, not in the preview', async () => {
    const game = await openLobby();

    const { container } = renderAt(<SelectedBoard />);

    const title = screen.getByText(game.board().title);
    expect(title.previousElementSibling).toHaveTextContent('Board');
    expect(title.nextElementSibling).toHaveClass('star-well');
    expect(container.querySelector('.selected-board h4')).toBeNull();
  });

  it('lets only the owner change the board', async () => {
    await openLobby({ userId: 'them' });
    const { rerender } = renderAt(<SelectedBoard />);
    expect(screen.queryByRole('link', { name: 'Change board' })).not.toBeInTheDocument();

    await openLobby({ userId: 'me' });
    rerender(<SelectedBoard />);
    expect(screen.getByRole('link', { name: 'Change board' })).toHaveClass('select');
  });

  it('routes to board select', async () => {
    const game = await openLobby();

    renderAt(<SelectedBoard />);
    await userEvent.click(screen.getByRole('link', { name: 'Change board' }));

    expect(navigations_()).toEqual([`/select/${game._id}`]);
  });

  it('draws no board at all with no game routed', () => {
    const { container } = renderAt(<SelectedBoard />);

    expect(screen.getByRole('heading', { name: 'Board' })).toBeVisible();
    expect(container.querySelector('.board-thumbnail')).toBeNull();
  });
});
