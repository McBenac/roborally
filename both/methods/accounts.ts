import './config.ts';
import { createMethod } from 'meteor/jam:method';
import { buildHighscoresAsync } from '../gamestate.ts';
import {
  adminEmails,
  checkNameAsync,
  getUsername,
  isAdminUser,
  isAllowedEmail,
  nameTakenAsync,
} from '../permissions.ts';
import { isRobotShape } from '../robotShapes.ts';
import type { Doc } from '../schemas/infer.ts';
import { checkArgsWith, schemas } from '../schemas/methods.ts';
import { Highscores } from '../../collections/highscores.ts';

// The methods the accounts menu calls. Two are `open`, because they run before a login
// exists — `isEmailAvailable` from the "forgot password" panel, `resendVerificationEmail`
// from the unverified-email one — so jam:method's built-in logged-in check has to be
// switched off for them. `updateProfile` is the signed-in user's own Edit profile, and
// `setRobotShape` the robot shape kept beside it.
//
// None may ever run on the client: they read `process.env` or call server-only `Accounts`
// APIs. The global `serverOnly: true` in ./config.ts is what keeps them off it — no client
// stub is registered, so no body is ever reached in a browser. The accounts component
// imports these functions the way every view imports its methods, and the bodies ride
// along as dead code as every other method's do.

// Server-only: the browser has no `process.env`. In development Meteor prints a mail it
// cannot send to the log, which is enough to follow its link. The email package also takes a
// `packages.email` settings block, and without a `service` in it that block sends nothing.
export function canSendMail() {
  return (
    !!process.env.MAIL_URL || !!Meteor.settings?.packages?.email?.service || Meteor.isDevelopment
  );
}

export const isEmailAvailable = createMethod({
  name: 'isEmailAvailable',
  open: true,
  // No `validate`, and none is required: `run` takes no argument, so there is nothing to
  // check. The package only insists on a validator when `run.length !== 0`.
  run() {
    return canSendMail();
  },
});

export const resendVerificationEmail = createMethod({
  name: 'resendVerificationEmail',
  open: true,
  // Per connection only. What protects an inbox from many connections is the per-address
  // wait in server/limits.ts.
  rateLimit: { limit: 2, interval: 60000 },
  validate: checkArgsWith(schemas.resendVerificationEmail),
  async run({ email }: Doc<typeof schemas.resendVerificationEmail>) {
    // Checked first, as the admin variant does: without mail the send below rejects, and
    // nothing here would be sent anyway.
    if (!canSendMail()) {
      throw new Meteor.Error(409, 'Email is not set up on this server.');
    }
    // With the gate off nobody needs this mail, and every account counts as unverified.
    if (!Accounts._options.sendVerificationEmail) {
      throw new Meteor.Error(409, 'This server does not ask for a verified email.');
    }
    const user = await Meteor.users.findOneAsync({ 'emails.address': email });
    if (!user) {
      throw new Meteor.Error('user-not-found', 'No account found with that email address.');
    }
    // The selector above matched an address inside `emails`, so the array is there.
    if (user.emails!.some((e) => e.verified)) {
      throw new Meteor.Error('already-verified', 'Email is already verified.');
    }
    // @types/meteor types it `void`; in Meteor 3 it returns a promise. Awaited, so a failed
    // send fails this call instead of becoming an unhandled rejection that ends the process.
    await Accounts.sendVerificationEmail(user._id);
  },
});

// A user's own username and email, from Edit profile in the user menu. The username goes
// through the same rule as everywhere else, and only when it changed, so an older name that
// breaks today's rule never blocks an email change. A new email asks more, because it is the
// way into the account: the current password (an open session must not be enough to take an
// account over), the sign-up allowlist (or the gate could be walked around afterwards), free
// across accounts, never a player's way onto ADMIN_EMAILS nor an admin's way off it, and —
// under VERIFY_EMAILS — a verification email, without which the next sign-in would be
// refused.
export const updateProfile = createMethod({
  name: 'updateProfile',
  // It checks a password, so it is a way to guess one.
  rateLimit: { limit: 5, interval: 60000 },
  validate: checkArgsWith(schemas.updateProfile),
  async run({ name, email, password }: Doc<typeof schemas.updateProfile>) {
    // `open: false` from ./config.ts, so the package's logged-in check has already run and
    // this cannot resolve to null — the `!` records the TypeError a missing user throws.
    const user = (await Meteor.userAsync())!;

    const newName =
      name.trim() === user.profile?.name ? name.trim() : await checkNameAsync(name, user._id);

    const oldAddress = user.emails?.[0]?.address;
    const newAddress = email.trim();
    const addressChanged = newAddress.toLowerCase() !== (oldAddress ?? '').toLowerCase();
    const verify = !!Accounts._options.sendVerificationEmail;

    if (addressChanged) {
      if (!newAddress.includes('@')) {
        throw new Meteor.Error(400, 'Invalid email');
      }
      if (!oldAddress) {
        throw new Meteor.Error(409, 'This account has no email address to change.');
      }
      if (!password) {
        throw new Meteor.Error(403, 'Type your current password to change your email.');
      }
      if ((await Accounts._checkPasswordAsync(user, password)).error) {
        throw new Meteor.Error(403, 'Incorrect password');
      }
      if (!isAllowedEmail(newAddress)) {
        throw new Meteor.Error(403, "That email isn't allowed on this server.");
      }
      // A listed address is claimed by signing up with it, not by editing a profile: with
      // VERIFY_EMAILS off nothing would prove the new holder owns it, and the next restart
      // would make them an admin. An admin may still move between listed addresses. The
      // refusal reads like the one above, so it does not tell a player which addresses
      // belong to an admin.
      if (!isAdminUser(user) && adminEmails().includes(newAddress.toLowerCase())) {
        throw new Meteor.Error(403, "That email isn't allowed on this server.");
      }
      // @types/meteor still types it as synchronous; in Meteor 3 it returns a promise.
      const holder = await Accounts.findUserByEmail(newAddress);
      if (holder && holder._id !== user._id) {
        throw new Meteor.Error(409, 'Another account already uses that email address.');
      }
      // A new address starts unverified, which under VERIFY_EMAILS is no admin rights.
      const edited = { ...user, emails: [{ address: newAddress, verified: false }] };
      if (isAdminUser(user) && !isAdminUser(edited)) {
        throw new Meteor.Error(
          409,
          'That change would remove your admin rights. Your address has to stay in ADMIN_EMAILS, and verified while VERIFY_EMAILS is on.'
        );
      }
      if (verify && !canSendMail()) {
        throw new Meteor.Error(
          409,
          'Email is not set up on this server, so a new address cannot be verified.'
        );
      }
    }

    // The name before the address: a rename can still be taken back below, and nothing has
    // been written yet that would then have to be undone with it.
    const renamed = newName !== user.profile?.name;
    // Puts the old name back, unless something has renamed the account again since.
    const restoreName = () =>
      Meteor.users.updateAsync(
        { _id: user._id, 'profile.name': newName },
        user.profile?.name === undefined
          ? { $unset: { 'profile.name': '' } }
          : { $set: { 'profile.name': user.profile.name } }
      );
    if (renamed) {
      await Meteor.users.updateAsync(user._id, { $set: { 'profile.name': newName } });
      // checkNameAsync read the other names before this write, so another account renamed to
      // the same name at the same moment passed it too. Look again now that this one is
      // stored, as Meteor does for usernames and addresses. If both writes land before
      // either looks again, both are refused; that is rare, and a retry settles it.
      if (await nameTakenAsync(newName, user._id)) {
        await restoreName();
        throw new Meteor.Error(409, 'That username is taken.');
      }
    }

    if (addressChanged) {
      try {
        // `oldAddress` was checked above; the narrowing does not reach this second block.
        await Accounts.replaceEmailAsync(user._id, oldAddress!, newAddress, false);
      } catch (error) {
        // The new name passed its check after it was written. Another account may have taken
        // the old one since: then that one keeps it, and this account keeps the new name, with
        // the ranking rebuilt for it as below.
        if (renamed) {
          if (await nameTakenAsync(getUsername(user), user._id)) await buildHighscoresAsync();
          else await restoreName();
        }
        throw error;
      }
    }

    // The ranking shows each account's current username; without this it would wait for a
    // game to end or the hourly rebuild.
    if (newName !== getUsername(user)) await buildHighscoresAsync();

    const verificationSent = addressChanged && verify;
    if (verificationSent) {
      // @types/meteor types it `void`; in Meteor 3 it returns a promise.
      await Accounts.sendVerificationEmail(user._id);
    }
    return { verificationSent };
  },
});

// A user's own robot shape, for games where the owner lets players choose; '' clears it. Not
// part of updateProfile, so a shape needs no password and spends none of that rate limit.
// Every robot reads its player's shape live from the account, so no game is written. The
// ranking lists are the one copy, in rows a logged-out visitor reads too: a listed account's
// change rebuilds them, as a rename does.
export const setRobotShape = createMethod({
  name: 'setRobotShape',
  validate: checkArgsWith(schemas.setRobotShape),
  async run({ shape }: Doc<typeof schemas.setRobotShape>) {
    // `open: false` from ./config.ts, so the logged-in check has already run and there is a
    // user.
    const user = (await Meteor.userAsync())!;
    if (shape !== '' && !isRobotShape(shape)) throw new Meteor.Error(400, 'Unknown robot shape.');
    await Meteor.users.updateAsync(
      user._id,
      shape === ''
        ? { $unset: { 'profile.robotShape': '' } }
        : { $set: { 'profile.robotShape': shape } }
    );
    if (shape === (user.profile?.robotShape ?? '')) return;
    // By name, which the rows carry in place of a user id. Two old accounts can share one:
    // that only rebuilds once more than needed.
    const listed = await Highscores.find({ name: getUsername(user) }).countAsync();
    if (listed > 0) await buildHighscoresAsync();
  },
});
