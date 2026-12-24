// How big a tile is for the room the board has, and which of the two sizes the player asked
// for. No React, no DOM.
export type BoardFit = 'width' | 'height';

/** Smaller than this, a robot is a smudge: a very short window scrolls instead. */
export const MIN_TILE_SIZE = 16;

export interface BoardSpace {
  // The width of the board's column, and the height left in the window, in pixels.
  width: number;
  height: number;
  columns: number;
  // Every row drawn, the parking row included.
  rows: number;
}

/** A double board fitted to the height is too small to read, so only that kind starts wide. */
export function defaultFit(columns: number, rows: number): BoardFit {
  return rows > columns * 2 ? 'width' : 'height';
}

/**
 * Whole pixels, so the floated tiles leave no seams. Fit height never overflows the width. No
 * height at all is the stylesheet saying the window is too short to fit a board in.
 */
export function tileSizeFor(fit: BoardFit, { width, height, columns, rows }: BoardSpace): number {
  const byWidth = Math.floor(width / columns);
  if (fit === 'width' || height === 0) return byWidth;
  return Math.min(byWidth, Math.max(MIN_TILE_SIZE, Math.floor(height / rows)));
}

/**
 * How tall the right column may be, as a board height: level with the board, or the whole room
 * when the board leaves some of it. The leftover of rounding a tile down, under a pixel a row,
 * is not room: the two bottoms would miss each other by it.
 */
export function columnHeightFor(tileSize: number, { height, rows }: BoardSpace): number {
  const board = tileSize * rows;
  return height - board > rows ? height : board;
}
