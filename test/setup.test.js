// Tests for the fake itself. Everything else in the suite trusts FakeCollection to behave
// like Mongo, so the pieces that were added for a reason — rather than copied from the
// driver — get their own coverage here: $push, $in and $or, the refusal of a taken `_id`,
// exclusion projections and the crash hook the resumable-turn property test drives.
import { beforeEach, describe, expect, it } from 'vitest';
import { crashAtWrite, resetFakeCollections, SimulatedCrash, writeCount } from './setup.js';

const docs = new Meteor.Collection('scratch');
const others = new Meteor.Collection('scratch_others');

beforeEach(() => resetFakeCollections());

describe('$push', () => {
  it('creates the array when the field is missing', async () => {
    const id = await docs.insertAsync({ name: 'a' });
    await docs.updateAsync(id, { $push: { queue: 'p1' } });
    expect((await docs.findOneAsync(id)).queue).toEqual(['p1']);
  });

  it('appends to an existing array, in order', async () => {
    const id = await docs.insertAsync({ queue: ['p1'] });
    await docs.updateAsync(id, { $push: { queue: 'p2' } });
    await docs.updateAsync(id, { $push: { queue: 'p3' } });
    expect((await docs.findOneAsync(id)).queue).toEqual(['p1', 'p2', 'p3']);
  });

  it('pushes a subdocument and reaches a dotted path', async () => {
    const id = await docs.insertAsync({ state: {} });
    await docs.updateAsync(id, { $push: { 'state.log': { at: 1 } } });
    expect((await docs.findOneAsync(id)).state.log).toEqual([{ at: 1 }]);
  });

  it('throws on $each rather than half-implementing it', async () => {
    const id = await docs.insertAsync({ queue: [] });
    await expect(docs.updateAsync(id, { $push: { queue: { $each: [1, 2] } } })).rejects.toThrow(
      /unsupported \$push option/
    );
  });

  it('throws when the field is not an array', async () => {
    const id = await docs.insertAsync({ queue: 'not an array' });
    await expect(docs.updateAsync(id, { $push: { queue: 'p1' } })).rejects.toThrow(
      /\$push on non-array field/
    );
  });
});

describe('selector equality', () => {
  // Every stored document is a structuredClone, so a caller can never hold the stored
  // Date object; identity equality would make a Date in a selector match nothing, ever.
  it('compares Dates by value', async () => {
    const at = new Date(1_700_000_000_000);
    await docs.insertAsync({ at });

    expect(docs.find({ at: new Date(at.getTime()) }).count()).toBe(1);
    expect(docs.find({ at: new Date(at.getTime() + 1) }).count()).toBe(0);
    expect(docs.find({ at: at.getTime() }).count()).toBe(0); // a number is not a Date
  });

  // Mongo's range operators only order values of the same type; plain JS `<` coerces, and
  // `null < new Date()` is true. server/resume.ts selects on `lastStepAt: { $lt: cutoff }`
  // over games whose `lastStepAt` may still be null, and must find none of those.
  it('never orders null, a missing field or a number against a Date', async () => {
    const cutoff = new Date(1_700_000_000_000);
    await docs.insertAsync({ tag: 'null', at: null });
    await docs.insertAsync({ tag: 'missing' });
    await docs.insertAsync({ tag: 'number', at: 0 });
    await docs.insertAsync({ tag: 'older', at: new Date(cutoff.getTime() - 1) });
    const tags = async (selector) => (await docs.find(selector).fetchAsync()).map((d) => d.tag);

    expect(await tags({ at: { $lt: cutoff } })).toEqual(['older']);
    expect(await tags({ at: { $gt: new Date(0) } })).toEqual(['older']);
    expect(await tags({ at: { $lte: 0 } })).toEqual(['number']);
    expect(await tags({ at: { $gte: 0 } })).toEqual(['number']);
  });

  // The removal of a cards row in both/methods/games.ts takes the row only while it holds the
  // hand it was read with.
  it('matches an array whole, element for element and in order', async () => {
    await docs.insertAsync({ tag: 'hand', cards: [3, 1, 2] });
    await docs.insertAsync({ tag: 'empty', cards: [] });
    await docs.insertAsync({ tag: 'nested', cards: [[3, 1, 2], [4]] });
    const tags = async (selector) => (await docs.find(selector).fetchAsync()).map((d) => d.tag);

    expect(await tags({ cards: [3, 1, 2] })).toEqual(['hand', 'nested']);
    expect(await tags({ cards: [] })).toEqual(['empty']);
    expect(await tags({ cards: [1, 2, 3] })).toEqual([]);
    expect(await tags({ cards: [3, 1] })).toEqual([]);
  });
});

describe('$in and $or', () => {
  const tags = async (selector) => (await docs.find(selector).fetchAsync()).map((d) => d.tag);

  it('$in matches any listed value, and a listed null matches a missing field', async () => {
    await docs.insertAsync({ tag: 'a', status: 'pending' });
    await docs.insertAsync({ tag: 'b', status: 'approved' });
    await docs.insertAsync({ tag: 'c', status: 'denied' });
    await docs.insertAsync({ tag: 'd' });

    expect(await tags({ status: { $in: ['pending', 'approved'] } })).toEqual(['a', 'b']);
    expect(await tags({ status: { $in: ['denied', null] } })).toEqual(['c', 'd']);
    expect(await tags({ status: { $in: [] } })).toEqual([]);
  });

  it('$in throws on anything but an array of plain values', async () => {
    await docs.insertAsync({ status: 'pending' });

    expect(() => docs.find({ status: { $in: 'pending' } }).fetch()).toThrow(/needs an array/);
    expect(() => docs.find({ status: { $in: [{ a: 1 }] } }).fetch()).toThrow(/plain values/);
  });

  it('$or matches when any branch does, alongside the other keys', async () => {
    await docs.insertAsync({ tag: 'a', gameId: 'g1', status: 'pending', userId: 'u1' });
    await docs.insertAsync({ tag: 'b', gameId: 'g1', status: 'denied', userId: 'u2' });
    await docs.insertAsync({ tag: 'c', gameId: 'g1', status: 'denied', userId: 'u3' });
    await docs.insertAsync({ tag: 'd', gameId: 'g2', status: 'pending', userId: 'u2' });

    expect(await tags({ gameId: 'g1', $or: [{ status: 'pending' }, { userId: 'u2' }] })).toEqual([
      'a',
      'b',
    ]);
  });

  it('throws on an empty $or and on any other top-level operator', async () => {
    await docs.insertAsync({ status: 'pending' });

    expect(() => docs.find({ $or: [] }).fetch()).toThrow(/non-empty array/);
    expect(() => docs.find({ $and: [{ status: 'pending' }] }).fetch()).toThrow(
      /unsupported query operator "\$and"/
    );
  });
});

describe('a taken _id', () => {
  it('is refused on insert, as Mongo refuses it, and the first document stays', async () => {
    await docs.insertAsync({ _id: 'g1:u1', n: 1 });

    await expect(docs.insertAsync({ _id: 'g1:u1', n: 2 })).rejects.toMatchObject({ code: 11000 });
    expect((await docs.findOneAsync('g1:u1')).n).toBe(1);
  });

  it('is refused on an upsert whose selector matches nothing', async () => {
    await docs.insertAsync({ _id: 'g1:u1', status: 'denied' });

    await expect(
      docs.upsertAsync({ _id: 'g1:u1', status: 'pending' }, { $set: { n: 1 } })
    ).rejects.toMatchObject({ code: 11000 });
    expect(await docs.findOneAsync('g1:u1')).toEqual({ _id: 'g1:u1', status: 'denied' });
  });
});

describe('field projection', () => {
  it('excludes the named field and keeps the rest', async () => {
    await docs.insertAsync({ name: 'a', snapshot: { big: true }, step: 3 });
    expect(docs.findOne({}, { fields: { snapshot: 0 } })).toEqual({
      _id: 'scratch_1',
      name: 'a',
      step: 3,
    });
  });

  it('excludes a dotted path and drops _id when asked', async () => {
    await docs.insertAsync({ state: { keep: 1, drop: 2 } });
    expect(docs.findOne({}, { fields: { 'state.drop': 0, _id: 0 } })).toEqual({
      state: { keep: 1 },
    });
  });

  it('still supports inclusion', async () => {
    await docs.insertAsync({ name: 'a', snapshot: { big: true } });
    expect(docs.findOne({}, { fields: { name: 1 } })).toEqual({ _id: 'scratch_1', name: 'a' });
  });

  it('throws when inclusion and exclusion are mixed', async () => {
    await docs.insertAsync({ name: 'a', snapshot: {} });
    expect(() => docs.findOne({}, { fields: { name: 1, snapshot: 0 } })).toThrow(
      /cannot mix inclusion and exclusion/
    );
  });
});

describe('the crash hook', () => {
  it('counts every async mutator, across collections', async () => {
    expect(writeCount()).toBe(0);
    const id = await docs.insertAsync({ n: 1 });
    await others.insertAsync({ n: 2 });
    await docs.updateAsync(id, { $inc: { n: 1 } });
    await docs.removeAsync(id);
    expect(writeCount()).toBe(4);
  });

  it('counts an upsert once, whether it inserts or updates', async () => {
    await docs.upsertAsync({ key: 'k' }, { $set: { n: 1 } });
    await docs.upsertAsync({ key: 'k' }, { $set: { n: 2 } });
    expect(writeCount()).toBe(2);
    expect((await docs.findOneAsync({ key: 'k' })).n).toBe(2);
  });

  it('crashing before a write leaves the document untouched', async () => {
    const id = await docs.insertAsync({ n: 1 });
    crashAtWrite(2, 'before');
    await expect(docs.updateAsync(id, { $set: { n: 99 } })).rejects.toThrow(SimulatedCrash);
    expect((await docs.findOneAsync(id)).n).toBe(1);
  });

  it('crashing after a write applies it first', async () => {
    const id = await docs.insertAsync({ n: 1 });
    crashAtWrite(2, 'after');
    await expect(docs.updateAsync(id, { $set: { n: 99 } })).rejects.toThrow(SimulatedCrash);
    expect((await docs.findOneAsync(id)).n).toBe(99);
  });

  it('fires on exactly the armed write and lets the others through', async () => {
    crashAtWrite(2, 'before');
    await docs.insertAsync({ n: 1 });
    await expect(docs.insertAsync({ n: 2 })).rejects.toThrow(SimulatedCrash);
    await docs.insertAsync({ n: 3 });
    expect(
      docs
        .find({})
        .fetch()
        .map((d) => d.n)
    ).toEqual([1, 3]);
  });

  it('disarms on crashAtWrite(null) and on a reset, which also zeroes the counter', async () => {
    crashAtWrite(1, 'before');
    crashAtWrite(null);
    await docs.insertAsync({ n: 1 });

    crashAtWrite(2, 'before');
    resetFakeCollections();
    expect(writeCount()).toBe(0);
    await docs.insertAsync({ n: 1 });
    await docs.insertAsync({ n: 2 });
    expect(writeCount()).toBe(2);
  });

  it('rejects a "when" it does not understand', () => {
    expect(() => crashAtWrite(1, 'during')).toThrow(/"before" or "after"/);
  });
});
