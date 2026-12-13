// The robot shapes and the one rule that picks a robot's: the game's, else the player's own,
// else Plow.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHAPE,
  ROBOT_SHAPE_NAMES,
  ROBOT_SHAPES,
  isRobotShape,
  robotShapeFor,
} from '../../both/robotShapes.ts';

describe('ROBOT_SHAPES', () => {
  it('lists the four shapes, Plow the default', () => {
    expect(ROBOT_SHAPES).toEqual(['plow', 'dart', 'drop', 'rover']);
    expect(DEFAULT_SHAPE).toBe('plow');
  });

  it('names every shape for display', () => {
    expect(ROBOT_SHAPES.map((shape) => ROBOT_SHAPE_NAMES[shape])).toEqual([
      'Plow',
      'Dart',
      'Drop',
      'Rover',
    ]);
  });
});

describe('isRobotShape', () => {
  it('accepts each listed shape', () => {
    for (const shape of ROBOT_SHAPES) expect(isRobotShape(shape)).toBe(true);
  });

  it('refuses anything else, the display names and a path included', () => {
    for (const value of ['', 'Plow', 'tank', '../plow', undefined, null, 0, {}]) {
      expect(isRobotShape(value)).toBe(false);
    }
  });
});

describe('robotShapeFor', () => {
  it("takes the game's shape over the player's", () => {
    expect(robotShapeFor('rover', 'dart')).toBe('rover');
    expect(robotShapeFor('plow', 'dart')).toBe('plow');
  });

  it("takes the player's shape when the game sets none", () => {
    expect(robotShapeFor(undefined, 'dart')).toBe('dart');
  });

  it('draws Plow with neither', () => {
    expect(robotShapeFor(undefined, undefined)).toBe('plow');
  });

  it('passes over an unknown value at either place', () => {
    expect(robotShapeFor('tank', 'drop')).toBe('drop');
    expect(robotShapeFor('', 'drop')).toBe('drop');
    expect(robotShapeFor('rover', 'tank')).toBe('rover');
    expect(robotShapeFor(undefined, 'tank')).toBe('plow');
    expect(robotShapeFor('tank', 'tank')).toBe('plow');
  });
});
