// The register methods against a hostile caller: what a program may hold, and when.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../helpers/server.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { insertCards, insertGame, insertPlayer } from '../helpers/fixtures.js';
import { CardLogic } from '../../both/cardlogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Cards } from '../../collections/cards.ts';
import { Games } from '../../collections/games.ts';
import { Players } from '../../collections/players.ts';

const call = (name, ...args) => Meteor.callAsync(name, ...args);
const HAND = [6, 7, 8, 9, 10, 11, 12, 13, 14];
const EMPTY = [-1, -1, -1, -1, -1];

let game;
let player;

beforeEach(async () => {
  vi.restoreAllMocks();
  resetFakeCollections();
  const user = await loginAs();
  game = await insertGame();
  player = await insertPlayer(game._id, { userId: user._id });
  await insertCards(player._id, game._id, { userId: user._id, handCards: [...HAND] });
});

const chosen = async () => (await Cards.findOneAsync({ playerId: player._id })).chosenCards;
const count = async () => (await Players.findOneAsync(player._id)).chosenCardsCnt;
const select = (card, index) => call('selectCard', { gameId: game._id, card, index });
const deselect = (index) => call('deselectCard', { gameId: game._id, index });

describe('selectCard and deselectCard', () => {
  it('program and clear a register from the hand', async () => {
    expect(await select(6, 0)).toEqual([6, -1, -1, -1, -1]);
    await select(7, 1);
    expect(await count()).toBe(2);

    await deselect(0);
    expect(await chosen()).toEqual([-1, 7, -1, -1, -1]);
    expect(await count()).toBe(1);

    await call('deselectAllCards', { gameId: game._id });
    expect(await chosen()).toEqual(EMPTY);
    expect(await count()).toBe(0);
  });

  it('ignore a card that is not in the hand', async () => {
    for (const card of [83, 6.5, 1e9, NaN, -1, -2]) await select(card, 0);

    expect(await chosen()).toEqual(EMPTY);
    expect(await count()).toBe(0);
  });

  it('ignore a card that is already in a register', async () => {
    await select(6, 0);
    await select(6, 1);

    expect(await chosen()).toEqual([6, -1, -1, -1, -1]);
  });

  it('ignore an index that is not an open register', async () => {
    // Six damage locks the last two registers.
    await Players.updateAsync(player._id, { $set: { damage: 6 } });
    for (const index of [-1, 0.5, 3, 5, NaN]) {
      await select(6, index);
      await deselect(index);
    }

    expect(await chosen()).toEqual(EMPTY);
    expect(await count()).toBe(0);
  });

  it('change nothing once the player submitted, or outside the program phase', async () => {
    await select(6, 0);
    const tryAll = async () => {
      await select(7, 0);
      await select(7, 1);
      await deselect(0);
      await call('deselectAllCards', { gameId: game._id });
      expect(await chosen()).toEqual([6, -1, -1, -1, -1]);
    };

    await Players.updateAsync(player._id, { $set: { submitted: true } });
    await tryAll();

    await Players.updateAsync(player._id, { $set: { submitted: false } });
    await Games.updateAsync(game._id, { $set: { gamePhase: GameState.PHASE.PLAY } });
    await tryAll();
  });

  it('lose to a submit that lands while they run', async () => {
    for (let i = 0; i < 5; i++) await select(HAND[i], i);
    const stale = await Players.findOneAsync(player._id);
    const update = Cards.updateAsync.bind(Cards);
    // The submit slips in between the read and the write of the register.
    vi.spyOn(Cards, 'updateAsync').mockImplementationOnce(async (...args) => {
      await CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));
      return update(...args);
    });

    await stale.chooseCardAsync(14, 0);

    expect(await chosen()).toEqual(HAND.slice(0, 5));
    expect(await count()).toBe(5);
  });

  it('change nothing between the check of a submit and its mark', async () => {
    for (let i = 0; i < 5; i++) await select(HAND[i], i);
    const unmarked = await Players.findOneAsync(player._id);
    await CardLogic.markSubmittedAsync(await Players.findOneAsync(player._id));

    await unmarked.chooseCardAsync(14, 0);
    await unmarked.unchooseCardAsync(0);

    expect(await chosen()).toEqual(HAND.slice(0, 5));
  });
});
