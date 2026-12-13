// Where the robot and archive-marker pictures live. Each robot shape has a folder of its own
// under /robots/; a marker does not change with the shape, so the markers sit beside them.
import { DEFAULT_SHAPE, isRobotShape } from '../../both/robotShapes.ts';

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

export function markerSrc(robotId: string | number) {
  return `/robots/marker_${robotId}.svg`;
}
