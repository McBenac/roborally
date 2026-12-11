// Where the robot and archive-marker pictures live. Each robot shape has a folder of its own
// under /robots/; a marker does not change with the shape, so the markers sit beside them.
export const DEFAULT_SHAPE = 'plow';

/** A robot's picture; `off` is its powered-down one, with a dark lens and the power symbol. */
export function robotSrc(
  robotId: string | number,
  { off = false, shape = DEFAULT_SHAPE }: { off?: boolean; shape?: string } = {}
) {
  return `/robots/${shape}/robot_${robotId}${off ? '_off' : ''}.svg`;
}

export function markerSrc(robotId: string | number) {
  return `/robots/marker_${robotId}.svg`;
}
