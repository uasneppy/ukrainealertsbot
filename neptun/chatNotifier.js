/**
 * The last filter before an unprompted message reaches a chat.
 *
 * The watchers decide *what* happened; this decides who hears about it:
 *   • the chat's category settings (a chat that muted «Калібри» stays quiet),
 *   • one notice per chat per key inside a window — the same ballistic risk
 *     reaches the bot twice, once as a NEPTUN advisory placed over Kyiv and
 *     once as the Air Force's own message. Both are true; one message is the
 *     warning, the second is the bot repeating itself.
 *
 * Keys are "<kind>" for a nationwide event and "<kind>|<region>" for a
 * regional one. A nationwide warning covers its regions, so it silences the
 * regional variant that follows; a regional one never silences the nationwide
 * one, which is genuinely wider news.
 */

export const DEFAULT_DEDUPE_MS = 30 * 60 * 1000;

export function createChatNotifier({
  sendTo,
  getSettings,
  // ({ chatId, key, category, result, context }) — a message that was queued
  // but ended 'failed' or 'expired'. The chat was told nothing; the caller
  // decides what is still worth saying.
  onUndelivered = null,
  dedupeMs = DEFAULT_DEDUPE_MS,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof sendTo !== 'function') throw new Error('sendTo is required');
  if (typeof getSettings !== 'function') throw new Error('getSettings is required');

  const recent = new Map(); // chatId → Map<key, at>

  const recentlySent = (chatId, key, t) => {
    const at = recent.get(chatId)?.get(key);
    return at != null && t - at < dedupeMs;
  };
  const record = (chatId, key, t) => {
    let byKey = recent.get(chatId);
    if (!byKey) recent.set(chatId, (byKey = new Map()));
    byKey.set(key, t);
    // Old entries are dead weight after the window; keep the map bounded.
    for (const [k, at] of byKey) if (t - at >= dedupeMs) byKey.delete(k);
  };
  // "Told" used to be written down before the message was even queued, so a
  // flood-waited or expired send silenced the next thirty minutes of the same
  // warning for a chat that never saw the first. The note is made at once —
  // two reports in one tick must not both go — and taken back if the send
  // did not end in a delivery.
  const release = (chatId, key, t) => {
    const byKey = recent.get(chatId);
    if (byKey?.get(key) === t) byKey.delete(key);
  };

  function settle(promise, { id, key, t, category, context, onSettled }) {
    if (!promise || typeof promise.then !== 'function') return;
    promise
      .then((result) => {
        const delivered = result === 'sent' || result === undefined;
        if (!delivered && key) release(id, key, t);
        if (onSettled) onSettled(result);
        // 'dropped' is a chat that is gone; 'stale' was withheld on purpose.
        if (onUndelivered && (result === 'failed' || result === 'expired')) {
          onUndelivered({ chatId: id, key, category, result, context: context ?? null });
        }
      })
      .catch((err) => log.error?.('[chat-notifier] settle failed:', err?.message ?? err));
  }

  /**
   * @param {object} opts
   * @param {string|string[]} opts.category  a NOTIFY_CATEGORIES key, or several
   *                                  that must all be on (a yellow alert is both
   *                                  an alert and a yellow one)
   * @param {boolean}  [opts.optIn]   the categories are off unless the chat
   *                                  switched them on (drone pushes)
   * @param {string}   opts.text
   * @param {string[]} opts.chatIds
   * @param {string}   [opts.key]     dedupe key; omit for messages that must always go
   * @param {boolean}  [opts.fresh]   the caller vouches this is a new event, not
   *                                  a repeat: it goes out inside the window,
   *                                  and is still noted under its key
   * @param {Function} [opts.render]  (chatId) => text | { text, sendOpts?, onSettled? } | null —
   *                                  per-chat content, for messages that depend
   *                                  on what that chat was already told or on its
   *                                  settings; null skips the chat
   * @param {object}   [opts.sendOpts] passed through to sendTo (priority, ttl, …)
   * @param {object}   [opts.context]  handed back to onUndelivered
   * @returns {{ sent: string[], muted: string[], deduped: string[] }}
   */
  function deliver({
    category,
    text,
    chatIds = [],
    key = null,
    render = null,
    sendOpts = null,
    fresh = false,
    optIn = false,
    context = null,
  }) {
    const t = now();
    const result = { sent: [], muted: [], deduped: [] };
    const base = key && key.includes('|') ? key.slice(0, key.indexOf('|')) : null;
    const categories = [].concat(category);

    for (const chatId of chatIds) {
      const id = String(chatId);
      const settings = getSettings(id);
      const off = optIn
        ? categories.some((c) => settings?.[c] !== true)
        : categories.some((c) => settings?.[c] === false);
      if (off) {
        result.muted.push(id);
        continue;
      }
      if (key && !fresh && (recentlySent(id, key, t) || (base && recentlySent(id, base, t)))) {
        result.deduped.push(id);
        continue;
      }
      const rendered = render ? render(id, settings) : text;
      const body = rendered && typeof rendered === 'object' ? rendered.text : rendered;
      if (body == null) {
        result.deduped.push(id);
        continue;
      }
      if (key) record(id, key, t);
      const opts = rendered && typeof rendered === 'object' && rendered.sendOpts
        ? { ...(sendOpts ?? {}), ...rendered.sendOpts }
        : sendOpts;
      const outcome = opts ? sendTo(id, body, opts) : sendTo(id, body);
      settle(outcome, { id, key, t, category, context, onSettled: rendered?.onSettled ?? null });
      result.sent.push(id);
    }
    return result;
  }

  /** Those kinds are over: the next one is news, nationwide or for one region. */
  function reset(kinds) {
    for (const byKey of recent.values()) {
      for (const key of [...byKey.keys()]) if (kinds.includes(key.split('|')[0])) byKey.delete(key);
    }
  }

  return { deliver, reset };
}
