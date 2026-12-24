// A board at preview size: title, the tile grid, and the two corner captions. Used by the
// lobby's selected board and by every choice on the board-select grid.
import type { CSSProperties } from 'react';
import type { Board } from '../../../both/board.ts';
import { Tiles } from './Tiles.tsx';

/** Pixels per tile on the board-select grid, and the size a caller gets by default. */
export const PREVIEW_TILE_SIZE = 20;

export interface ThumbnailProps {
  // Undefined while the game document is missing — the lobby's `boardData` helper hands
  // over an empty context between a game being cancelled and the redirect off the page.
  // Blaze drew an empty shell there; there is nothing to draw, so this draws nothing.
  board: Board | undefined;
  // Pixels per tile. It sizes both the box and, through `--tile-size`, the tiles game.css
  // draws in it, so the two cannot disagree.
  tileSize?: number;
  // Shrink the tiles, in whole pixels, until the board fits the container query's width.
  fit?: boolean;
  // The lobby names the board in its panel heading instead.
  showTitle?: boolean;
  // How many start squares to draw. The board's own number unless the lobby passes the
  // game's seats.
  showStart?: number;
  // 'selected' on the board-select grid, empty everywhere else.
  extraClass?: string;
}

export function Thumbnail({
  board,
  tileSize = PREVIEW_TILE_SIZE,
  fit = false,
  showTitle = true,
  showStart,
  extraClass = '',
}: ThumbnailProps) {
  if (!board) return null;

  // React's style type has no custom properties, and `--tile-size` is one.
  const size = (
    fit
      ? {
          width: `calc(var(--tile-size) * ${board.width})`,
          height: `calc(var(--tile-size) * ${board.height})`,
          '--tile-size': `min(${tileSize}px, round(down, 100cqw / ${board.width}, 1px))`,
        }
      : {
          width: `${board.width * tileSize}px`,
          height: `${board.height * tileSize}px`,
          '--tile-size': `${tileSize}px`,
        }
  ) as CSSProperties;

  return (
    <>
      {showTitle && <h4>{board.title}</h4>}
      {/* The id is the board name: the board-select click handler and the browser journey
          both read the selection off it. */}
      <div className={`pointer board-thumbnail ${extraClass}`.trim()} id={board.name} style={size}>
        <Tiles rows={board.tiles} showStart={showStart ?? board.max_player} />
      </div>
      {board.missing ? (
        <span className="checkpoints">Not in the catalog</span>
      ) : (
        <>
          <span className="checkpoints">Flags: {board.checkpoints.length}</span>
          <span className="length">Length: {board.length}</span>
        </>
      )}
    </>
  );
}
