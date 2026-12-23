// Fit the board to the width of its column.
import { Icon } from './Icon.tsx';
import type { IconProps } from './Icon.tsx';

export function ArrowsHorizontal(props: IconProps) {
  return (
    <Icon name="arrows-horizontal" strokeWidth={2.2} {...props}>
      <path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" />
    </Icon>
  );
}
