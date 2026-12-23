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

/** Whole pixels, so the floated tiles leave no seams. Fit height never overflows the width. */
export function tileSizeFor(fit: BoardFit, { width, height, columns, rows }: BoardSpace): number {
  const byWidth = Math.floor(width / columns);
  if (fit === 'width') return byWidth;
  return Math.min(byWidth, Math.max(MIN_TILE_SIZE, Math.floor(height / rows)));
}
