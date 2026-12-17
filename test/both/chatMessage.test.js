// The shape a chat message must have — the half of the rule with no database in it, which
// the chat box also uses for its `maxLength`.
import { describe, expect, it } from 'vitest';
import { CHAT_MESSAGE_MAX, chatMessageProblem } from '../../both/chatMessage.ts';

describe('chatMessageProblem', () => {
  it('accepts 1 to 500 characters of anything, after trimming', () => {
    expect(CHAT_MESSAGE_MAX).toBe(500);
    expect(chatMessageProblem('k')).toBeNull();
    expect(chatMessageProblem('x'.repeat(500))).toBeNull();
    expect(chatMessageProblem(`  ${'x'.repeat(500)}  `)).toBeNull();
    expect(chatMessageProblem('<b>gg</b> 🤖 José')).toBeNull();
  });

  it('refuses an empty message and one of only spaces', () => {
    expect(chatMessageProblem('')).toBe('Message cannot be empty.');
    expect(chatMessageProblem('   ')).toBe('Message cannot be empty.');
    expect(chatMessageProblem('\n\t ')).toBe('Message cannot be empty.');
  });

  it('refuses 501 characters, counting after the trim', () => {
    expect(chatMessageProblem('x'.repeat(501))).toBe(
      'Message must be at most 500 characters long.'
    );
  });
});
