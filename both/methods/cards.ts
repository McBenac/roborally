import './config.ts';
import { createMethod } from 'meteor/jam:method';
import { CardLogic, takenFromHand } from '../cardlogic.ts';
import { GameLogic } from '../gamelogic.ts';
import { GameState } from '../gamestate.ts';
import type { Doc } from '../schemas/infer.ts';
import { checkArgsWith, schemas } from '../schemas/methods.ts';
import { Cards } from '../../collections/cards.ts';
import { Games } from '../../collections/games.ts';
import { Players, type Player } from '../../collections/players.ts';

// The card surface: the three register-selection methods, the submit, and the power-down
// toggle.
//
// `selectCard`, `deselectCard` and `deselectAllCards` are the only methods in the app that
// ask for `serverOnly: false`, and that opt-in is the reason this module is shared code
// rather than server code. Their bodies run twice — once against minimongo the moment the
// click lands, which is what fills the register slot without waiting for the round trip,
// and once for real on the server, whose write then replaces the simulated one. Everything
// else here takes the app-wide `serverOnly: true` from ./config.ts and runs on the server
// only, `playCards` and `togglePowerDown` included.
//
// A simulated body may therefore touch nothing the browser does not have. `Players`, the
// `Cards` doc that `chooseCardAsync` writes through, and the game itself (`games`, or
// `game` for an older one) all arrive on subscriptions every client on /board/:id holds; a
// server-only import, or a collection the client cannot see, would throw inside the stub —
// and with `throwStubExceptions` on by default that rejects the call before the server
// hears about it.

// The caller's robot and cards, if its program may still change: the players are
// programming and this one has not submitted. The turn plays the registers as they stand,
// so a stale tab or a hand-made call after the submit would rewrite a verified program.
// A submit cut short between its card write and `submitted: true` counts as submitted
// too: its registers are out of the hand, and taking one out of a register would drop it
// from the game. No robot, or no game, is the silent no-op it has always been.
async function programmerAsync(gameId: string) {
  // Every method here is `open: false` (./config.ts), so the logged-in check has already
  // run — in the stub as well as on the server — and there is a user id to query on.
  const player = await Players.findOneAsync({ gameId, userId: Meteor.userId()! });
  const game = await Games.findOneAsync(gameId);
  if (!player || !game) return null;
  const cards = await Cards.findOneAsync({ playerId: player._id });
  if (
    game.gamePhase !== GameState.PHASE.PROGRAM ||
    player.submitted ||
    takenFromHand(cards, player.notLockedCnt()).length > 0
  ) {
    throw new Meteor.Error(409, 'The program can only be changed while programming.');
  }
  return { player, cards };
}

// A register the player may fill: damage locks the last ones, and their cards stay.
function checkRegister(player: Player, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= player.notLockedCnt()) {
    throw new Meteor.Error(400, 'There is no such register to change.');
  }
}

export const selectCard = createMethod({
  name: 'selectCard',
  serverOnly: false,
  validate: checkArgsWith(schemas.selectCard),
  async run({ gameId, card, index }: Doc<typeof schemas.selectCard>) {
    const programmer = await programmerAsync(gameId);
    if (!programmer) return;
    const { player, cards } = programmer;
    checkRegister(player, index);
    // The submit's verify used to be the only check, and it runs once, at the submit.
    if (!cards?.handCards.includes(card)) {
      throw new Meteor.Error(400, 'That card is not in your hand.');
    }
    await player.chooseCardAsync(cards, card, index);
    return await player.getChosenCardsAsync();
  },
});

export const deselectCard = createMethod({
  name: 'deselectCard',
  serverOnly: false,
  validate: checkArgsWith(schemas.deselectCard),
  async run({ gameId, index }: Doc<typeof schemas.deselectCard>) {
    const programmer = await programmerAsync(gameId);
    if (!programmer) return;
    const { player, cards } = programmer;
    checkRegister(player, index);
    if (cards) await player.unchooseCardsAsync(cards, [index]);
    return await player.getChosenCardsAsync();
  },
});

export const deselectAllCards = createMethod({
  name: 'deselectAllCards',
  serverOnly: false,
  validate: checkArgsWith(schemas.deselectAllCards),
  async run({ gameId }: Doc<typeof schemas.deselectAllCards>) {
    const programmer = await programmerAsync(gameId);
    if (!programmer) return;
    const { player, cards } = programmer;
    // One write for every open register, against the row as it was checked.
    const open = Array.from({ length: player.notLockedCnt() }, (_, i) => i);
    if (cards) await player.unchooseCardsAsync(cards, open);
  },
});

export const playCards = createMethod({
  name: 'playCards',
  // Once per turn plus the occasional retry after a reconnect.
  rateLimit: { limit: 5, interval: 5000 },
  validate: checkArgsWith(schemas.playCards),
  async run({ gameId, programRound }: Doc<typeof schemas.playCards>) {
    const game = await Games.findOneAsync(gameId);
    // Logged in, as in selectCard above.
    const player = await Players.findOneAsync({ gameId, userId: Meteor.userId()! });
    if (!game || !player) throw new Meteor.Error(404, `Game/Player not found! ${gameId}`);

    // A submit can arrive a whole turn late — a Meteor retry after a reconnect —
    // and execute against the NEXT program phase, where `submitted` has been reset and
    // the check below passes again. The round number pins a submission to the turn
    // the client actually saw.
    if (programRound !== game.programRound) {
      throw new Meteor.Error(409, 'This submission was for a previous turn.');
    }

    if (player.submitted) {
      console.warn('Player already submitted his cards.');
      return;
    }

    // The round number does not move until the deal is over, and the deal has already
    // reset `submitted`: a late submit landing inside it would pass both checks above.
    // Behind the already-submitted return on purpose: the card panel shows a rejection in
    // a dialog, and a duplicate that lands while the turn plays has always been silent.
    if (game.gamePhase !== GameState.PHASE.PROGRAM) {
      throw new Meteor.Error(409, 'Cards can only be submitted while programming.');
    }

    // Filling empty slots with random cards is the timeout penalty, not a player
    // choice: outside the expired-timer window an incomplete program can only be a
    // stale or hand-crafted call, so refuse it rather than submit five random cards.
    if (
      !player.isPoweredDown() &&
      (player.chosenCardsCnt ?? 0) < GameLogic.CARD_SLOTS &&
      game.timer !== 0
    ) {
      throw new Meteor.Error(403, 'Not all program slots are filled.');
    }

    await player.chatAsync('submitted cards');
    // The final submit awaits the whole turn, and Meteor runs one call per connection at a
    // time: without the unblock, this player's chat waits for the robots to stop moving.
    await CardLogic.submitCardsAsync(player, () => this.unblock());
  },
});

export const togglePowerDown = createMethod({
  name: 'togglePowerDown',
  validate: checkArgsWith(schemas.togglePowerDown),
  async run({ gameId }: Doc<typeof schemas.togglePowerDown>) {
    const game = await Games.findOneAsync(gameId);
    // Logged in, as in selectCard above.
    const player = await Players.findOneAsync({ gameId, userId: Meteor.userId()! });
    if (!game || !player) throw new Meteor.Error(404, `Game/Player not found! ${gameId}`);

    // Mirrors the guard the button already sits behind in the card panel. A direct call
    // mid-turn would land, and a segment replay after a restart would then revert it.
    if (game.gamePhase !== GameState.PHASE.PROGRAM || player.submitted) {
      throw new Meteor.Error(409, 'Power down can only be changed while programming.');
    }

    // A robot still powered down holds no hand — the deal skipped it so the stay-down
    // choice is made blind. Powering up is what earns this turn's cards.
    const wasPoweredDown = player.isPoweredDown();
    const powerState = await player.togglePowerDownAsync();
    // Another tab of this player changed it first, and dealt if that was the power-up.
    if (powerState === null) return (await Players.findOneAsync(player._id))?.powerState;
    if (wasPoweredDown && powerState === GameLogic.ON) {
      await CardLogic.dealCardsAsync(game, player);
    }
    return powerState;
  },
});
