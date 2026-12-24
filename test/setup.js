// Vitest setupFile: makes the game model and the server importable outside Meteor.
//
// Needed because even "pure" classes like Tile transitively import collections, and a
// collection constructs at module-body time — without a Meteor global those imports throw.
// The collections construct through `new Mongo.Collection(...)`, because jam:easy-schema
// wraps `Mongo` and not the `Meteor.Collection` alias, so test/stubs/meteor-mongo.js
// resolves `meteor/mongo` and hands back the `Meteor.Collection` this file installs below.
//
// FakeCollection is a real (if minimal) in-memory Mongo-alike rather than an inert
// stub: CardLogic/GameLogic/GameState tests drive genuine read-mutate-updateAsync
// round trips through Games/Players/Cards/Decks, the same way the app does. Only the
// operators actually used by both/, collections/ and server/ are implemented (equality,
// dotted paths, $gt/$gte/$lt/$lte/$ne/$exists/$not/$in, a top-level $or,
// $set/$inc/$unset/$push on write, $setOnInsert on an upsert, sort/skip/limit
// and an all-inclusion or all-exclusion `fields` on find) —
// anything wider throws loudly rather than silently mismatching.
//
// The second half of this file is the server harness: Meteor.methods/publish/startup
// capture what server/ registers instead of discarding it, Meteor.callAsync dispatches
// to a real handler, and loginAs() supplies the current user that every method's auth
// branch reads. That is what lets test/server/*.test.js drive the actual production
// handlers rather than a reimplementation of them.

import { AsyncLocalStorage } from 'node:async_hooks';

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null) cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

// Deletes what a dotted path names, doing nothing when the path does not reach a
// document. Used by the exclusion projections in project().
function unsetPath(obj, path) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur == null || typeof cur !== 'object') return;
    cur = cur[keys[i]];
  }
  if (cur != null && typeof cur === 'object') delete cur[keys[keys.length - 1]];
}

// Mongo resolves a dotted path through arrays of subdocuments: `{'emails.address': x}`
// matches when ANY element of `emails` has that address (both/methods/accounts.ts's
// resendVerificationEmail relies on this). Returns every candidate value the path
// reaches — one entry for a plain nested field, N for an array, none when an array
// holds no element carrying the key.
function getPathValues(obj, path) {
  let current = [obj];
  for (const key of path.split('.')) {
    const next = [];
    for (const value of current) {
      if (value == null) continue;
      if (Array.isArray(value)) {
        for (const element of value) {
          if (element != null && typeof element === 'object' && key in element) {
            next.push(element[key]);
          }
        }
      } else if (typeof value === 'object') {
        next.push(value[key]);
      }
    }
    current = next;
  }
  return current;
}

// Mongo's range operators only order values of the same type: null and a missing field
// never satisfy `{ $lt: <Date> }`, and a Date never satisfies `{ $lt: 5 }`. Plain JS `<`
// would coerce both (`null < new Date()` is true). The sweep in server/resume.ts relies
// on the first: a game whose `lastStepAt` is still null is never "stalled".
function ordered(v, bound) {
  if (v == null || bound == null) return false;
  if (v instanceof Date || bound instanceof Date) {
    return v instanceof Date && bound instanceof Date;
  }
  return typeof v === typeof bound;
}

function matchesSelector(doc, selector) {
  if (typeof selector === 'string') return doc._id === selector;
  return Object.entries(selector).every(([key, cond]) => {
    if (key === '$or') {
      if (!Array.isArray(cond) || cond.length === 0) {
        throw new Error('FakeCollection: $or needs a non-empty array');
      }
      return cond.some((branch) => matchesSelector(doc, branch));
    }
    // Read as a field path, any other top-level operator would match nothing, silently.
    if (key.startsWith('$')) {
      throw new Error(`FakeCollection: unsupported query operator "${key}"`);
    }
    return matchesCondition(getPathValues(doc, key), cond);
  });
}

// One field's condition against every value the path reached. Split out of
// matchesSelector so that `$not` can recurse into it.
function matchesCondition(values, cond) {
  // Positive operators match when SOME candidate satisfies them; the negative ones are
  // the negation of that, which is how Mongo defines them over arrays.
  const some = (predicate) => values.some(predicate);
  // Dates compare by value, as in Mongo, and must be caught before the operator branch:
  // a Date is an object with no own keys, so down there it would read as an empty set
  // of operators and match every document. Every stored document is a structuredClone
  // of what was inserted, so a caller can never hold the stored Date object itself —
  // the guarded `timer: 0` write in both/cardlogic.ts pins `timerStartedAt` this way.
  if (cond instanceof Date) {
    return some((v) => v instanceof Date && v.getTime() === cond.getTime());
  }
  // A whole array matches one with the same values in the same order.
  if (Array.isArray(cond)) {
    return some(
      (v) => Array.isArray(v) && v.length === cond.length && v.every((x, i) => x === cond[i])
    );
  }
  if (cond && typeof cond === 'object') {
    return Object.entries(cond).every(([op, opVal]) => {
      switch (op) {
        case '$gt':
          return some((v) => ordered(v, opVal) && v > opVal);
        case '$gte':
          return some((v) => ordered(v, opVal) && v >= opVal);
        case '$lt':
          return some((v) => ordered(v, opVal) && v < opVal);
        case '$lte':
          return some((v) => ordered(v, opVal) && v <= opVal);
        case '$ne':
          // $ne is the negation of $eq, so it inherits $eq's treatment of null:
          // `{f: {$ne: 'x'}}` matches a document missing `f`, but `{f: {$ne: null}}`
          // does *not* — "not null" also means "present". server/highscores.ts relies
          // on the first (see its test) and client/views/chat/ChatPanel.tsx on the second.
          return opVal === null ? !some((v) => v == null) : !some((v) => v === opVal);
        case '$exists':
          return some((v) => v !== undefined) === opVal;
        case '$in':
          // Equality against each listed value, so a listed null matches a missing field
          // and a Date matches by value, as in Mongo. A subdocument would need Mongo's
          // exact-match rule, which nothing here implements.
          if (!Array.isArray(opVal)) throw new Error('FakeCollection: $in needs an array');
          return opVal.some((wanted) => {
            if (wanted !== null && typeof wanted === 'object' && !(wanted instanceof Date)) {
              throw new Error('FakeCollection: $in takes plain values only');
            }
            return matchesCondition(values, wanted);
          });
        case '$not':
          // The negation of the inner condition, so it also matches a document missing
          // the field — `{f: {$not: {$gte: 3}}}` matches one with no `f` at all. The
          // uncapped-games selector in server/resume.ts relies on exactly that.
          return !matchesCondition(values, opVal);
        default:
          throw new Error(`FakeCollection: unsupported query operator "${op}"`);
      }
    });
  }
  // Mongo treats `{field: null}` as "null or missing", which is how
  // client/views/game/GameList.tsx and CreateGameForm.tsx select the games that have no winner yet.
  if (cond === null) return some((v) => v == null);
  return some((v) => v === cond);
}

// Mongo sort spec: { field: 1 | -1 }, applied left to right. Array.prototype.sort is
// stable, so equal keys keep insertion order — same as an unindexed Mongo sort in
// practice, and what the publication tests assert against.
function sortDocs(docs, spec) {
  const entries = Object.entries(spec);
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = getPath(a, field);
      const bv = getPath(b, field);
      if (av === bv) continue;
      if (av === undefined) return 1;
      if (bv === undefined) return -1;
      return (av < bv ? -1 : 1) * (dir < 0 ? -1 : 1);
    }
    return 0;
  });
}

// `inserting` is an upsert's insert, the one write `$setOnInsert` applies to.
function applyModifier(doc, modifier, { inserting = false } = {}) {
  const hasOperators = Object.keys(modifier).some((k) => k.startsWith('$'));
  if (!hasOperators) {
    // Whole-document replace, Meteor-style: keep _id, replace every other own field.
    const { _id } = doc;
    for (const key of Object.keys(doc)) delete doc[key];
    Object.assign(doc, modifier);
    doc._id = _id;
    return;
  }
  for (const [op, fields] of Object.entries(modifier)) {
    switch (op) {
      case '$set':
        for (const [path, value] of Object.entries(fields)) setPath(doc, path, value);
        break;
      case '$setOnInsert':
        if (!inserting) break;
        for (const [path, value] of Object.entries(fields)) setPath(doc, path, value);
        break;
      case '$inc':
        for (const [path, value] of Object.entries(fields)) {
          setPath(doc, path, (getPath(doc, path) || 0) + value);
        }
        break;
      // Value ignored, as in Mongo. Nothing is created for a path that is not there.
      case '$unset':
        for (const path of Object.keys(fields)) unsetPath(doc, path);
        break;
      // Single-value form only. `$each` brings `$slice`/`$sort`/`$position` with it, and
      // a half-implemented one of those is exactly the silent mismatch this fake exists
      // to avoid — so an options object throws. A plain subdocument still pushes fine;
      // only a `$`-prefixed key marks the value as options.
      case '$push':
        for (const [path, value] of Object.entries(fields)) {
          if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const options = Object.keys(value).filter((k) => k.startsWith('$'));
            if (options.length) {
              throw new Error(
                `FakeCollection: unsupported $push option(s) "${options.join(', ')}"`
              );
            }
          }
          const current = getPath(doc, path);
          if (current === undefined) setPath(doc, path, [value]);
          else if (Array.isArray(current)) current.push(value);
          else throw new Error(`FakeCollection: $push on non-array field "${path}"`);
        }
        break;
      default:
        throw new Error(`FakeCollection: unsupported update operator "${op}"`);
    }
  }
}

// Mongo field projection, in both directions. Inclusion names what goes out — the
// `onlineUsers` publication names the three fields it is willing to send, and the
// profile-name backfill in server/accounts.ts asks for `emails` alone. Exclusion names
// what stays home: the `games` publication drops the per-turn snapshot from the document
// every client receives. Mixing the two throws, as Mongo does, because the point of the
// option here is that a test can prove a field did or did not go out — a silently wrong
// projection would be worse than none. `_id` is exempt from the rule in both spellings.
function project(doc, fields) {
  const entries = Object.entries(fields).filter(([path]) => path !== '_id');
  const excluded = entries.filter(([, include]) => !include);
  if (excluded.length && excluded.length !== entries.length) {
    throw new Error('FakeCollection: a projection cannot mix inclusion and exclusion');
  }
  if (excluded.length) {
    const kept = structuredClone(doc);
    for (const [path] of excluded) unsetPath(kept, path);
    if (fields._id === 0 || fields._id === false) delete kept._id;
    return kept;
  }
  // Mongo includes _id unless it is explicitly excluded.
  const result = fields._id === 0 || fields._id === false ? {} : { _id: doc._id };
  for (const [path] of entries) {
    const value = getPath(doc, path);
    // Cloned like the unprojected path does: `doc` is the stored document, and a caller
    // holding a live reference into it could mutate the collection behind its own back.
    if (value !== undefined) setPath(result, path, structuredClone(value));
  }
  return result;
}

// `fields` is Meteor's spelling; `projection` (the raw driver's) is deliberately absent
// so that reaching for it fails loudly instead of being ignored.
const SUPPORTED_FIND_OPTIONS = ['sort', 'skip', 'limit', 'fields'];

class FakeCursor {
  constructor(docs, transform, fields) {
    this._docs = docs;
    this._transform = transform;
    this._fields = fields;
  }

  // Projection before transform, the order Mongo and Meteor apply them in: a transform
  // only ever sees the fields the projection let through.
  _snapshot() {
    return this._docs.map((d) => {
      const clone = this._fields ? project(d, this._fields) : structuredClone(d);
      return this._transform ? this._transform(clone) : clone;
    });
  }

  fetch() {
    return this._snapshot();
  }

  fetchAsync() {
    return Promise.resolve(this.fetch());
  }

  count() {
    return this._docs.length;
  }

  countAsync() {
    return Promise.resolve(this.count());
  }

  observe() {
    return { stop() {} };
  }

  // The initial `added` calls only, with the projection applied: enough for a publication
  // that relays a cursor under another collection name. Nothing here ever changes later.
  observeChanges(callbacks) {
    for (const { _id, ...fields } of this._snapshot()) callbacks.added?.(_id, fields);
    return { stop() {} };
  }
}

// ---------------------------------------------------------------------------
// Crash simulation
// ---------------------------------------------------------------------------
//
// Proving that a turn survives a server killed at *any* moment means being able to kill
// it at any moment. `crashAtWrite(n, when)` arms a throw at the n-th write — 1-based and
// counted across every collection — either 'before' it is applied (the write never
// happened) or 'after' (it landed and then the process died). Those are the two halves
// of "did that write make it?", and a test can now reach both.
//
// Only the four async mutators count. Reads cannot change state, and the synchronous
// minimongo mutators are a client-side path no server chain takes. An upsert counts once
// even though it inserts. `resetFakeCollections()` clears the counter and any armed crash.

let writes = 0;
let armedCrash = null;

export class SimulatedCrash extends Error {
  constructor(index, when) {
    super(`FakeCollection: simulated crash ${when} write #${index}`);
    this.name = 'SimulatedCrash';
    this.writeIndex = index;
    this.when = when;
  }
}

/** Arm the hook; `crashAtWrite(null)` disarms it. */
export function crashAtWrite(index, when = 'after') {
  if (index != null && when !== 'before' && when !== 'after') {
    throw new Error(`crashAtWrite: "when" must be "before" or "after", got "${when}"`);
  }
  armedCrash = index == null ? null : { index, when };
}

/** Writes since the last reset — how a test learns how many crash points there are. */
export function writeCount() {
  return writes;
}

const writeApplied = () => {};

// Called at the top of every async mutator. Throws here for a 'before' crash; otherwise
// hands back the callback to run once the write has been applied.
function beginWrite() {
  const index = ++writes;
  if (!armedCrash || armedCrash.index !== index) return writeApplied;
  if (armedCrash.when === 'before') throw new SimulatedCrash(index, 'before');
  return () => {
    throw new SimulatedCrash(index, 'after');
  };
}

const allFakeCollections = [];

// A document's values under a unique index, as one comparable string.
function uniqueKey(doc, keys) {
  return JSON.stringify(Object.keys(keys).map((path) => getPath(doc, path) ?? null));
}

function duplicateKeyError(collection, key) {
  return Object.assign(
    new Error(`E11000 duplicate key error collection: ${collection} dup key: ${key}`),
    { name: 'MongoServerError', code: 11000 }
  );
}

class FakeCollection {
  constructor(name, options = {}) {
    this.name = name;
    this._docs = new Map();
    this._seq = 0;
    this._transform = options.transform;
    // Mirrors jam:easy-schema exposing the attached schema as `Collection.schema`. The
    // stub validates nothing (test/stubs/jam-easy-schema.js), so this is what makes the
    // declared shape readable back — by test/collections/schemas.test.js today, and by
    // the jam:method stub later.
    this.schema = options.schema;
    this._allowRules = [];
    this._denyRules = [];
    this._indexes = [];
    allFakeCollections.push(this);
  }

  // Indexes go with the documents: server/indexes.ts makes them at startup, and a test that
  // has not run it seats one user twice in a fixture game as freely as it always has.
  _reset() {
    this._docs.clear();
    this._seq = 0;
    this._indexes = [];
  }

  // What server/indexes.ts asks for, recorded so a test can read it back. Only `unique`
  // changes what the fake does, and only on insert — no update in the app moves a field a
  // unique index covers. A build over documents that already break it is refused as Mongo
  // refuses it, so the warning for an old database is reachable too.
  async createIndexAsync(keys, options = {}) {
    const index = { keys, options };
    if (options.unique) {
      const seen = new Set();
      for (const doc of this._docs.values()) {
        const key = uniqueKey(doc, keys);
        if (seen.has(key)) throw duplicateKeyError(this.name, key);
        seen.add(key);
      }
    }
    this._indexes.push(index);
  }

  _rawMatches(selector) {
    if (selector == null) return [...this._docs.values()];
    if (typeof selector === 'string') {
      const doc = this._docs.get(selector);
      return doc ? [doc] : [];
    }
    return [...this._docs.values()].filter((d) => matchesSelector(d, selector));
  }

  find(selector, options = {}) {
    const unsupported = Object.keys(options).filter((k) => !SUPPORTED_FIND_OPTIONS.includes(k));
    if (unsupported.length) {
      throw new Error(`FakeCollection: unsupported find option(s) "${unsupported.join(', ')}"`);
    }
    let docs = this._rawMatches(selector);
    if (options.sort) docs = sortDocs(docs, options.sort);
    if (options.skip) docs = docs.slice(options.skip);
    if (options.limit != null) docs = docs.slice(0, options.limit);
    return new FakeCursor(docs, this._transform, options.fields);
  }

  // Delegates to find() so it inherits the same option validation and projection —
  // otherwise a `fields` option here would be silently ignored, which is the one thing
  // this fake is built not to do.
  findOne(selector, options = {}) {
    const [doc] = this.find(selector, { ...options, limit: 1 }).fetch();
    return doc;
  }

  findOneAsync(selector, options) {
    return Promise.resolve(this.findOne(selector, options));
  }

  // The insert itself, uncounted by the crash hook, so that an upsert is one write and
  // not two. A taken `_id` is refused as Mongo refuses it: a row keyed on purpose (one
  // join request per user and game) relies on that refusal, and an overwrite would hide it.
  // A unique index refuses a second document with its values the same way.
  _insert(doc) {
    const _id = doc._id || `${this.name}_${++this._seq}`;
    if (this._docs.has(_id)) throw duplicateKeyError(this.name, `{ _id: "${_id}" }`);
    for (const { keys, options } of this._indexes) {
      if (!options.unique) continue;
      const key = uniqueKey(doc, keys);
      for (const other of this._docs.values()) {
        if (uniqueKey(other, keys) === key) throw duplicateKeyError(this.name, key);
      }
    }
    this._docs.set(_id, structuredClone({ ...doc, _id }));
    return _id;
  }

  // The four mutators below are `async` rather than promise-returning so that a crash
  // armed on them rejects, the way a real driver failure would, instead of throwing
  // synchronously at the call site.
  async insertAsync(doc) {
    const applied = beginWrite();
    const _id = this._insert(doc);
    applied();
    return _id;
  }

  async updateAsync(selector, modifier, options = {}) {
    const applied = beginWrite();
    const matches = this._rawMatches(selector);
    const targets = options.multi ? matches : matches.slice(0, 1);
    for (const doc of targets) applyModifier(doc, modifier);
    applied();
    return targets.length;
  }

  async upsertAsync(selector, modifier) {
    const applied = beginWrite();
    const [existing] = this._rawMatches(selector);
    if (existing) {
      applyModifier(existing, modifier);
      applied();
      return { numberAffected: 1 };
    }
    const literalFields = {};
    if (selector && typeof selector === 'object') {
      for (const [k, v] of Object.entries(selector)) {
        if (!v || typeof v !== 'object') literalFields[k] = v;
      }
    }
    const base = { ...literalFields };
    const hasOperators = Object.keys(modifier).some((k) => k.startsWith('$'));
    if (hasOperators) {
      applyModifier(base, modifier, { inserting: true });
    } else {
      Object.assign(base, modifier);
    }
    const insertedId = this._insert(base);
    applied();
    return { numberAffected: 1, insertedId };
  }

  async removeAsync(selector) {
    const applied = beginWrite();
    const removed = this.remove(selector);
    applied();
    return removed;
  }

  // Minimongo keeps the synchronous mutators on the client, and
  // client/views/game/game_page.js uses this one to cancel a game.
  remove(selector) {
    const matches = this._rawMatches(selector);
    for (const doc of matches) this._docs.delete(doc._id);
    return matches.length;
  }

  // Recorded rather than discarded: server/accounts.ts's `Meteor.users.deny({update})` is
  // the only thing standing between a client and its own profile.name, and a rule that
  // silently vanished would be untestable. Registered at import time, so unlike the
  // documents these survive _reset().
  allow(rules) {
    this._allowRules.push(rules);
  }

  deny(rules) {
    this._denyRules.push(rules);
  }
}

// ---------------------------------------------------------------------------
// Server harness
// ---------------------------------------------------------------------------

const methodHandlers = new Map();
const publications = new Map();
const startupCallbacks = [];
let currentUserId = null;
let userSeq = 0;
let loggingIn = false;
let unblocked = [];

function methodInvocation(name) {
  return {
    userId: currentUserId,
    connection: null,
    isSimulation: false,
    setUserId(id) {
      currentUserId = id;
    },
    unblock() {
      unblocked.push(name);
    },
  };
}

export function resetFakeCollections() {
  for (const c of allFakeCollections) c._reset();
  currentUserId = null;
  userSeq = 0;
  loggingIn = false;
  unblocked = [];
  writes = 0;
  armedCrash = null;
}

/**
 * Seat a user and make it the caller for subsequent Meteor.callAsync /
 * Meteor.userAsync() / Meteor.userId(). Accepts a user id or a partial user doc;
 * inserts it into Meteor.users if it isn't there yet. Returns the stored doc.
 */
export async function loginAs(user = {}) {
  const doc = typeof user === 'string' ? { _id: user } : { ...user };
  doc._id ??= `user_${++userSeq}`;
  doc.emails ??= [{ address: `${doc._id}@example.com`, verified: true }];
  doc.status ??= { online: true };
  if (!(await globalThis.Meteor.users.findOneAsync(doc._id))) {
    await globalThis.Meteor.users.insertAsync(doc);
  }
  currentUserId = doc._id;
  return globalThis.Meteor.users.findOneAsync(doc._id);
}

export function logout() {
  currentUserId = null;
}

/**
 * Drive Meteor.loggingIn(), the reactive flag the accounts component reads to decide
 * between the sign-in link and a spinner. Real Meteor sets it for the duration of a login
 * round trip; nothing here fakes that timing, so a test says when it is on.
 */
export function setLoggingIn(value) {
  loggingIn = value;
}

/** Names of every method server/ registered — handy when a rename slips through. */
export function registeredMethods() {
  return [...methodHandlers.keys()].sort();
}

// The methods that called `this.unblock()`, in call order, since the last reset.
export function unblockedMethods() {
  return [...unblocked];
}

export function registeredPublications() {
  return [...publications.keys()].sort();
}

/** The allow/deny rules a collection was given at import time. */
export function collectionRules(collection) {
  return { allow: collection._allowRules, deny: collection._denyRules };
}

/**
 * Invoke a publication the way the DDP layer does, with `this.userId` bound to the
 * current login. Returns whatever the handler returns (a cursor, or a promise of one
 * for the async publications).
 */
export async function runPublication(name, context = {}, ...args) {
  const handler = publications.get(name);
  if (!handler) throw new Error(`FakeMeteor: no publication named "${name}"`);
  const ctx = {
    userId: currentUserId,
    ready() {},
    stop() {},
    onStop() {},
    added() {},
    changed() {},
    removed() {},
    ...context,
  };
  return handler.apply(ctx, args);
}

/** Run the Meteor.startup callbacks server/ registered, in registration order. */
export async function runStartup() {
  for (const fn of startupCallbacks) await fn();
}

// Captures what server/accounts.ts configures inside Meteor.startup. `verificationEmails`
// and `resetEmails` record the userIds an email was sent for; `passwordsSet` records each
// Accounts.setPasswordAsync call as `{ userId, password }`.
const accountsState = {
  validateNewUser: [],
  validateLoginAttempt: [],
  onCreateUser: [],
  verificationEmails: [],
  resetEmails: [],
  passwordsSet: [],
  // Typed, unlike the four above, because a .tsx test calls what it finds here and an
  // untyped empty array infers as never[].
  /** @type {((token: string, done: () => void) => void)[]} */
  resetPasswordLink: [],
  /** @type {((token: string, done: () => void) => void)[]} */
  emailVerificationLink: [],
};

export function accountsHooks() {
  return accountsState;
}

export function resetAccounts() {
  accountsState.validateNewUser.length = 0;
  accountsState.validateLoginAttempt.length = 0;
  accountsState.onCreateUser.length = 0;
  accountsState.verificationEmails.length = 0;
  accountsState.resetEmails.length = 0;
  accountsState.passwordsSet.length = 0;
  // The two link callbacks are deliberately not cleared: they are registered once, at
  // module import, so a reset would erase a fact nothing can re-establish.
  globalThis.Accounts._options = {};
  globalThis.Accounts.emailTemplates = {};
}

/**
 * Replace Meteor.settings wholesale. Call before runStartup() — server/accounts.ts reads
 * VERIFY_EMAILS / MAIL_FROM / ALLOWED_* inside its startup block, not at import time.
 */
export function setSettings(settings = {}) {
  globalThis.Meteor.settings = { public: {}, ...settings };
}

// Installed through a local alias rather than as `globalThis.Meteor = {...}`. In a .js
// file TypeScript reads the direct form as a *declaration* of the global, so the moment a
// type-checked .tsx test imports this harness, the whole program's `Meteor` and `Accounts`
// become these shims instead of @types/meteor's — and 20-odd unrelated errors appear in
// both/, collections/ and server/. The alias hides the assignment from that inference;
// checkJs is off, so nothing here is type-checked either way.
const globals = globalThis;

globals.Meteor = {
  Collection: FakeCollection,
  isServer: true,
  isClient: false,
  isProduction: false,
  isDevelopment: true,
  settings: { public: {} },
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (h) => clearTimeout(h),
  setInterval: (f, ms) => setInterval(f, ms),
  clearInterval: (h) => clearInterval(h),
  methods(defs) {
    for (const [name, fn] of Object.entries(defs)) methodHandlers.set(name, fn);
  },
  publish(name, fn) {
    publications.set(name, fn);
  },
  startup(fn) {
    startupCallbacks.push(fn);
  },
  callAsync(name, ...args) {
    const handler = methodHandlers.get(name);
    if (!handler) {
      return Promise.reject(new Error(`FakeMeteor: no method registered named "${name}"`));
    }
    return Promise.resolve().then(() => handler.apply(methodInvocation(name), args));
  },
  userId: () => currentUserId,
  loggingIn: () => loggingIn,
  // Faithful enough to be worth having: client/views/accounts/accountsApi.ts promisifies
  // this one, and a logout really does clear the current user.
  logout(callback) {
    currentUserId = null;
    callback?.();
  },
  // Guard the null case explicitly: FakeCollection treats a null selector as
  // "match everything", so findOneAsync(null) would hand back an arbitrary user.
  user: () => (currentUserId ? globalThis.Meteor.users.findOne(currentUserId) : undefined),
  userAsync: () =>
    currentUserId
      ? globalThis.Meteor.users.findOneAsync(currentUserId)
      : Promise.resolve(undefined),
  users: new FakeCollection('users'),
  bindEnvironment: (f) => f,
  // Meteor 3's server keeps these in AsyncLocalStorage too, so a value set by `withValue`
  // follows the awaits inside it and no code running alongside sees it.
  EnvironmentVariable: class EnvironmentVariable {
    constructor() {
      this._store = new AsyncLocalStorage();
    }
    get() {
      return this._store.getStore();
    }
    withValue(value, fn) {
      return this._store.run(value, fn);
    }
  },
  Error: class MeteorError extends Error {
    constructor(c, m) {
      super(m);
      this.error = c;
      this.reason = m;
    }
  },
};

globals.Accounts = {
  _options: {},
  emailTemplates: {},
  config(options) {
    Object.assign(globalThis.Accounts._options, options);
  },
  validateNewUser(fn) {
    accountsState.validateNewUser.push(fn);
  },
  validateLoginAttempt(fn) {
    accountsState.validateLoginAttempt.push(fn);
  },
  // Real Meteor throws on a second registration; the harness re-runs startup once per
  // test, so it collects instead — accountsHooks().onCreateUser is expected to hold
  // exactly one entry after a single runStartup().
  onCreateUser(fn) {
    accountsState.onCreateUser.push(fn);
  },
  sendVerificationEmail(userId) {
    accountsState.verificationEmails.push(userId);
  },
  async sendResetPasswordEmail(userId) {
    accountsState.resetEmails.push(userId);
  },
  // Recorded only: the hashing and the logout are accounts-password's, not the app's.
  async setPasswordAsync(userId, password) {
    accountsState.passwordsSet.push({ userId, password });
  },
  // Rewrites the matching address the way accounts-password's positional `$set` does, so a
  // test can read the stored result. Its duplicate check is the caller's to prove.
  async replaceEmailAsync(userId, oldEmail, newEmail, verified = false) {
    const user = await globalThis.Meteor.users.findOneAsync(userId);
    const emails = user.emails.map((e) =>
      e.address === oldEmail ? { address: newEmail, verified } : e
    );
    await globalThis.Meteor.users.updateAsync(userId, { $set: { emails } });
  },
  // Runs the hooks server/accounts.ts registered in Meteor's order — `onCreateUser`, then
  // each `validateNewUser` — so a test proves the allowlist through the real hook. The
  // password is only a marker; the hashing is accounts-password's.
  async createUserAsync(options) {
    if (options.email && (await globalThis.Accounts.findUserByEmail(options.email))) {
      throw new globalThis.Meteor.Error(403, 'Email already exists.');
    }
    let user = {
      _id: globalThis.Random.id(),
      createdAt: new Date(),
      services: options.password ? { password: { bcrypt: 'hashed' } } : {},
      ...(options.email ? { emails: [{ address: options.email, verified: false }] } : {}),
    };
    // With no hook registered (no startup run), accounts-base's default copies
    // `options.profile` across; with one, the hook decides.
    if (accountsState.onCreateUser.length === 0 && options.profile) {
      user.profile = options.profile;
    }
    for (const hook of accountsState.onCreateUser) user = hook(options, user);
    for (const hook of accountsState.validateNewUser) {
      if (!(await hook(user))) throw new globalThis.Meteor.Error(403, 'User validation failed');
    }
    await globalThis.Meteor.users.insertAsync(user);
    return user._id;
  },
  // A test stores the password it means in `services.password.plain`; the real check
  // compares a hash, and resolves the same way: with `error` set on a mismatch.
  async _checkPasswordAsync(user, password) {
    const ok = password !== '' && user.services?.password?.plain === password;
    return ok
      ? { userId: user._id }
      : { userId: user._id, error: new globalThis.Meteor.Error(403, 'Incorrect password') };
  },
  // Case-insensitive, like accounts-base's own fallback when no exact match exists.
  async findUserByEmail(email) {
    const wanted = email.toLowerCase();
    const users = await globalThis.Meteor.users.find().fetchAsync();
    return users.find((u) => u.emails?.some((e) => e.address.toLowerCase() === wanted));
  },
  // Registered once, at the module body of client/views/accounts/accountsApi.ts, because
  // accounts-base fires these from its own Meteor.startup and ignores a later
  // registration. Recorded here so a test can prove the registration happened at all.
  onResetPasswordLink(fn) {
    accountsState.resetPasswordLink.push(fn);
  },
  onEmailVerificationLink(fn) {
    accountsState.emailVerificationLink.push(fn);
  },
};

globals.Random = { id: () => 'rnd' + Math.random().toString(36).slice(2, 9) };

// The one Tracker primitive the client still constructs at module load
// (client/views/accounts/accountsApi.ts). Inert, like the useTracker stub: it stores and
// returns a value and invalidates nothing.
globals.ReactiveVar = class ReactiveVar {
  constructor(value) {
    this._value = value;
  }
  get() {
    return this._value;
  }
  set(value) {
    this._value = value;
  }
};

// Board/Area construction logs to stdout on every build ("Load risky_exchange board",
// "Start 5,3,up", "Checkpoint 1 located at 7,1", ...), and the server methods and cron
// jobs narrate every step. both/logging.ts only silences this in production and isn't
// part of the import graph under test, so silence it here instead of flipping
// Meteor.isProduction (which would change what the code under test does).
// console.error stays live, and deliberately so. both/logging.ts silences only
// console.log in production, which makes warn/error the channels that actually reach a
// production log — so error is a real signal, not decoration. Two sites use it
// (both/cardlogic.ts: the exhausted-hand branch and the auto-submit timer's catch), and
// several tests legitimately drive them.
//
// Keeping the run quiet is the reporter's job, not this file's: `silent: 'passed-only'`
// in vitest.config.mjs drops console output from passing tests and keeps every line a
// failing test produced. Silencing console.error here instead would throw that diagnostic
// away exactly when it is needed.
//
// Through Object.assign for the same reason the globals above go through `globals`:
// `console.log = ...` in a .js file reads to TypeScript as a declaration of the global
// console, which then collides with @types/node's own.
Object.assign(console, {
  log: () => {},
  info: () => {},
  debug: () => {},
  warn: () => {},
});
