// The indexes the app relies on, made from `Meteor.startup` in server/main.ts on every boot.
// Making an index that is already there does nothing.
import { Cards } from '../collections/cards.ts';
import { Chat } from '../collections/chat.ts';
import { Decks } from '../collections/deck.ts';
import { Games } from '../collections/games.ts';
import { JoinRequests } from '../collections/joinRequests.ts';
import { Players } from '../collections/players.ts';

// Mongo's refusal of an index that existing rows break, as the driver throws it. Any other
// failure (a missing right, a lost connection) is logged as it came, without the advice to
// remove rows.
function isDuplicateKey(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function warnNotCreated(what: string, error: unknown, advice: string) {
  const cause = `${what} not created: ${(error as Error).message}.`;
  console.warn(isDuplicateKey(error) ? `${cause} ${advice}` : cause);
}

export async function ensureIndexesAsync() {
  // One seat per account and game. Two joins for the same account at once would otherwise
  // both write a seat, and the account would play two robots; with the index the second
  // insert is refused, which the join reads as "already seated" (`takeSeatAsync` in
  // both/methods/games.ts). A database that already holds such a pair cannot build it: the
  // server starts without the index, as it always has, and says so.
  try {
    await Players.createIndexAsync({ gameId: 1, userId: 1 }, { unique: true });
  } catch (error) {
    warnNotCreated(
      'Unique index on players (gameId, userId)',
      error,
      'Remove the second player row of each account seated twice in a game and restart.'
    );
  }
  // One cards row per seat. A join and the deal write it as an upsert on `playerId`
  // (`writeCardsRowAsync` in collections/players.ts), and only a unique index keeps two
  // upserts at once from both inserting. Built or refused on its own, as above.
  try {
    await Cards.createIndexAsync({ playerId: 1 }, { unique: true });
  } catch (error) {
    warnNotCreated(
      'Unique index on cards (playerId)',
      error,
      'Remove the second cards row of each seat that has two and restart.'
    );
  }
  // The rest only make reads faster: a seat's hand and the deck, read many times in every
  // register of the turn chain; a game's join requests; a room's newest chat lines (the
  // `chat` publication); the last games to finish (`games`); and the started games the cron
  // sweeps read every minute. One that cannot be made costs speed, not correctness, so the
  // server starts without it and says so.
  type Keys = Record<string, 1 | -1>;
  const plain: [string, { createIndexAsync(keys: Keys): Promise<void> }, Keys][] = [
    ['cards', Cards, { gameId: 1, userId: 1 }],
    ['deck', Decks, { gameId: 1 }],
    ['joinRequests', JoinRequests, { gameId: 1 }],
    ['chat', Chat, { gameId: 1, submitted: -1 }],
    ['games', Games, { stopped: -1 }],
    ['games', Games, { started: 1, gamePhase: 1 }],
  ];
  for (const [name, collection, keys] of plain) {
    try {
      await collection.createIndexAsync(keys);
    } catch (error) {
      console.warn(
        `Index on ${name} ${JSON.stringify(keys)} not created: ${(error as Error).message}.`
      );
    }
  }
}
