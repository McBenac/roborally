// The one place that names the robot and archive-marker files.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SHAPE, markerSrc, robotSrc } from '../../client/lib/robotPictures.ts';

describe('robotSrc', () => {
  it('draws the default shape', () => {
    expect(DEFAULT_SHAPE).toBe('plow');
    expect(robotSrc('3')).toBe('/robots/plow/robot_3.svg');
    expect(robotSrc(0)).toBe('/robots/plow/robot_0.svg');
  });

  it('has a powered-down picture of its own', () => {
    expect(robotSrc('5', { off: true })).toBe('/robots/plow/robot_5_off.svg');
    expect(robotSrc('5', { off: false })).toBe('/robots/plow/robot_5.svg');
  });

  it('looks in the folder of the shape it is given', () => {
    expect(robotSrc('1', { shape: 'rover' })).toBe('/robots/rover/robot_1.svg');
    expect(robotSrc('1', { shape: 'rover', off: true })).toBe('/robots/rover/robot_1_off.svg');
  });
});

describe('markerSrc', () => {
  it('is the same for every shape', () => {
    expect(markerSrc('7')).toBe('/robots/marker_7.svg');
    expect(markerSrc(2)).toBe('/robots/marker_2.svg');
  });
});
