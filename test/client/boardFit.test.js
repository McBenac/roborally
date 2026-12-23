import { describe, expect, it } from 'vitest';
import {
  MIN_TILE_SIZE,
  columnHeightFor,
  defaultFit,
  tileSizeFor,
} from '../../client/lib/boardFit.ts';

const space = { width: 736, height: 595, columns: 12, rows: 17 };

describe('tileSizeFor', () => {
  it('fills the width, whatever the height', () => {
    expect(tileSizeFor('width', space)).toBe(61);
    expect(tileSizeFor('width', { ...space, height: 10 })).toBe(61);
  });

  it('fits every row in the height', () => {
    expect(tileSizeFor('height', space)).toBe(35);
    expect(tileSizeFor('height', { ...space, rows: 29 })).toBe(20);
  });

  it('never takes more than the width in a tall window', () => {
    expect(tileSizeFor('height', { ...space, height: 5000 })).toBe(61);
  });

  it('stops shrinking for a very short window', () => {
    expect(tileSizeFor('height', { ...space, height: 50 })).toBe(MIN_TILE_SIZE);
  });

  it('fits the width where the stylesheet leaves no height at all', () => {
    expect(tileSizeFor('height', { ...space, height: 0 })).toBe(61);
  });
});

describe('defaultFit', () => {
  it('starts a double board at the width and any other at the height', () => {
    expect(defaultFit(12, 16)).toBe('height');
    expect(defaultFit(12, 28)).toBe('width');
  });
});

describe('columnHeightFor', () => {
  it('is the height of a board that fills the room, or runs past it', () => {
    // 17 rows of 35 leave nothing of 595; of 611 they leave 16, which is rounding.
    expect(columnHeightFor(35, space)).toBe(595);
    expect(columnHeightFor(35, { ...space, height: 611 })).toBe(595);
    expect(columnHeightFor(61, space)).toBe(1037);
  });

  it('is the whole room when the board leaves some of it', () => {
    expect(columnHeightFor(35, { ...space, height: 613 })).toBe(613);
    expect(columnHeightFor(35, { ...space, height: 900 })).toBe(900);
  });
});
