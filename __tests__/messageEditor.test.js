/**
 * The edit plumbing both kinds of kept message share: what Telegram's refusal
 * means, and how little of the send budget edits may take.
 */
import { describe, it, expect, vi } from 'vitest';

import { createMessageEditor } from '../neptun/messageEditor.js';

const failure = (description, status = 400, extra = {}) =>
  Object.assign(new Error(description), { response: { statusCode: status, body: { description, ...extra } } });

function setup(options = {}) {
  let t = 1_000_000;
  const edit = vi.fn().mockResolvedValue(true);
  const log = { warn: vi.fn() };
  const editor = createMessageEditor({ edit, now: () => t, log, ...options });
  return { editor, edit, log, advance: (ms) => { t += ms; } };
}

const call = { chatId: 1, messageId: 2, text: 'x' };

describe('createMessageEditor', () => {
  it('passes the call to edit', async () => {
    const { editor, edit } = setup();
    expect(await editor.attempt(call)).toBe('ok');
    expect(edit).toHaveBeenCalledWith(call);
  });

  it.each([
    ['message is not modified', 400, 'ok'],
    ['message to edit not found', 400, 'lost'],
    ["message can't be edited", 400, 'lost'],
    ['MESSAGE_ID_INVALID', 400, 'lost'],
    ['chat not found', 400, 'lost'],
    ['bot was blocked by the user', 403, 'lost'],
    ['bad gateway', 502, 'failed'],
  ])('%s → %s', async (description, status, expected) => {
    const { editor, edit } = setup();
    edit.mockRejectedValue(failure(description, status));
    expect(await editor.attempt(call)).toBe(expected);
  });

  it('pauses for as long as Telegram asks, and half as much again', async () => {
    const { editor, edit, advance } = setup();
    edit.mockRejectedValue(failure('Too Many Requests', 429, { parameters: { retry_after: 20 } }));
    expect(await editor.attempt(call)).toBe('paused');
    expect(editor.ready()).toBe(false);
    advance(29_000);
    expect(editor.ready()).toBe(false);
    advance(2_000);
    expect(editor.ready()).toBe(true);
  });

  it('gives out no more edits a second than allowed', () => {
    const { editor, advance } = setup({ maxEditsPerSec: 2 });
    expect([editor.take(), editor.take(), editor.take()]).toEqual([true, true, false]);
    advance(500);
    expect(editor.take()).toBe(true);
    expect(editor.take()).toBe(false);
  });
});

describe('an edit that never answers', () => {
  it('is given up after the deadline, so later edits are not held behind it', async () => {
    vi.useFakeTimers();
    try {
      const { editor, edit } = setup({ timeoutMs: 15_000 });
      edit.mockReturnValue(new Promise(() => {}));
      const result = editor.attempt(call);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });
});
