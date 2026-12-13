// A robot's shape is read live from its account, as a username is: nothing is stored on the
// player's row, so a preference changed mid-game shows at once in every game.

/**
 * The account's preferred shape from the `userNames` feed, unchecked, or undefined where the
 * feed has no such account. Reactive inside a tracker; `robotShapeFor` turns it into a shape.
 */
export function accountRobotShape(userId: string | undefined): string | undefined {
  return userId ? Meteor.users.findOne(userId)?.profile?.robotShape : undefined;
}
