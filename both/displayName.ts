// The shape a username must have, and nothing else: no Meteor, no database, so the sign-up
// form can check a name before the round trip. Whether a name is free is a server question;
// that is `checkNameAsync` in ./permissions.ts.

export const NAME_MIN = 3;
export const NAME_MAX = 20;

// The winner the end-of-game paths write when nobody won; the game list shows it as
// "won by Nobody", so a player by that name would read as no winner.
const RESERVED = ['nobody'];

// Latin letters only, so no letter from another alphabet can pass for one of them, and no
// invisible, right-to-left or stacked-accent mark can hide a name or bend a chat line.
// Of the keyboard marks, @ [ ] ( ) : stay out so a name cannot pass for an email or a label
// like "[Admin]", and < > " ` \ so it stays harmless if it ever reaches raw HTML.
const NAME_CHARS = /^[A-Za-z0-9 _.!?'+#&*~=-]+$/;
const NOT_NAME_CHARS = /[^A-Za-z0-9 _.!?'+#&*~=-]/g;

/** `null` when the trimmed name has the right shape, otherwise the message to show. */
export function nameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Username is required.';
  if (trimmed.length < NAME_MIN || trimmed.length > NAME_MAX) {
    return `Username must be ${NAME_MIN} to ${NAME_MAX} characters long.`;
  }
  if (!NAME_CHARS.test(trimmed)) {
    return "Username can only use letters A–Z, digits, spaces, and _ - . ! ? ' + # & * ~ =";
  }
  if (RESERVED.includes(trimmed.toLowerCase())) return 'That username is reserved.';
  return null;
}

/** `text` with every character a username cannot hold taken out; an accent comes off its letter. */
export function toNameChars(text: string) {
  // NFKD splits é into e and its accent, so only the accent goes.
  return text.normalize('NFKD').replace(NOT_NAME_CHARS, '');
}
