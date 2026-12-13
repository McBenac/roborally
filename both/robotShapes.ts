// The robot shapes and the one rule that picks a robot's. Pure: no Meteor, no database, so the
// board and the card panel draw with it, and a method can check a value against the list. The
// list is fixed because the client picks a picture folder from it and never builds a path
// from free text.

export const ROBOT_SHAPES = ['plow', 'dart', 'drop', 'rover'] as const;

export type RobotShape = (typeof ROBOT_SHAPES)[number];

export const DEFAULT_SHAPE: RobotShape = 'plow';

export const ROBOT_SHAPE_NAMES: Record<RobotShape, string> = {
  plow: 'Plow',
  dart: 'Dart',
  drop: 'Drop',
  rover: 'Rover',
};

export function isRobotShape(value: unknown): value is RobotShape {
  return ROBOT_SHAPES.some((shape) => shape === value);
}

/**
 * A robot's shape: the game's when its owner set one for everyone, else the player's own
 * preference, else Plow. Either value may be absent, or one a later release dropped.
 */
export function robotShapeFor(gameShape: unknown, preferredShape: unknown): RobotShape {
  if (isRobotShape(gameShape)) return gameShape;
  if (isRobotShape(preferredShape)) return preferredShape;
  return DEFAULT_SHAPE;
}
