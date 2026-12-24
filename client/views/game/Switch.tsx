// An on/off switch: a real checkbox with the switch role inside its label, drawn as a track
// and a knob. One look for the owner's join request strip and the lobby's player options.
import type { ReactNode } from 'react';

// `relative` keeps the hidden checkbox inside the label, so focusing it scrolls nowhere else.
const SWITCH =
  'relative inline-flex h-9 max-md:h-11 cursor-pointer items-center gap-2.5 text-sm font-semibold text-muted';
// The checkbox is invisible, so the track carries its focus ring.
const TRACK =
  'inline-flex h-[22px] w-10 items-center rounded-full p-0.5 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-teal';
const TRACK_ON = 'justify-end bg-teal';
const TRACK_OFF = 'justify-start bg-white/22';
const KNOB = 'size-[18px] rounded-full bg-white';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  // The words beside the track, and so the switch's accessible name.
  children: ReactNode;
}

export function Switch({ checked, onChange, children }: SwitchProps) {
  return (
    <label className={SWITCH}>
      <input
        type="checkbox"
        role="switch"
        className="peer sr-only"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span aria-hidden="true" className={`${TRACK} ${checked ? TRACK_ON : TRACK_OFF}`}>
        <span className={KNOB} />
      </span>
      {children}
    </label>
  );
}
