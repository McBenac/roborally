// The player's choice between the two board sizes, kept in this browser. One for the double
// boards and one for the rest, since what suits one kind spoils the other.
import { useState } from 'react';
import { defaultFit } from '../../lib/boardFit.ts';
import type { BoardFit } from '../../lib/boardFit.ts';

// A browser that blocks storage throws on the first touch; the choice then lasts for the page.
function readFit(key: string): BoardFit | undefined {
  try {
    const kept = localStorage.getItem(key);
    return kept === 'height' || kept === 'width' ? kept : undefined;
  } catch {
    return undefined;
  }
}

export function useBoardFit(columns: number, rows: number): [fit: BoardFit, toggle: () => void] {
  const start = defaultFit(columns, rows);
  const key = start === 'width' ? 'boardFitDouble' : 'boardFit';
  const [picked, setPicked] = useState<Record<string, BoardFit>>({});
  const fit = picked[key] ?? readFit(key) ?? start;
  const toggle = () => {
    const next = fit === 'width' ? 'height' : 'width';
    setPicked({ ...picked, [key]: next });
    try {
      localStorage.setItem(key, next);
    } catch {
      // Not kept, still applied.
    }
  };
  return [fit, toggle];
}
