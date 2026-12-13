// The one place that names the robot and archive-marker files.
import { describe, expect, it } from 'vitest';
import { ROBOT_SHAPES } from '../../both/robotShapes.ts';
import { markerSrc, robotSrc } from '../../client/lib/robotPictures.ts';

describe('robotSrc', () => {
  it('draws the default shape', () => {
    expect(robotSrc('3')).toBe('/robots/plow/robot_3.svg');
    expect(robotSrc(0)).toBe('/robots/plow/robot_0.svg');
  });

  it('has a powered-down picture of its own', () => {
    expect(robotSrc('5', { off: true })).toBe('/robots/plow/robot_5_off.svg');
    expect(robotSrc('5', { off: false })).toBe('/robots/plow/robot_5.svg');
  });

  it('looks in the folder of the shape it is given', () => {
    for (const shape of ROBOT_SHAPES) {
      expect(robotSrc('1', { shape })).toBe(`/robots/${shape}/robot_1.svg`);
      expect(robotSrc('1', { shape, off: true })).toBe(`/robots/${shape}/robot_1_off.svg`);
    }
  });

  it('draws the default shape for an absent or unknown one, never a path from free text', () => {
    expect(robotSrc('2', { shape: undefined })).toBe('/robots/plow/robot_2.svg');
    expect(robotSrc('2', { shape: 'tank', off: true })).toBe('/robots/plow/robot_2_off.svg');
    expect(robotSrc('2', { shape: '../secret' })).toBe('/robots/plow/robot_2.svg');
  });
});

describe('markerSrc', () => {
  it('is the same for every shape', () => {
    expect(markerSrc('7')).toBe('/robots/marker_7.svg');
    expect(markerSrc(2)).toBe('/robots/marker_2.svg');
  });
});
