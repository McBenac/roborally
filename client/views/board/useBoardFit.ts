// The player's choice between the two board sizes, kept in this browser.
import { useState } from 'react';
import type { BoardFit } from '../../lib/boardFit.ts';

const KEY = 'boardFit';

// A browser that blocks storage throws on the first touch; the choice then lasts for the page.
function readFit(): BoardFit {
  try {
    return localStorage.getItem(KEY) === 'height' ? 'height' : 'width';
  } catch {
    return 'width';
  }
}

export function useBoardFit(): [fit: BoardFit, toggle: () => void] {
  const [fit, setFit] = useState(readFit);
  const toggle = () => {
    const next = fit === 'width' ? 'height' : 'width';
    setFit(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Not kept, still applied.
    }
  };
  return [fit, toggle];
}
