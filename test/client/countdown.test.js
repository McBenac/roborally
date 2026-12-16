// The card panel's countdown colors. Every game goes dark red, then bright red for the last
// 5 s, and only for a player who still owes cards; where the dark red starts is what differs.
import { describe, expect, it } from 'vitest';
import {
  countdownState,
  darkRedFrom,
  pillUrgent,
  respawnCountdownState,
  respawnPillUrgent,
} from '../../client/lib/countdown.ts';

const owing = { running: true, owing: true };
const untimed = { timed: false, roundSeconds: 30 };
const timed = (roundSeconds) => ({ timed: true, roundSeconds });

describe('darkRedFrom', () => {
  it.each([
    [15, 10],
    [30, 10],
    [60, 30],
    [90, 30],
  ])('starts the dark red of a %i-second game at %i s left', (roundSeconds, from) => {
    expect(darkRedFrom(roundSeconds)).toBe(from);
  });
});

describe('countdownState', () => {
  it.each([
    // An untimed clock runs for the last player only: dark red all along.
    ['untimed, 30 s left', untimed, 30, 'running'],
    ['untimed, 6 s left', untimed, 6, 'running'],
    ['untimed, 5 s left', untimed, 5, 'urgent'],
    // 30-second rounds: normal, then dark red from 10 s.
    ['30-second, 30 s left', timed(30), 30, undefined],
    ['30-second, 11 s left', timed(30), 11, undefined],
    ['30-second, 10 s left', timed(30), 10, 'running'],
    ['30-second, 6 s left', timed(30), 6, 'running'],
    ['30-second, 5 s left', timed(30), 5, 'urgent'],
    ['30-second, 1 s left', timed(30), 1, 'urgent'],
    // 60 and 90: normal, then dark red from 30 s, as an untimed clock.
    ['60-second, 60 s left', timed(60), 60, undefined],
    ['60-second, 31 s left', timed(60), 31, undefined],
    ['60-second, 30 s left', timed(60), 30, 'running'],
    ['60-second, 5 s left', timed(60), 5, 'urgent'],
    ['90-second, 45 s left', timed(90), 45, undefined],
    ['90-second, 30 s left', timed(90), 30, 'running'],
    ['90-second, 4 s left', timed(90), 4, 'urgent'],
  ])('%s → %s for a player who owes cards', (_label, game, timeLeft, expected) => {
    expect(countdownState({ ...game, ...owing, timeLeft })).toBe(expected);
  });

  it.each([untimed, timed(30), timed(60), timed(90)])(
    'stays its normal color for a player who owes nothing (%o)',
    (game) => {
      for (const timeLeft of [30, 10, 3]) {
        expect(countdownState({ ...game, running: true, owing: false, timeLeft })).toBeUndefined();
      }
    }
  );

  it.each([untimed, timed(30), timed(90)])('stays its normal color with no clock (%o)', (game) => {
    expect(countdownState({ ...game, running: false, owing: true, timeLeft: 3 })).toBeUndefined();
  });
});

describe('pillUrgent', () => {
  // The old rule, kept: the last 5 s pulse for everybody who sees the pill.
  it('pulses in the last 5 s of an untimed clock, submitted or not', () => {
    for (const isOwing of [true, false]) {
      const clock = { ...untimed, running: true, owing: isOwing };
      expect(pillUrgent({ ...clock, timeLeft: 6 })).toBe(false);
      expect(pillUrgent({ ...clock, timeLeft: 5 })).toBe(true);
    }
  });

  it.each([30, 60, 90])(
    'pulses in a %i-second game only for a player who owes cards',
    (roundSeconds) => {
      const clock = { ...timed(roundSeconds), running: true };
      expect(pillUrgent({ ...clock, owing: true, timeLeft: 6 })).toBe(false);
      expect(pillUrgent({ ...clock, owing: true, timeLeft: 5 })).toBe(true);
      expect(pillUrgent({ ...clock, owing: false, timeLeft: 3 })).toBe(false);
    }
  );
});

// The clock on a reentering robot's choice: everybody seated sees it count, and only the
// player who has to choose sees red, for the last 5 s.
describe('respawnCountdownState and respawnPillUrgent', () => {
  it.each([
    ['the chooser, 30 s left', true, 30, undefined],
    ['the chooser, 10 s left', true, 10, undefined],
    ['the chooser, 6 s left', true, 6, undefined],
    ['the chooser, 5 s left', true, 5, 'urgent'],
    ['the chooser, 1 s left', true, 1, 'urgent'],
    ['another player, 10 s left', false, 10, undefined],
    ['another player, 4 s left', false, 4, undefined],
  ])('%s → %s', (_label, choosing, timeLeft, expected) => {
    expect(respawnCountdownState({ choosing, timeLeft })).toBe(expected);
    expect(respawnPillUrgent({ choosing, timeLeft })).toBe(expected === 'urgent');
  });
});
