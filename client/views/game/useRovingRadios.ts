// The keyboard half of a radio group, shared by `RadioGroup` and `RobotShapeGroup` so every
// radio group in the app behaves alike: a roving tabindex, and arrows that move the choice as
// well as the focus (a radio group's rule, unlike the tabs'). The look is each group's own.
import { useRef } from 'react';
import type { ButtonHTMLAttributes, KeyboardEvent, Ref } from 'react';

type RadioProps = ButtonHTMLAttributes<HTMLButtonElement> & { ref: Ref<HTMLButtonElement> };

/**
 * The props of the radio at `index`, out of `count`, for a `<button>`. `checked` is the
 * checked index, or -1 for none; `onChoose` hears only a choice that is not checked already.
 */
export function useRovingRadios(
  count: number,
  checked: number,
  onChoose: (index: number) => void,
  isDisabled: (index: number) => boolean = () => false
) {
  const radioRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const choose = (index: number) => {
    if (index !== checked) onChoose(index);
  };

  // A disabled radio takes no focus, so the one tab stop falls to the first that can.
  const enabled = Array.from({ length: count }, (_, index) => !isDisabled(index));
  const tabStop = checked >= 0 && enabled[checked] ? checked : enabled.indexOf(true);

  // From the focused radio, as a native group does, skipping the disabled ones.
  const onKeys = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const back = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (!forward && !back) return;
    event.preventDefault();
    const step = forward ? 1 : -1;
    let next = index;
    do {
      next = (next + step + count) % count;
    } while (!enabled[next] && next !== index);
    radioRefs.current[next]?.focus();
    choose(next);
  };

  return (index: number): RadioProps => ({
    type: 'button',
    role: 'radio',
    'aria-checked': index === checked,
    disabled: !enabled[index],
    // Roving tabindex: the group is one stop, and the arrows move within it.
    tabIndex: index === tabStop ? 0 : -1,
    ref: (element: HTMLButtonElement | null) => {
      radioRefs.current[index] = element;
    },
    onClick: () => choose(index),
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => onKeys(event, index),
  });
}
