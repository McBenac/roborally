import { Mongo } from 'meteor/mongo';
import { Any, AnyOf, ID, Optional } from 'meteor/jam:easy-schema';
import { BoardBox } from '../both/board_box.ts';
import { CardLogic } from '../both/cardlogic.ts';
import { Null } from '../both/easySchemaConfig.ts';
import { GameLogic } from '../both/gamelogic.ts';
import { GameState } from '../both/gamestate.ts';
import type { Doc, UpdateModifier } from '../both/schemas/infer.ts';
import { shuffle } from '../both/shuffle.ts';
import { Cards, type CardDoc } from './cards.ts';
import { Chat, nextSubmitted } from './chat.ts';
import { Decks, newDeck, type DeckDoc } from './deck.ts';
import { JoinRequests } from './joinRequests.ts';
import { IN_GAME, Players, type Player, type PlayerDoc } from './players.ts';

// [0, 1, ... count - 1] — the card ids of a full deck.
function indices(count: number) {
  return Array.from({ length: count }, (_, i) => i);
}

// ---------------------------------------------------------------------------
// Segment snapshots
// ---------------------------------------------------------------------------
//
// A segment is a stretch of server-driven steps with no human input inside it. A turn has
// two: play (every card in → five registers → repairs) and deal. The claim that enters a
// segment — any `$set` of `gamePhase` to PLAY or DEAL — stores the players, cards and deck
// as they are at that moment on the game document itself, and `GameState.resumeAsync` puts
// them back before it runs the segment again from its first step. That is what lets the
// handlers stay as they are: nothing inside a segment has to be idempotent.
//
// The snapshot is the whole of all three collections, the same in both segments. Nothing a
// player can do from the UI touches a player document while a segment runs — the power-down
// button and the card slots are only live before that player has submitted, and every
// living player has submitted before play starts — so there is nothing a restore could undo
// that it should not.

// What the `segmentSnapshot` field really holds. The schema says `Any` there on purpose
// (see the field's own comment below), so this interface — not the schema — is where the
// shape is written down, and `restoreSnapshotAsync` is the one place it is asserted.
export interface SegmentSnapshot {
  segment: string;
  takenAt: Date;
  players: PlayerDoc[];
  cards: CardDoc[];
  deck: DeckDoc | null;
}

// Evaluated at call time, never at load: `GameState` sits on the other side of an import
// cycle with this module.
//
// The predicate is what lets `takeSnapshotAsync` take a plain `string` for its segment; it
// cannot promise more than `string` because the phase value domains are still a later
// tightening pass.
function isSegmentEntry(phase: string | undefined): phase is string {
  return phase === GameState.PHASE.DEAL || phase === GameState.PHASE.PLAY;
}

// Own fields only — the collection transforms put their methods on the prototype.
function plain<T extends object>(doc: T): T {
  return { ...doc };
}

async function takeSnapshotAsync(game: GameDoc, segment: string): Promise<SegmentSnapshot> {
  const players = (await Players.find({ gameId: game._id }).fetchAsync()).map(plain);
  const cards = (await Cards.find({ gameId: game._id }).fetchAsync()).map(plain);
  const deck = await Decks.findOneAsync({ gameId: game._id });
  return { segment, takenAt: new Date(), players, cards, deck: deck ? plain(deck) : null };
}

// The document's fields and the transform's methods, merged: the interface carries the
// fields so `this` is typed inside the class, and `Object.create(Game.prototype)` below is
// what joins the two at runtime — the same prototype-not-constructor shape as before.
// `GameDoc` is declared with the schema further down, where the fields are.
// How many failed replays a game gets before the stalled-turn sweep in server/resume.ts
// stops picking it up. Without a cap a game whose replay cannot succeed is swept every
// minute for as long as a player stays online — one identical chat line a minute, forever —
// because a failed attempt has already touched `lastStepAt` on its way in. Three is enough
// to ride out a transient failure and few enough that a permanent one gives up while the
// players are still watching. Here rather than in server/ because the admin games screen
// shows a game at the cap as parked.
export const MAX_RESUME_ATTEMPTS = 3;

export interface Game extends GameDoc {}
export class Game {
  board() {
    return BoardBox.getBoard(this.boardName);
  }
  async playersAsync() {
    return await Players.find({ gameId: this._id, ...IN_GAME }).fetchAsync();
  }
  playerCnt() {
    return Players.find({ gameId: this._id }).count();
  }
  async playerCntAsync() {
    return await Players.find({ gameId: this._id, ...IN_GAME }).countAsync();
  }
  async isPlayerOnTileAsync(x: number, y: number) {
    let found: Player | null = null;
    const players = await this.playersAsync();
    for (const player of players) {
      if (player.position.x === x && player.position.y === y) {
        found = player;
      }
    }
    return found;
  }
  // Returns the line's id, for a caller that may have to take it back.
  async chatAsync(msg: string, debug_info?: string | number) {
    const id = await Chat.insertAsync({
      gameId: this._id,
      message: msg,
      submitted: nextSubmitted(),
    });
    if (debug_info != null) {
      msg += ` ${debug_info}`;
    }
    console.log(msg);
    return id;
  }
  // The compare-and-set that every write in the turn chain goes through. The selector
  // pins the game's `step`, so the write lands only if nothing else has advanced the game
  // since this instance was read, and `$inc: { step: 1 }` guarantees the update actually
  // modifies the document — Meteor's `updateAsync` resolves to a modifiedCount, so a write
  // that changed nothing is indistinguishable from one that matched nothing.
  //
  // `false` means another driver owns the game now. That is a normal outcome, not an
  // error: the caller returns and lets the winner carry on. `true` leaves this instance
  // current with what was written, so the caller can keep using it.
  //
  // Every game document carries `step` — seeded by createGame, backfilled at startup for
  // games already in flight — because a selector on a missing field can never match.
  // `$set` paths are plain field names for the same reason the instance is updated with a
  // bare Object.assign: nothing in the chain sets a dotted path.
  async advanceAsync(modifier: UpdateModifier<GameDoc> = {}) {
    const $set: Partial<GameDoc> = { ...(modifier.$set ?? {}), lastStepAt: new Date() };
    // Entering a segment: the claim carries the snapshot of this very moment, so no call
    // site has to remember to take one — none of the three DEAL entries can forget it.
    if (isSegmentEntry($set.gamePhase)) {
      $set.segmentSnapshot = await takeSnapshotAsync(this, $set.gamePhase);
    }
    const $inc: Record<string, number> = { ...(modifier.$inc ?? {}), step: 1 };
    const modified = await Games.updateAsync(
      { _id: this._id, step: this.step },
      { ...modifier, $set, $inc }
    );
    if (modified === 0) return false;
    Object.assign(this, $set);
    // The `$inc` keys are field names chosen by the call site, so the instance is updated
    // through a numeric view of itself: indexing `Game` by a plain string is not typed,
    // and the union `GameDoc[keyof GameDoc]` has no `+`.
    const counters = this as unknown as Record<string, number | undefined>;
    for (const [field, by] of Object.entries($inc)) counters[field] = (counters[field] ?? 0) + by;
    return true;
  }
  // A game ended off the board — a gone board, an admin's end, a game everyone left — has
  // no winner, and no `winnerUserId`, which server/highscores.ts reads as "no win here".
  // Ending is a transition, so it takes the claim like every other write in the turn
  // chain: a driver still inside the turn would otherwise write the game back to a live
  // phase, ENDED and live at once. Returns the claim's answer.
  async endAsync() {
    return await this.advanceAsync({
      $set: {
        gamePhase: GameState.PHASE.ENDED,
        winner: 'Nobody',
        stopped: Date.now(),
        // The clock stops with the game: the card panel counts down on `timer` alone.
        timer: -1,
        timerStartedAt: null,
      },
    });
  }
  // Put players, cards and deck back to where the current segment started. Whole-document
  // writes, so a field the crashed run added is gone again too. A document that no longer
  // exists (a player who left mid-turn) is skipped, never re-inserted. A player or cards row
  // younger than the snapshot is removed: the seats the deal gives an approved guest after
  // the DEAL claim took the snapshot, which the replayed deal gives again — kept, that robot's
  // first hand would be in its row and in the restored deck at once — and a seat taken while
  // the players program that the PLAY claim beat, which is going again anyway. When the
  // segment started with no deck at all — the very first deal — any deck the crashed run
  // created is removed, so the replayed deal builds a fresh full one instead of dealing from
  // a deck that already handed out cards the restored hands no longer hold.
  async restoreSnapshotAsync() {
    // The one place the snapshot's shape is asserted rather than derived, because the
    // schema says `Any` on the field on purpose. Not `| undefined`: the only caller,
    // `GameState.resumeAsync`, checks the snapshot is there and matches the phase first.
    const snapshot = this.segmentSnapshot as SegmentSnapshot;
    const playerIds = new Set(snapshot.players.map((doc) => doc._id));
    for (const player of await Players.find({ gameId: this._id }).fetchAsync()) {
      if (!playerIds.has(player._id)) await Players.removeAsync(player._id);
    }
    const cardsIds = new Set(snapshot.cards.map((doc) => doc._id));
    for (const cards of await Cards.find({ gameId: this._id }).fetchAsync()) {
      if (!cardsIds.has(cards._id)) await Cards.removeAsync(cards._id);
    }
    for (const doc of snapshot.players) {
      if (!(await Players.findOneAsync(doc._id))) continue;
      const { _id, ...fields } = doc;
      // A replacement leaves `_id` out — Mongo refuses to change it — and `Modifier<T>`
      // knows only "the whole document" or "$-operators", nothing in between.
      await Players.updateAsync(_id, fields as PlayerDoc);
    }
    for (const doc of snapshot.cards) {
      if (!(await Cards.findOneAsync(doc._id))) continue;
      const { _id, ...fields } = doc;
      // The same `_id`-less replacement as above.
      await Cards.updateAsync(_id, fields as CardDoc);
    }
    if (snapshot.deck) {
      const { _id, ...fields } = snapshot.deck;
      // And again, for the one deck.
      if (await Decks.findOneAsync(_id)) await Decks.updateAsync(_id, fields as DeckDoc);
    } else {
      await Decks.removeAsync({ gameId: this._id });
    }
  }
  // The `phase` argument is itself a claim: when it loses, another driver owns the game
  // and this one stops here instead of dispatching a phase it no longer holds.
  //
  // Each dispatch reads `GameState` at call time, never at load — it is on the other side
  // of an import cycle with this module.
  async nextPlayPhaseAsync(phase?: string) {
    if (phase != null && !(await this.setPlayPhaseAsync(phase))) return;
    return await GameState.nextPlayPhaseAsync(this._id);
  }
  async nextGamePhaseAsync(phase?: string) {
    if (phase != null && !(await this.setGamePhaseAsync(phase))) return;
    return await GameState.nextGamePhaseAsync(this._id);
  }
  async nextRespawnPhaseAsync(phase?: string) {
    if (phase != null && !(await this.setRespawnPhaseAsync(phase))) return;
    return await GameState.nextRespawnPhaseAsync(this._id);
  }
  // Each of these resolves to the claim's boolean — `false` means stop.
  async setPlayPhaseAsync(phase: string) {
    return await this.advanceAsync({ $set: { playPhase: phase } });
  }
  async setGamePhaseAsync(phase: string) {
    return await this.advanceAsync({ $set: { gamePhase: phase } });
  }
  async setRespawnPhaseAsync(phase: string) {
    return await this.advanceAsync({ $set: { respawnPhase: phase } });
  }
  async getDeckAsync() {
    const existingDeck = await Decks.findOneAsync({ gameId: this._id });
    if (existingDeck) {
      return existingDeck;
    }
    return await this.newDeckAsync();
  }
  // The deck this game deals from, fixed when it started. The fallback is for a game that
  // was already in flight before the field existed; `Meteor.startup` backfills those, so it
  // is only reached in the window before the first sweep.
  async deckSizeAsync() {
    return this.deckSize ?? CardLogic.deckSizeFor(await this.playerCntAsync());
  }
  async newDeckAsync() {
    const deckSize = await this.deckSizeAsync();
    // `newDeck`, not a bare object literal: an unsaved deck has to carry the same
    // prototype as a stored one so `getDeckAsync` hands every caller one shape, with
    // `saveAsync` on it either way.
    return newDeck({
      gameId: this._id,
      cards: indices(deckSize),
      optionCards: shuffle(Object.keys(CardLogic._option_cards)),
      discardedOptionCards: [],
    });
  }
  async startAnnounceAsync() {
    return await this.advanceAsync({ $set: { announce: true } });
  }
  async stopAnnounceAsync() {
    return await this.advanceAsync({ $set: { announce: false } });
  }
  async activePlayersAsync() {
    return await Players.find({
      gameId: this._id,
      needsRespawn: false,
      lives: { $gt: 0 },
      powerState: { $ne: GameLogic.OFF },
      ...IN_GAME,
    }).fetchAsync();
  }
  async livingPlayersAsync() {
    return await Players.find({
      gameId: this._id,
      lives: { $gt: 0 },
      ...IN_GAME,
    }).fetchAsync();
  }
  async playersOnBoardAsync() {
    return await Players.find({
      gameId: this._id,
      needsRespawn: false,
      lives: { $gt: 0 },
      ...IN_GAME,
    }).fetchAsync();
  }
  // Removing a game: the rows that belong to it, then the document itself. Children first,
  // because the game id is the only handle on them — a crash between the two leaves a game
  // with no rows, where the other order would leave rows nothing can reach. Every caller is
  // server-side; a started game is ended first, so no phase is live under the removal.
  // The rows go twice: a join that read the game before it went can still write its seat
  // and its chat line after the first pass. It finds the game gone when it checks again
  // (`takeSeatAsync` in both/methods/games.ts), and the second pass takes what it wrote.
  async removeWithChildrenAsync() {
    await removeChildrenAsync(this._id);
    await Games.removeAsync(this._id);
    await removeChildrenAsync(this._id);
  }
}

async function removeChildrenAsync(gameId: string) {
  await Chat.removeAsync({ gameId });
  await Cards.removeAsync({ gameId });
  await Players.removeAsync({ gameId });
  await Decks.removeAsync({ gameId });
  await JoinRequests.removeAsync({ gameId });
}

// The whole game document, not just what `createGame` inserts: the block above the divider
// is the insert literal, and everything below it arrives later through a `$set` — usually
// through `advanceAsync`. Both halves have to be here, because a snapshot restore writes
// player, card and deck documents whole and `advanceAsync` validates every modifier it
// builds; a field the schema does not name is refused by the database validator, which
// generates `additionalProperties: false`.
//
// `AnyOf(X, Null)` means the key is there and its value may be null. `Optional(X)` means
// the key may be missing. Nothing here says `Optional(AnyOf(X, Null))`: five fields used
// to, which gave them three states — absent, null, or a value — where every reader means
// two. `createGame` seeds them null and the startup backfill in server/backfill.ts fills them
// in on games that predate that, so "absent" is no longer reachable.
//
// `winnerUserId` is the one deliberate exception: it is absent when there is no winner and
// never null, because server/highscores.ts counts wins with an `$exists` filter.
const schema = {
  _id: ID,
  name: String,
  userId: String,
  author: String,
  // Epoch milliseconds, like Chat's. Not a Date.
  submitted: Number,
  started: Boolean,
  // GameState.PHASE.* / PLAY_PHASE.* / RESPAWN_PHASE.* — plain strings for now; the value
  // domains are a later tightening pass.
  gamePhase: String,
  playPhase: String,
  respawnPhase: String,
  // The register counter, 1..5.
  playPhaseCount: Number,
  programRound: Number,
  // The board's name, the key into `BoardBox.boards`. Not `board`: the transform's `board()`
  // method builds the Board, and the class-plus-interface merge cannot hold both under one name.
  boardName: String,
  min_player: Number,
  max_player: Number,
  // The owner's choice until the start: every programming phase runs a clock, of
  // `roundSeconds` (15, 30, 60 or 90). The length is kept while the option is off.
  timedRounds: Boolean,
  roundSeconds: Number,
  // Player _ids, popped one at a time by the respawn phase.
  waitingForRespawn: [String],
  announce: Boolean,
  // This register's cards, highest priority first; shifted empty as they play.
  cardsToPlay: [{ cardId: Number, playerId: String }],
  // The compare-and-set counter. Null at insert and in the startup backfill, so the very
  // first claim has something to compare against. See `advanceAsync` above.
  step: Number,
  lastStepAt: AnyOf(Date, Null),
  // Null until the programming timer is armed, and back to null when it stops.
  timerStartedAt: AnyOf(Date, Null),
  // Whose robot the respawn phase is placing, and who gets to place it.
  respawnPlayerId: AnyOf(String, Null),
  respawnUserId: AnyOf(String, Null),
  // When the clock on that robot's choices started; null while none runs. One clock for the
  // square and the direction together. See `autoRespawnIfTimedOutAsync` in both/gamestate.ts.
  respawnClockAt: AnyOf(Date, Null),
  // Respawn tiles offered to the player. `dir` only in the choose-direction round.
  selectOptions: AnyOf([{ x: Number, y: Number, dir: Optional(Number) }], Null),
  // The card currently being announced, one at a time as a register plays.
  announceCard: AnyOf({ cardId: Number, playerId: String }, Null),
  // --- everything below arrives later, through a $set ---
  //
  // Verbatim copies of Players, Cards and Decks documents, each already validated by its own
  // collection, and projected out of the games publication. Describing the nested shape
  // again here would mean keeping three other schemas in sync forever. `SegmentSnapshot`
  // above is the type-level description.
  segmentSnapshot: Optional(Any),
  // The size of the deck this game deals from, 84 or 126, written by the claim that starts
  // it. Stored rather than derived because the live player count drops when someone leaves
  // a started game, and the ids already dealt still belong to the original deck.
  deckSize: Optional(Number),
  // Whether the game had two players at once, written by the same claim and never turned
  // off. `false` keeps its win and its seats out of the rankings; absent is a game from
  // before the field, which counts as it always did.
  ranked: Optional(Boolean),
  // True once the owner turns join requests off. Absent or false, a guest may ask for a seat.
  joinRequestsClosed: Optional(Boolean),
  // The owner's one robot shape for every player, a ROBOT_SHAPES value. Absent, each robot
  // takes its player's own preference.
  robotShape: Optional(String),
  // The seats the owner wants, until the start. `max_player` is the lower of this and the
  // board's, and a board change recomputes it from here. Absent, the board's number holds.
  seatCap: Optional(Number),
  // The programming timer: -1 off, 1 running, 0 expired. Absent until the first deal, so
  // unlike `timerStartedAt` above it is genuinely two-state.
  timer: Optional(Number),
  // How many times a stalled-turn replay has failed for this game, counted by
  // server/resume.ts and cleared by a replay that gets through. Absent means none.
  resumeAttempts: Optional(Number),
  // A display name, or the 'Nobody' sentinel when a game ends with no winner.
  winner: Optional(String),
  winnerUserId: Optional(String),
  // Epoch milliseconds again.
  stopped: Optional(Number),
};

export type GameDoc = Doc<typeof schema>;

// `Mongo.Collection` rather than the `Meteor.Collection` alias — see the note in
// collections/chat.ts for why the alias silently ignores the schema.
export const Games = new Mongo.Collection<GameDoc, Game>('games', {
  schema,
  transform(doc) {
    const newInstance = Object.create(Game.prototype);
    return Object.assign(newInstance, doc);
  },
});
