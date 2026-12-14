// @vitest-environment jsdom
// The robot shape radio group on its own: its two tracks, the values it reports and its one
// tab stop. How the lobby and Edit profile use it is in their own files.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RobotShapeGroup } from '../../client/views/game/RobotShapeGroup.tsx';
import type { RobotShapeGroupProps } from '../../client/views/game/RobotShapeGroup.tsx';

afterEach(() => {
  cleanup();
});

function renderGroup(props: Omit<RobotShapeGroupProps, 'labelledBy'>) {
  render(
    <>
      <span id="label">Robots</span>
      <RobotShapeGroup labelledBy="label" {...props} />
    </>
  );
  return screen.getByRole('radiogroup', { name: 'Robots' });
}

const radio = (name: string) => screen.getByRole('radio', { name });

describe('RobotShapeGroup', () => {
  it('lays the four shapes out four to a row, one tab stop on the checked one', () => {
    const group = renderGroup({ checked: 'drop', onChoose: vi.fn() });

    expect(group).toHaveClass('grid-cols-4', 'rounded-xl', 'bg-raised');
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('tabindex'))).toEqual([
      '-1',
      '-1',
      '0',
      '-1',
    ]);
    expect(radio('Drop')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Drop')).toHaveClass('h-16', 'rounded-control', 'bg-teal', 'text-navy');
    expect(radio('Plow')).toHaveClass('h-16', 'bg-transparent', 'text-white/70');
    // Its own container, so the tracks can follow the room they are given.
    expect(group.parentElement).toHaveClass('@container');
  });

  it('leads with "Player profile", across both columns until five tiles fit a row', () => {
    const group = renderGroup({ playersChoose: true, checked: '', onChoose: vi.fn() });

    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual([
      'Player profile',
      'Plow',
      'Dart',
      'Drop',
      'Rover',
    ]);
    expect(group).toHaveClass('grid-cols-2', '@min-[300px]:grid-cols-5');
    expect(radio('Player profile')).toHaveClass(
      'col-span-2',
      'h-8',
      '@min-[300px]:col-span-1',
      '@min-[300px]:h-16',
      'bg-teal'
    );
  });

  it('reports the value picked, "" for "Player profile", and nothing for the checked one', async () => {
    const onChoose = vi.fn();
    renderGroup({ playersChoose: true, checked: 'plow', onChoose });

    await userEvent.click(radio('Plow'));
    expect(onChoose).not.toHaveBeenCalled();

    await userEvent.click(radio('Rover'));
    await userEvent.click(radio('Player profile'));
    expect(onChoose.mock.calls).toEqual([['rover'], ['']]);
  });
});
