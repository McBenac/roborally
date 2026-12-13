import { check, type Pattern } from 'meteor/jam:easy-schema';

// The shape of every method's arguments, in one place.
//
// A jam:method takes exactly one argument object, and these are its keys. Each method
// declares its shape as `validate: checkArgsWith(schemas.x)`.
//
// `validate`, and not the package's own `schema:` option, because the two take different
// routes: `schema` makes jam:method call easy-schema itself and throw the raw
// ValidationError before a method's pipeline even exists, which is precisely the generic
// error `checkArgs` below exists to translate. `validate` is the seam — a plain function,
// so the mapping stays ours. (The two are mutually exclusive; passing both throws at
// definition time.)
//
// The publications that take a `gameId` use `gameIdOnly` too. They used to pass whatever
// arrived straight into a Mongo query.

// A failed `check` throws a ValidationError: `error: 'validation-error'` (a string),
// `reason: 'Validation failed'` (the same for every failure), and the part worth reading in
// `details: [{ name, type, message }]`. It is `isClientSafe`, so it reaches the browser
// verbatim — where every call site shows `error.reason` and would show that useless generic
// line. So this maps it to the vocabulary the rest of the app already speaks: a numeric
// `Meteor.Error` whose reason names the field that was wrong.
//
// `catch` binds `unknown` under strict, so the two fields the mapping reads are narrowed
// first. Every one of them is optional, so the guard has nothing to test but the primitives
// that could not carry them; anything else thrown lands on the generic message, as before.
interface ValidationError {
  details?: { message: string }[];
  reason?: string;
}

const isValidationError = (error: unknown): error is ValidationError =>
  typeof error === 'object' && error !== null;

export const checkArgs = (data: unknown, schema: Pattern) => {
  try {
    check(data, schema);
  } catch (error) {
    const failure = isValidationError(error) ? error : {};
    const details = failure.details?.map((d) => d.message).join(', ');
    throw new Meteor.Error(400, details || failure.reason || 'Invalid arguments.');
  }
};

// The `validate` a method declares: a function of the one argument object, which throws
// the mapped error above when the shape is wrong. `this` is the method invocation, and is
// deliberately unused — validation never depends on who is calling.
export const checkArgsWith =
  <S extends Pattern>(schema: S) =>
  (args: unknown) =>
    checkArgs(args, schema);

// Ten methods and the four game publications all take nothing but a game id.
export const gameIdOnly = { gameId: String };

// The admin actions that need nothing but the account they act on.
const userIdOnly = { userId: String };

export const schemas = {
  createGame: { name: String },
  joinGame: gameIdOnly,
  leaveGame: gameIdOnly,
  cancelGame: gameIdOnly,
  selectBoard: { boardName: String, gameId: String },
  setTimedRounds: { gameId: String, timedRounds: Boolean, roundSeconds: Number },
  setMaxPlayers: { gameId: String, maxPlayers: Number },
  setJoinRequests: { gameId: String, closed: Boolean },
  setGameRobotShape: { gameId: String, shape: String },
  startGame: gameIdOnly,
  requestJoin: gameIdOnly,
  cancelJoinRequest: gameIdOnly,
  answerJoinRequest: { gameId: String, userId: String, approve: Boolean, stopRequests: Boolean },
  dismissPlayer: { gameId: String, userId: String },
  playCards: { gameId: String, programRound: Number },
  selectRespawnPosition: { gameId: String, x: Number, y: Number },
  selectRespawnDirection: { gameId: String, direction: Number },
  togglePowerDown: gameIdOnly,
  addMessage: { message: String, gameId: String },
  resendVerificationEmail: { email: String },
  updateProfile: { name: String, email: String, password: String },
  setRobotShape: { shape: String },
  selectCard: { gameId: String, card: Number, index: Number },
  deselectCard: { gameId: String, index: Number },
  deselectAllCards: gameIdOnly,
  adminUpdateUser: { userId: String, name: String, email: String, verified: Boolean },
  adminSetPassword: { userId: String, password: String },
  adminSendResetEmail: userIdOnly,
  adminSendVerificationEmail: userIdOnly,
  adminLogoutUser: userIdOnly,
  adminDeleteUser: userIdOnly,
  adminCreateUser: { name: String, email: String, password: String, verified: Boolean },
  adminEndGame: gameIdOnly,
  adminDeleteGame: gameIdOnly,
  adminRenameGame: { gameId: String, name: String },
  // `isEmailAvailable` and `isAdmin` take no arguments, so they have no shape here.
};
