// The one draw a Player makes on its own: a powered-down robot whose new damage locks a
// slot takes that slot's card straight off the deck. Pinned here because the deck cannot
// run out in a real game, so the guard has no other cover.
import { beforeEach, describe, expect, it } from 'vitest';
import { resetFakeCollections } from '../setup.js';
import { GameLogic } from '../../both/gamelogic.ts';
import { Decks } from '../../collections/deck.ts';
import { Cards } from '../../collections/cards.ts';
import { Players } from '../../collections/players.ts';
import { insertGame, insertPlayer, insertCards, insertDeck } from '../helpers/fixtures.js';

beforeEach(() => resetFakeCollections());

describe('discardOptionCardAsync', () => {
  it('drops a card whose name has left the option deck, leaving the pile alone', async () => {
    const game = await insertGame();
    // A name no longer in the catalogue, as a game already in flight would still hold.
    const player = await insertPlayer(game._id, { optionCards: { dual_processor: true } });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await player.discardOptionCardAsync('dual_processor');

    expect(player.optionCards).toEqual({});
    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.discardedOptionCards).toEqual([]);
  });

  it('discards a card the deck still has by its id', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, { optionCards: { extra_memory: true } });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await player.discardOptionCardAsync('extra_memory');

    const deck = await Decks.findOneAsync({ gameId: game._id });
    expect(deck.discardedOptionCards).toEqual(['extra_memory']);
  });

  // However the coat goes, the points it soaked go with it: the next coat this player
  // draws starts from three.
  it('forgets the points an ablative coat has soaked', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      optionCards: { ablative_coat: true },
      ablativeCoat: 2,
    });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await player.discardOptionCardAsync('ablative_coat');

    expect(player.ablativeCoat).toBeNull();
    expect((await Players.findOneAsync(player._id)).ablativeCoat).toBeNull();
  });
});

describe('addDamageAsync', () => {
  it('throws when a newly locked slot has no card left to draw', async () => {
    const game = await insertGame();
    // damage 4 -> 5 locks the first slot, and a powered-down robot has no hand to fill it
    const player = await insertPlayer(game._id, { powerState: GameLogic.OFF, damage: 4 });
    await insertCards(player._id, game._id);
    await insertDeck(game._id, { cards: [] });

    await expect(player.addDamageAsync(1)).rejects.toThrow(`Deck exhausted for game ${game._id}`);
  });

  // The tenth point destroys the robot, and the death check after the hit hands every
  // register back. A slot locked by that point would be a sixth, at index -1, outside the
  // five that go back, and its card would leave the game.
  it('locks no register on the hit that takes a powered-down robot to ten damage', async () => {
    const game = await insertGame();
    const locked = [1, 2, 3, 4, 5];
    const player = await insertPlayer(game._id, {
      powerState: GameLogic.OFF,
      damage: 9,
      cards: [...locked],
    });
    await insertCards(player._id, game._id, { chosenCards: [...locked] });
    await insertDeck(game._id, { cards: [101, 102, 103] });

    await player.addDamageAsync(1);

    expect(player.damage).toBe(10);
    expect(player.lockedCnt()).toBe(GameLogic.CARD_SLOTS);
    expect(player.notLockedCnt()).toBe(0);
    expect((await Decks.findOneAsync({ gameId: game._id })).cards).toEqual([101, 102, 103]);
    const cardsDoc = await Cards.findOneAsync({ playerId: player._id });
    expect(Object.keys(cardsDoc.chosenCards)).toEqual(['0', '1', '2', '3', '4']);
    expect(cardsDoc.chosenCards).toEqual(locked);
    expect(Object.keys(player.cards)).toEqual(['0', '1', '2', '3', '4']);
    expect((await Players.findOneAsync(player._id)).cards).toEqual(locked);
  });
});

describe('addDamageAsync with an ablative coat', () => {
  // The card: "Absorbs the next 30% damage" — three points of damage, however many hits
  // they come in.
  it('soaks every point of a hit while the coat has room for them', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      optionCards: { ablative_coat: true },
      ablativeCoat: null,
    });
    await insertDeck(game._id);

    await player.addDamageAsync(2);

    expect(player.damage).toBe(0);
    const doc = await Players.findOneAsync(player._id);
    expect(doc.ablativeCoat).toBe(2);
    expect(doc.optionCards).toEqual({ ablative_coat: true });
  });

  it('takes what is left of the coat from a larger sum and passes the rest on', async () => {
    const game = await insertGame();
    const player = await insertPlayer(game._id, {
      optionCards: { ablative_coat: true },
      ablativeCoat: 1,
    });
    await insertDeck(game._id, { optionCards: [], discardedOptionCards: [] });

    await player.addDamageAsync(4);

    expect(player.damage).toBe(2);
    const doc = await Players.findOneAsync(player._id);
    expect(doc.ablativeCoat).toBeNull();
    expect(doc.optionCards).toEqual({});
    expect((await Decks.findOneAsync({ gameId: game._id })).discardedOptionCards).toEqual([
      'ablative_coat',
    ]);
  });
});
