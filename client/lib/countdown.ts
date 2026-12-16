// The card panel's countdown colors, as rules over plain values. The panel's `data-countdown`
// is what the stylesheet colors it from: `running` the dark red, `urgent` the bright red.
//
// In every game the red is for a player who still owes cards, and it goes dark, then bright
// for the last 5 s; only where the dark red starts differs. An untimed game runs its clock for
// the last player alone, so the dark red shows for all of its 30 s. A timed game runs its clock
// every round, so red from the start would mean nothing: it waits until 30 s are left, or
// 10 s in a 15- or 30-second game, where 30 would be the whole round.

export type Countdown = 'running' | 'urgent' | undefined;

export interface CountdownInput {
  timed: boolean;
  // The timed game's length, 15, 30, 60 or 90; not read for an untimed game.
  roundSeconds: number;
  // The clock is on, in the program phase.
  running: boolean;
  // This reader still owes cards: a living player who has not submitted.
  owing: boolean;
  timeLeft: number;
}

const URGENT_FROM = 5;

/** Seconds left when a timed game's panel turns dark red. */
export function darkRedFrom(roundSeconds: number) {
  return roundSeconds > 30 ? 30 : 10;
}

/** The panel's `data-countdown`, or nothing for its normal color. */
export function countdownState({
  timed,
  roundSeconds,
  running,
  owing,
  timeLeft,
}: CountdownInput): Countdown {
  if (!running || !owing) return undefined;
  if (timeLeft <= URGENT_FROM) return 'urgent';
  if (!timed || timeLeft <= darkRedFrom(roundSeconds)) return 'running';
  return undefined;
}

/**
 * Whether the timer pill pulses red. An untimed game keeps its old rule, the last 5 s for
 * everybody who sees the pill. A timed game pulses only when the panel is bright red: for a
 * player who has submitted, red would say "random cards coming" when none are.
 */
export function pillUrgent(input: CountdownInput) {
  if (!input.timed) return input.timeLeft <= URGENT_FROM;
  return countdownState(input) === 'urgent';
}

export interface RespawnCountdownInput {
  // This reader's robot is the one that reenters, and its clock is running.
  choosing: boolean;
  timeLeft: number;
}

/**
 * The panel's `data-countdown` while a robot reenters: the bright red alone, for the last
 * 5 s, and only for the player who has to choose. Everybody else is just waiting.
 */
export function respawnCountdownState({ choosing, timeLeft }: RespawnCountdownInput): Countdown {
  return choosing && timeLeft <= URGENT_FROM ? 'urgent' : undefined;
}

/** Whether the pill pulses on a respawn clock: with the bright red panel, so for the chooser. */
export function respawnPillUrgent(input: RespawnCountdownInput) {
  return respawnCountdownState(input) === 'urgent';
}
