// A row of choices as one radio group, shared by the lobby's two option panels so they
// behave alike; the keys are `useRovingRadios`, as in the robot shape group. The caller lays
// out the track; the radios' look is this file's.
import { useRovingRadios } from './useRovingRadios.ts';

const RADIO =
  'h-8 max-md:h-11 rounded-full border-0 px-2 text-sm font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const RADIO_CHECKED = 'cursor-pointer bg-teal text-navy';
const RADIO_IDLE =
  'cursor-pointer bg-transparent text-white/70 hover:bg-raised-hover hover:text-white';
const RADIO_OFF = 'cursor-not-allowed bg-transparent text-white/25';

export interface RadioChoice {
  // What the radio says, and so its accessible name.
  label: string;
  disabled?: boolean;
}

export interface RadioGroupProps {
  labelledBy: string;
  // The track: its grid, its width and its shape.
  className: string;
  choices: readonly RadioChoice[];
  // The index of the checked choice, or -1 for none.
  checked: number;
  // Called for a choice that is not checked already.
  onChoose: (index: number) => void;
}

export function RadioGroup({ labelledBy, className, choices, checked, onChoose }: RadioGroupProps) {
  const radio = useRovingRadios(
    choices.length,
    checked,
    onChoose,
    (index) => !!choices[index].disabled
  );

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className={className}>
      {choices.map((choice, index) => (
        <button
          key={choice.label}
          {...radio(index)}
          className={`${RADIO} ${
            index === checked ? RADIO_CHECKED : choice.disabled ? RADIO_OFF : RADIO_IDLE
          }`}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}
