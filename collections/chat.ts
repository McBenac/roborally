import { Mongo } from 'meteor/mongo';
import { ID, Optional } from 'meteor/jam:easy-schema';
import type { Doc } from '../both/schemas/infer.ts';

// Four insert sites, two shapes: the two `chatAsync` transforms plus `createGame` write a
// system line, and the `addMessage` method writes a player line. `userId` and `author`
// are exactly that difference — a system line has no author. The one update is an account
// delete stamping its last name on `author`; otherwise lines are only inserted and removed.
//
// `gameId` is a game's `_id`, or the string 'global' for the lobby chat.
const schema = {
  _id: ID,
  gameId: String,
  message: String,
  // Epoch milliseconds, not a Date. Predates the schema; left as it is.
  submitted: Number,
  userId: Optional(String),
  author: Optional(String),
};

export type ChatDoc = Doc<typeof schema>;

// `Mongo.Collection`, not the `Meteor.Collection` alias the rest of the app grew up with:
// jam:easy-schema wraps the constructor on the `Mongo` namespace at package load, but
// the mongo package copied the unwrapped one onto `Meteor` before that. Through the alias
// the `schema` option is accepted and silently ignored — no validation, no warning.
export const Chat = new Mongo.Collection<ChatDoc>('chat', { schema });

// The `submitted` time for a new line: now, or one millisecond past the last line this server
// wrote if that is later. Lines a method writes one after another then never share a time, so
// the panel, which sorts on it, shows them in the order they were written.
let lastSubmitted = 0;
export function nextSubmitted() {
  lastSubmitted = Math.max(Date.now(), lastSubmitted + 1);
  return lastSubmitted;
}

Chat.allow({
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
