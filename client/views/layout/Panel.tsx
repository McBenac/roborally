// One navy panel: the surface every section of a page sits on. The class is defined in
// client/stylesheets/tailwind.css because it carries `--panel-bg`, which the card panel's
// countdown recolours through `:has()`.
import type { AriaAttributes, ReactNode } from 'react';

export interface PanelProps {
  children: ReactNode;
  // The board panel: 12px padding instead of 24, so the board keeps its width.
  tight?: boolean;
  className?: string;
  // For a panel that comes and goes while the reader is busy elsewhere.
  'aria-live'?: AriaAttributes['aria-live'];
}

export function Panel({
  children,
  tight = false,
  className = '',
  'aria-live': ariaLive,
}: PanelProps) {
  return (
    <section
      className={`panel${tight ? ' panel-tight' : ''} ${className}`.trim()}
      aria-live={ariaLive}
    >
      {children}
    </section>
  );
}
