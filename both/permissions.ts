// check that the userId specified owns the documents
export function ownsDocument(userId: string, doc: { userId?: string } | null | undefined) {
  return doc && doc.userId === userId;
}

import { nameProblem, toNameChars } from './displayName.ts';

// The fallback username: the local part of the address, lowercased, with every character a
// username cannot hold taken out (`José` gives `jose`). `Accounts.onCreateUser` in
// server/accounts.ts uses it when no name was chosen, and the result still has to pass
// `checkNameAsync` below like any other.
export function displayNameFromEmail(address: string) {
  return toNameChars(address.split('@')[0]).toLowerCase();
}

// Every write of a username goes through here: the shape from ./displayName.ts, then free
// across every other account, ignoring case — the name is what chat, the player lists and
// the rankings show, so two alike would let one player pass as another. Returns the trimmed
// name to store. Reads every account's name; fine at this app's size.
export async function checkNameAsync(name: string, exceptUserId?: string) {
  const problem = nameProblem(name);
  if (problem) throw new Meteor.Error(400, problem);
  const trimmed = name.trim();
  if (await nameTakenAsync(trimmed, exceptUserId)) {
    throw new Meteor.Error(409, 'That username is taken.');
  }
  return trimmed;
}

// Whether an account other than `exceptUserId` goes by `name`, ignoring case. Also asked again
// after a rename is written, since two renames at the same moment can both pass the check.
export async function nameTakenAsync(name: string, exceptUserId?: string) {
  const others = await Meteor.users
    .find(exceptUserId ? { _id: { $ne: exceptUserId } } : {}, {
      fields: { 'profile.name': 1, emails: 1 },
    })
    .fetchAsync();
  return others.some((user) => getUsername(user).toLowerCase() === name.toLowerCase());
}

// A setting written without its brackets is a one-item list: on a bare string `.includes`
// matches any part of it. Anything odd stays in the list, where it matches nobody, because an
// empty list lets everybody in.
function settingList(setting: unknown): unknown[] {
  if (!setting) return [];
  return Array.isArray(setting) ? setting : [setting];
}

// The mailer splits `evil@evil.com, a@allowed.com` in two and sends the verification link to
// both, so anything that is not one plain address is refused.
const ONE_ADDRESS = /^[^\s@,;:<>()"]+@[^\s@,;:<>()"]+$/;

// The sign-up allowlist (`ALLOWED_EMAILS` / `ALLOWED_DOMAINS`), also asked of a user's own
// email change so the gate cannot be walked around afterwards. Both lists empty lets anyone
// in. The address is lowercased and the settings compared as written, so an uppercase entry
// in settings never matches. Private settings: on the client this says yes to any one address.
export function isAllowedEmail(address: string) {
  if (!ONE_ADDRESS.test(address)) return false;
  const allowedEmails = settingList(Meteor.settings?.ALLOWED_EMAILS);
  const allowedDomains = settingList(Meteor.settings?.ALLOWED_DOMAINS);
  if (allowedEmails.length === 0 && allowedDomains.length === 0) return true;
  const domain = address.slice(address.indexOf('@') + 1);
  return (
    allowedEmails.includes(address.toLowerCase()) || allowedDomains.includes(domain.toLowerCase())
  );
}

// `ADMIN_EMAILS` from settings, lowercased. A single string is taken as a one-item list,
// so a hand-written setting that leaves out the brackets still names its admin. Private
// settings never reach the browser, so on the client this is always empty.
export function adminEmails(): string[] {
  return settingList(Meteor.settings?.ADMIN_EMAILS)
    .filter((a): a is string => typeof a === 'string')
    .map((a) => a.toLowerCase());
}

// The accounts that held a listed address when the server started, set by the startup block
// in server/accounts.ts. Empty before it has run, and always on the client.
let adminsAtStartup = new Set<string>();

export function setAdminsAtStartup(userIds: Iterable<string>) {
  adminsAtStartup = new Set(userIds);
}

// Admin rights follow an address in `ADMIN_EMAILS`: any address on the user that is listed.
// With VERIFY_EMAILS on it must also be verified — the same trust the login gate in
// server/accounts.ts asks for. With it off, nothing proves that whoever holds a listed
// address owns it: sign-up refuses one (server/accounts.ts), and the account must also have
// held it when the server started, so one an admin adds gets the rights at the next restart,
// as a change to ADMIN_EMAILS itself does.
export function isAdminUser(user: Meteor.User | null | undefined) {
  const admins = adminEmails();
  if (!user || admins.length === 0) return false;
  const mustBeVerified = !!Accounts._options.sendVerificationEmail;
  const listed = (user.emails ?? []).some(
    (email) => admins.includes(email.address.toLowerCase()) && (email.verified || !mustBeVerified)
  );
  return listed && (mustBeVerified || adminsAtStartup.has(user._id));
}

// Set only around an admin's `Accounts.createUserAsync`, so the sign-up allowlist in
// server/accounts.ts lets that one creation through. Never a module flag or an `options`
// field: a flag would also let in a sign-up running at the same moment, and `options` is
// whatever the sign-up form sent. Meteor 3 keeps the value in AsyncLocalStorage, so it
// follows the awaits inside the creation and nothing else (measured in `meteor shell`
// 2026-11-07, with a plain creation running alongside).
export const adminCreatingUser = new Meteor.EnvironmentVariable<boolean>();

// The first line of every admin method. Returns the caller, so a method can tell when it is
// acting on the admin's own account.
export async function requireAdminAsync() {
  const user = await Meteor.userAsync();
  if (!user || !isAdminUser(user)) {
    throw new Meteor.Error(403, 'Admins only.');
  }
  return user;
}

// Works on a full server-side user document, on the projected one the `onlineUsers`
// publication sends, which carries `profile.name` but no `emails`, and on the admin list's
// own cut-down documents — hence the three fields and not a whole `Meteor.User`. The email
// branch is the fallback for accounts created before display names were stored; the startup
// backfill in server/backfill.ts retires it for existing users.
export function getUsername(user: Pick<Meteor.User, '_id' | 'profile' | 'emails'>) {
  if (user.profile?.name) {
    return user.profile.name;
  }
  const address = user.emails?.[0]?.address;
  return address ? displayNameFromEmail(address) : user._id;
}
