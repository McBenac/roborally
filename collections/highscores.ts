import { Mongo } from 'meteor/mongo';
import { ID, Optional } from 'meteor/jam:easy-schema';
import type { Doc } from '../both/schemas/infer.ts';

// The ranking lists, rebuilt from scratch every hour and whenever a game ends: the whole
// collection is removed and re-inserted, so there is one insert site and no update site
// at all. Every field but `reachedAt` and `robotShape` is required.
//
// Published to logged-out visitors too, which is why a row carries the resolved display
// name rather than the userId it was grouped by.
const schema = {
  _id: ID,
  // 'mostWon' or 'mostPlayed' — the two lists share this collection.
  type: String,
  // The display name at rebuild time, or the '(unknown)' fallback.
  name: String,
  // Games won, or games played.
  value: Number,
  // 1..10, the position in its own list.
  rank: Number,
  // When the account reached `value`, in epoch milliseconds: its latest win's end, or its
  // latest game's creation. Absent when none of its games kept a time.
  reachedAt: Optional(Number),
  // The account's own robot shape at rebuild time, for the podium; absent with none. In the
  // row, as the name is, since a logged-out visitor has no feed of accounts to read it from.
  robotShape: Optional(String),
};

export type HighscoreDoc = Doc<typeof schema>;

// `Mongo.Collection`, not the `Meteor.Collection` alias — see the note in
// collections/chat.ts for why the alias silently ignores the schema.
export const Highscores = new Mongo.Collection<HighscoreDoc>('highscores', { schema });

Highscores.allow({
  insert(_userId, _doc) {
    return false;
  },
  update(_userId, _doc) {
    return false;
  },
  remove(_userId, _doc) {
    return false;
  },
});
