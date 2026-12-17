// The shape a chat message must have, and nothing else: no Meteor, no database, so the chat
// box's `maxLength` holds the same limit the server checks.

// Every visitor to a room downloads its last 100 lines, so one line has to stay small.
export const CHAT_MESSAGE_MAX = 500;

/** `null` when the trimmed message has the right shape, otherwise the message to show. */
export function chatMessageProblem(message: string): string | null {
  const trimmed = message.trim();
  if (!trimmed) return 'Message cannot be empty.';
  if (trimmed.length > CHAT_MESSAGE_MAX) {
    return `Message must be at most ${CHAT_MESSAGE_MAX} characters long.`;
  }
  return null;
}
