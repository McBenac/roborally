import { Mongo } from 'meteor/mongo';
import { ID, Optional } from 'meteor/jam:easy-schema';
import type { Doc } from '../both/schemas/infer.ts';

// One document per game. Every field but `version` is required and none arrives late:
// `newDeck` writes all four, and every write after that is this whole document going back,
// or `cards` alone through `changeDeckCardsAsync`.
const schema = {
  _id: ID,
  gameId: String,
  // The draw pile: 84 card ids for up to 8 players, 126 otherwise. Cards are taken out
  // when dealt and pushed back when discarded, so this is the whole deck minus the hands.
  cards: [Number],
  // The option piles hold card *names*, not positions in `_option_cards`: the catalogue is
  // a dictionary precisely so that adding or moving an entry cannot re-point what a game
  // already in flight has stored.
  optionCards: [String],
  discardedOptionCards: [String],
  // Moved by every write of `cards`, so a write can be made on the deck exactly as it was
  // read: see `changeDeckCardsAsync` below. A deck from before the field has none.
  version: Optional(Number),
};

export type DeckDoc = Doc<typeof schema>;

// The document's fields and the transform's methods, merged: the interface carries the
// fields so `this` is typed inside the class, and `Object.create(Deck.prototype)` below is
// what joins the two at runtime — the same prototype-not-constructor shape as before.
export interface Deck extends DeckDoc {}
export class Deck {
  // Persist this deck back as a whole, the way every deck write already worked before the
  // schema — the caller mutates `cards` in place and saves once.
  //
  // Three things here are load-bearing, not tidiness:
  //
  // The fields picked out one by one, for the same reason `player.saveAsync` spreads: the
  // transform hands out `Object.create(Deck.prototype)`, and the schema check refuses
  // anything whose prototype is not `Object.prototype` with a bare 'Expected plain object'.
  //
  // The upsert, because a deck read through `game.getDeckAsync()` may never have been
  // written: the first deal of a game builds one with `newDeck` and no `_id` yet. Keying
  // on `gameId` covers both — set the fields of the one deck this game has, or create it.
  //
  // The `version` bump, so that a `changeDeckCardsAsync` that read the deck before this
  // write cannot land on top of it.
  async saveAsync() {
    const fields = {
      gameId: this.gameId,
      cards: this.cards,
      optionCards: this.optionCards,
      discardedOptionCards: this.discardedOptionCards,
    };
    return await Decks.upsertAsync({ gameId: this.gameId }, { $set: fields, $inc: { version: 1 } });
  }
}

// Reads after another write got there first. Each retry follows a write somebody else made
// in between, so a handful covers any burst of them.
const DECK_CHANGE_TRIES = 10;

// Change the draw pile without losing a write made beside this one: two robots powered up
// at the same instant used to read the same pile and be dealt the same cards, and a leave
// beside a deal could lose the cards it put back. `change` gets a copy of the pile to edit
// in place, and what it returns is what this resolves to. The write lands only on the deck
// as it was read, its `version` unchanged; otherwise the deck is read again and `change`
// runs again on the new pile, so it must do nothing but edit the copy. Undefined, with
// nothing written, when the game has no deck.
export async function changeDeckCardsAsync<T>(
  gameId: string,
  change: (cards: number[]) => T
): Promise<T | undefined> {
  for (let attempt = 0; attempt < DECK_CHANGE_TRIES; attempt++) {
    const deck = await Decks.findOneAsync({ gameId });
    if (!deck) return undefined;
    const cards = [...deck.cards];
    const result = change(cards);
    const modified = await Decks.updateAsync(
      { _id: deck._id, version: deck.version ?? { $exists: false } },
      { $set: { cards }, $inc: { version: 1 } }
    );
    if (modified > 0) return result;
  }
  throw new Error(`The deck of game ${gameId} kept changing under the write`);
}

// A deck that has not been saved yet. It has to carry the prototype so that the very
// first save goes through `saveAsync` like every later one, which is what lets
// `getDeckAsync` promise its callers a single shape.
export const newDeck = (fields: Omit<DeckDoc, '_id'>): Deck =>
  Object.assign(Object.create(Deck.prototype), fields);

// `Mongo.Collection`, not the `Meteor.Collection` alias — see the note in
// collections/chat.ts for why the alias silently ignores the schema.
//
// Plural, unlike the document class and unlike the collection's own Mongo name: a class
// and a collection cannot share one identifier, and `Deck` is the one callers want for the
// type.
export const Decks = new Mongo.Collection<DeckDoc, Deck>('deck', {
  schema,
  transform(doc) {
    return Object.assign(Object.create(Deck.prototype), doc);
  },
});

Decks.allow({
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
