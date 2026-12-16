// The shape a username must have — the half of the rule with no database in it, which the
// sign-up form also uses before the round trip.
import { describe, expect, it } from 'vitest';
import { NAME_MAX, NAME_MIN, nameProblem, toNameChars } from '../../both/displayName.ts';

const CHARS = "Username can only use letters A–Z, digits, spaces, and _ - . ! ? ' + # & * ~ =";

describe('nameProblem', () => {
  it('accepts 3 to 20 letters, digits, spaces and safe marks, after trimming', () => {
    expect([NAME_MIN, NAME_MAX]).toEqual([3, 20]);
    expect(nameProblem('ben')).toBeNull();
    expect(nameProblem('x'.repeat(20))).toBeNull();
    expect(nameProblem('  Ben Morin  ')).toBeNull();
    expect(nameProblem('  ab  c ')).toBeNull();
    expect(nameProblem('Robo_Rally-2.0')).toBeNull();
    expect(nameProblem("O'Brien!")).toBeNull();
    expect(nameProblem('Bob+Ann & Co?')).toBeNull();
    expect(nameProblem('#1 *star* ~=~')).toBeNull();
  });

  // They make a name pass for an email or a label, or would be markup in raw HTML.
  it('refuses the keyboard marks left out on purpose', () => {
    for (const mark of ['@', '[', ']', '(', ')', ':', '<', '>', '"', '`', '\\']) {
      expect(nameProblem(`Bob${mark}x`)).toBe(CHARS);
    }
    expect(nameProblem('ann@example.com')).toBe(CHARS);
    expect(nameProblem('[Admin] Bob')).toBe(CHARS);
    expect(nameProblem('System: Bob')).toBe(CHARS);
    expect(nameProblem('<script>')).toBe(CHARS);
  });

  it('refuses the other keyboard marks', () => {
    for (const mark of ['$', '%', '^', ',', '/', ';', '|', '{', '}']) {
      expect(nameProblem(`Bob${mark}x`)).toBe(CHARS);
    }
  });

  it('refuses any other character', () => {
    expect(nameProblem('ab\ncd')).toBe(CHARS);
    expect(nameProblem('José')).toBe(CHARS);
    expect(nameProblem('Bob 🤖')).toBe(CHARS);
  });

  // Each of these passed before this rule.
  it('refuses invisible, right-to-left, stacked and lookalike marks', () => {
    expect(nameProblem('\u200B\u200B\u200B')).toBe(CHARS);
    expect(nameProblem('Ben\u200B')).toBe(CHARS);
    expect(nameProblem('\u202Eabc')).toBe(CHARS);
    expect(nameProblem(`a${'\u0301'.repeat(18)}b`)).toBe(CHARS);
    // A Greek capital beta, not a B.
    expect(nameProblem('\u0392ob')).toBe(CHARS);
  });

  it('asks for a name when there is none', () => {
    expect(nameProblem('')).toBe('Username is required.');
    expect(nameProblem('   ')).toBe('Username is required.');
  });

  it('refuses 2 or 21 characters, counting after the trim', () => {
    expect(nameProblem('ab')).toBe('Username must be 3 to 20 characters long.');
    expect(nameProblem('  ab  ')).toBe('Username must be 3 to 20 characters long.');
    expect(nameProblem('x'.repeat(21))).toBe('Username must be 3 to 20 characters long.');
  });

  it('refuses "Nobody" in any case, the no-winner word', () => {
    expect(nameProblem('Nobody')).toBe('That username is reserved.');
    expect(nameProblem(' NOBODY ')).toBe('That username is reserved.');
    expect(nameProblem('nobody1')).toBeNull();
  });
});

describe('toNameChars', () => {
  it('keeps what a username may hold', () => {
    expect(toNameChars('Ben Morin_2.0-x')).toBe('Ben Morin_2.0-x');
    expect(toNameChars("bob+o'brien!?#&*~=")).toBe("bob+o'brien!?#&*~=");
  });

  it('takes out every other character', () => {
    expect(toNameChars('bob[games]')).toBe('bobgames');
    expect(toNameChars("o'brien$%@:")).toBe("o'brien");
    expect(toNameChars('a\u200Bb\u202Ec')).toBe('abc');
    expect(toNameChars('李')).toBe('');
  });

  it('keeps the letter and drops its accent', () => {
    expect(toNameChars('José')).toBe('Jose');
    expect(toNameChars('Jose\u0301')).toBe('Jose');
    expect(toNameChars('Ångström')).toBe('Angstrom');
  });

  it('gives text the rule accepts', () => {
    expect(nameProblem(toNameChars('François+test'))).toBeNull();
  });
});
