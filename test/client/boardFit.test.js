import { describe, expect, it } from 'vitest';
import { MIN_TILE_SIZE, tileSizeFor } from '../../client/lib/boardFit.ts';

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
    expect(tileSizeFor('height', { ...space, height: -80 })).toBe(MIN_TILE_SIZE);
  });
});
