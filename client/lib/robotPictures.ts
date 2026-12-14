// Where the robot and archive-marker pictures live. Each robot shape has a folder of its own
// under /robots/; a marker does not change with the shape, so the markers sit beside them.
import { DEFAULT_SHAPE, isRobotShape, ROBOT_SHAPES } from '../../both/robotShapes.ts';

// Each shape's folder holds robot_0 … robot_7, one per color.
const ROBOT_COLORS = 8;

/**
 * A robot's picture; `off` is its powered-down one, with a dark lens and the power symbol.
 * An absent or unknown shape draws the default one, so a path is never built from free text.
 */
export function robotSrc(
  robotId: string | number,
  { off = false, shape }: { off?: boolean; shape?: string } = {}
) {
  const folder = isRobotShape(shape) ? shape : DEFAULT_SHAPE;
  return `/robots/${folder}/robot_${robotId}${off ? '_off' : ''}.svg`;
}

/** Any robot, any shape and color. `random` is `Math.random`'s contract: 0 up to, never, 1. */
export function randomRobotSrc(random: () => number = Math.random) {
  // In range by the contract above, so the index is never past the list's end.
  const shape = ROBOT_SHAPES[Math.floor(random() * ROBOT_SHAPES.length)]!;
  return robotSrc(Math.floor(random() * ROBOT_COLORS), { shape });
}

export function markerSrc(robotId: string | number) {
  return `/robots/marker_${robotId}.svg`;
}
