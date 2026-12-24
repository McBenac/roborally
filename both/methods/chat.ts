import './config.ts';
import { createMethod } from 'meteor/jam:method';
import { chatMessageProblem } from '../chatMessage.ts';
import { GameState } from '../gamestate.ts';
import { getUsername } from '../permissions.ts';
import type { Doc } from '../schemas/infer.ts';
import { checkArgsWith, schemas } from '../schemas/methods.ts';
import { Chat } from '../../collections/chat.ts';
import { Games } from '../../collections/games.ts';
import type { GameDoc } from '../../collections/games.ts';

// How long a finished game's chat stays open, for the last words.
export const CHAT_GRACE_MS = 3 * 60_000;

/** When a game's chat closes, in epoch milliseconds; undefined while the game is on. */
export function chatClosesAt(game: Pick<GameDoc, 'gamePhase' | 'stopped'>) {
  if (game.gamePhase !== GameState.PHASE.ENDED) return undefined;
  // With no end time to count from, the chat counts as long closed.
  return (game.stopped ?? 0) + CHAT_GRACE_MS;
}

// Why a message cannot go into this game's chat now, or null when it can. A game removed while
// the message was on its way, or an id made up: the row would belong to nothing, and nothing
// would ever remove it.
function chatRefusal(game: Pick<GameDoc, 'gamePhase' | 'stopped'> | undefined) {
  if (!game) return new Meteor.Error(404, 'Game id not found!');
  const closesAt = chatClosesAt(game);
  if (closesAt !== undefined && Date.now() >= closesAt) {
    return new Meteor.Error(403, 'The chat for this game is closed.');
  }
  return null;
}

const CHAT_FIELDS = { fields: { gamePhase: 1, stopped: 1 } };

export const addMessage = createMethod({
  name: 'addMessage',
  // Sized against what a player can legitimately do: this one is typing. Meteor
  // rate-limits its own login and account methods and leaves the rest to the app, so the
  // seven methods a client can drive in a loop carry their own rule — the four that insert
  // documents, the one that drives the phase machine, the one that sends mail and the one
  // that checks a password.
  rateLimit: { limit: 5, interval: 5000 },
  validate: checkArgsWith(schemas.addMessage),
  async run({ message, gameId }: Doc<typeof schemas.addMessage>) {
    // `open: false` from ./config.ts, so the package's logged-in check has already run and
    // this cannot resolve to null — the `!` records the TypeError a missing user throws.
    const user = (await Meteor.userAsync())!;

    // The schema says `String`, which takes any length and the empty one; v1 of the schemas
    // uses plain types only, so the message's own rule stays here, shared with the chat box.
    const problem = chatMessageProblem(message);
    if (problem) throw new Meteor.Error(400, problem);

    if (gameId !== 'global') {
      const refusal = chatRefusal(await Games.findOneAsync(gameId, CHAT_FIELDS));
      if (refusal) throw refusal;
    }

    const id = await Chat.insertAsync({
      message: message.trim(),
      gameId,
      userId: user._id,
      author: getUsername(user),
      submitted: new Date().getTime(),
    });

    // Once more after the write: a removal of the game clears its chat before the game goes,
    // so a message written in between would outlive both. The cleanup job ends the game, which
    // closes its chat, before it clears anything.
    if (gameId !== 'global') {
      const refusal = chatRefusal(await Games.findOneAsync(gameId, CHAT_FIELDS));
      if (refusal) {
        await Chat.removeAsync(id);
        throw refusal;
      }
    }
  },
});
