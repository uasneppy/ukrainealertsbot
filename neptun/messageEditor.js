/**
 * The plumbing of a message that is kept up to date: what Telegram's refusal of
 * an edit means, and how little of the send budget edits may take.
 *
 * Shared by the per-region target board (liveMessages.js) and the attack
 * message (attackMessages.js). What to write and when is theirs.
 */

/** Across all chats. Far under the ~30/s the bot may send, most of which must
 * stay free for warnings. */
export const DEFAULT_MAX_EDITS_PER_SEC = 5;
/** Edits go one after another, so one that never answers would hold them all. */
const DEFAULT_EDIT_TIMEOUT_MS = 15_000;

const errorDescription = (err) =>
  String(err?.response?.body?.description ?? err?.description ?? err?.message ?? '').toLowerCase();
const errorStatus = (err) => err?.response?.statusCode ?? err?.response?.body?.error_code ?? err?.statusCode ?? null;
const retryAfterMs = (err) => {
  const seconds = err?.response?.body?.parameters?.retry_after ?? err?.retry_after;
  return Number.isFinite(seconds) ? seconds * 1000 : null;
};

/**
 * @param {object} deps
 * @param {(call: {chatId: number|string, messageId: number, text: string}) => Promise<any>} deps.edit
 * @returns {{
 *   attempt: (call: {chatId: number|string, messageId: number, text: string}) => Promise<'ok'|'paused'|'lost'|'failed'>,
 *   ready: () => boolean,  false while Telegram has asked for a pause
 *   take: () => boolean,   takes one edit from this second's share, if any is left
 * }}
 */
export function createMessageEditor({
  edit,
  maxEditsPerSec = DEFAULT_MAX_EDITS_PER_SEC,
  timeoutMs = DEFAULT_EDIT_TIMEOUT_MS,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof edit !== 'function') throw new Error('edit is required');

  let pausedUntil = 0;
  let tokens = maxEditsPerSec;
  let tokensAt = now();

  function take() {
    const t = now();
    tokens = Math.min(maxEditsPerSec, tokens + ((t - tokensAt) / 1000) * maxEditsPerSec);
    tokensAt = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  }

  async function inTime(sending) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([sending, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function attempt(call) {
    try {
      await inTime(edit(call));
      return 'ok';
    } catch (err) {
      const description = errorDescription(err);
      if (description.includes('message is not modified')) return 'ok';
      const wait = retryAfterMs(err);
      if (errorStatus(err) === 429 || wait != null) {
        // Telegram's own number, and half as much again: edits are the first
        // thing to give up when the bot is near its limits.
        pausedUntil = now() + Math.max(5_000, (wait ?? 30_000) * 1.5);
        return 'paused';
      }
      if (
        errorStatus(err) === 403 ||
        description.includes('message to edit not found') ||
        description.includes("message can't be edited") ||
        description.includes('message_id_invalid') ||
        description.includes('chat not found')
      ) {
        return 'lost';
      }
      log.warn?.('[message-editor] edit failed:', err?.message ?? err);
      return 'failed';
    }
  }

  return { attempt, ready: () => now() >= pausedUntil, take };
}
