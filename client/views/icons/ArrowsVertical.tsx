// Fit the board to the height of the window.
import { Icon } from './Icon.tsx';
import type { IconProps } from './Icon.tsx';

export function ArrowsVertical(props: IconProps) {
  return (
    <Icon name="arrows-vertical" strokeWidth={2.2} {...props}>
      <path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4" />
    </Icon>
  );
}
