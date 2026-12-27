/**
 * Paced, retrying sender for unprompted messages (alert fan-out).
 *
 * Answering a user is one message; announcing a raid is one message per
 * subscribed chat, all at once. Telegram allows roughly 30 messages/second
 * overall and about one per second into the same chat, and a burst past that
 * comes back as 429. Those are exactly the messages that must not be dropped —
 * nobody re-asks for a notification they never knew was coming — so sends are
 * queued, paced, and retried on the server's own `retry_after`.
 *
 * The queue is per chat, not one serial line. A 429 (or a slow socket) for one
 * group used to hold every chat behind it, so a "ракета курсом на Київ" could
 * leave a minute late because some other group was flood-waited. Now a chat's
 * trouble only delays that chat, a few sends run in parallel, and the most
 * urgent message wins: a target warning jumps ahead of a queued drone-launch
 * note, and a target warning that is minutes old is not sent at all — a
 * missile "approaching" two minutes ago has already arrived or gone.
 *
 * Chats that reject permanently (bot blocked, kicked, chat deleted) are
 * reported to `onDeadChat` so their subscriptions can be dropped instead of
 * being retried forever on every alert. "Not enough rights" is *not* that: an
 * admin muting the bot for an hour must not cost the group its subscriptions,
 * so it only counts once refusals have lasted `softDeadAfterMs`.
 */

/** ~25 msg/s — comfortably under Telegram's global ceiling. */
export const DEFAULT_MIN_INTERVAL_MS = 40;
/** Telegram's per-chat limit is about one message a second. */
export const DEFAULT_PER_CHAT_INTERVAL_MS = 1000;
export const DEFAULT_MAX_RETRIES = 3;
/**
 * First transient-error backoff; doubles per attempt (1 s, 2 s, 4 s). Short
 * enough that an alert is still timely, long enough that a network blip has
 * actually passed — 40 ms retries all landed inside the same blip.
 */
export const DEFAULT_RETRY_BASE_MS = 1000;
/**
 * Total flood-wait (429 retry_after) honoured per message. 429s are the
 * expected shape of a fan-out and carry the server's own schedule, so they
 * don't burn the retry budget meant for transient errors — but a chat stuck
 * in endless flood-waits must not keep its message queued forever.
 */
export const DEFAULT_MAX_FLOOD_WAIT_MS = 60_000;
/**
 * One send that never settles (half-open socket) would hold its slot forever.
 * Everything outbound needs a deadline; a timed-out send is retried like any
 * transient error — a possible duplicate beats a missed alert.
 */
export const DEFAULT_SEND_TIMEOUT_MS = 20_000;
/** Sends in flight at once. Each still respects the global pacing. */
export const DEFAULT_MAX_IN_FLIGHT = 8;
/** How long "no rights to send" must persist before the chat counts as dead. */
export const DEFAULT_SOFT_DEAD_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Telegram takes about twenty messages a minute into one group, then refuses
 * for the rest of that minute. Six are kept for warnings: routine news waits
 * once fourteen have gone, so a missile warning never sits out a flood-wait
 * that drone counts and map requests ran into.
 */
export const GROUP_WINDOW_MS = 60_000;
export const GROUP_ROUTINE_PER_WINDOW = 14;
/** A command is asked for on purpose, so it may go further, but not to the end. */
export const GROUP_COMMANDS_PER_WINDOW = 17;

/** Lower goes first. Ties go by urgency, then arrival order. */
export const PRIORITY = Object.freeze({ target: 0, alert: 1, advisory: 2, event: 3 });
/**
 * Urgency of a message that states none. Within one priority a ballistic
 * missile (minutes) must not queue behind a cruise missile three hundred
 * kilometres out just because that one was noticed first.
 */
export const DEFAULT_URGENCY = 1000;

/** Longest single idle sleep, so a stray long timer never outlives the queue. */
const MAX_IDLE_MS = 1000;

function errorBody(err) {
  return err?.response?.body ?? null;
}

function errorParams(err) {
  return errorBody(err)?.parameters ?? err?.response?.parameters ?? err?.parameters ?? null;
}

function errorCode(err) {
  return errorBody(err)?.error_code ?? err?.code ?? err?.statusCode;
}

function errorText(err) {
  return String(errorBody(err)?.description ?? err?.description ?? err?.message ?? '').toLowerCase();
}

/**
 * Telegram's flood-wait, in ms, or null if this isn't one.
 * The error shape differs across client versions, so check the known spots
 * rather than trusting one.
 */
export function retryAfterMs(err) {
  const seconds = errorParams(err)?.retry_after ?? err?.retry_after;
  const value = Number(seconds);
  return seconds != null && Number.isFinite(value) && value >= 0 ? value * 1000 : null;
}

/**
 * The new id of a group that became a supergroup, or null. The old id is dead
 * from that moment, but the chat is not: the subscription has to move, not go.
 */
export function migratedToChatId(err) {
  const id = errorParams(err)?.migrate_to_chat_id;
  return id == null ? null : id;
}

/**
 * True when the chat will never accept messages again, so retrying is
 * pointless and the subscription should go. Deliberately narrow: a generic
 * 400 is not proof of a dead chat, and unsubscribing someone by mistake is
 * silent data loss. An upgraded group is handled by migration, and missing
 * rights by `isNoRightsError` — neither is a dead chat.
 */
export function isDeadChatError(err) {
  if (migratedToChatId(err) != null) return false;
  const code = errorCode(err);
  if (code !== 400 && code !== 403) return false;
  const description = errorText(err);
  return (
    description.includes('bot was blocked') ||
    description.includes('bot was kicked') ||
    description.includes('bot is not a member') ||
    description.includes('user is deactivated') ||
    description.includes('chat not found')
  );
}

/** An admin restricted the bot. Often temporary; see DEFAULT_SOFT_DEAD_AFTER_MS. */
export function isNoRightsError(err) {
  const code = errorCode(err);
  if (code !== 400 && code !== 403) return false;
  const description = errorText(err);
  return description.includes('have no rights to send') || description.includes('not enough rights');
}

/** The forum topic we were posting into was deleted or closed. */
export function isThreadGoneError(err) {
  const code = errorCode(err);
  if (code !== 400) return false;
  const description = errorText(err);
  return description.includes('message thread not found') || description.includes('topic_closed') || description.includes('topic closed');
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} opts
 * @param {Function} opts.send          (chatId, text, extra) => Promise
 * @param {Function} [opts.onDeadChat]  (chatId, err) => void — prune the subscription
 * @param {Function} [opts.onMigrate]   (oldChatId, newChatId) => void — move it
 * @param {Function} [opts.onThreadGone] (chatId) => void — forget the topic
 * @param {Function} [opts.onChange]    () => void — the queue changed (persist it)
 */
export function createSender({
  send,
  onDeadChat = null,
  onMigrate = null,
  onThreadGone = null,
  onChange = null,
  // (item) => boolean — asked right before a message goes out and when a
  // saved backlog is restored: is this still true? A queue is a delay, and
  // «відбій» that waited through a flood-wait may no longer be. False
  // resolves the message 'stale' instead of sending it.
  validate = null,
  // ({ chatId, text, meta }, telegramMessage) — after a successful send; the
  // only place the message id is known (live messages are edited by it).
  onSent = null,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  perChatIntervalMs = DEFAULT_PER_CHAT_INTERVAL_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  maxFloodWaitMs = DEFAULT_MAX_FLOOD_WAIT_MS,
  sendTimeoutMs = DEFAULT_SEND_TIMEOUT_MS,
  maxInFlight = DEFAULT_MAX_IN_FLIGHT,
  softDeadAfterMs = DEFAULT_SOFT_DEAD_AFTER_MS,
  sleep = defaultSleep,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof send !== 'function') throw new Error('send is required');

  /** @type {Array<object>} queued and in-flight items */
  let items = [];
  let seq = 0;
  let inFlight = 0;
  let lastDispatchAt = -Infinity;
  /** chat key → earliest next send (per-chat pacing and flood waits) */
  const chatNextAt = new Map();
  /** chat key → in flight (one message per chat at a time keeps order) */
  const chatBusy = new Set();
  /** chat key → first "no rights" refusal in the current streak */
  const noRightsSince = new Map();
  /** group key → when each of its last messages went out, oldest first */
  const postedAt = new Map();
  const drainWaiters = new Set();

  let running = false;
  let wakeUp = null;

  const key = (chatId) => String(chatId);
  const urgencyOf = (item) => (Number.isFinite(item.urgency) ? item.urgency : DEFAULT_URGENCY);
  const before = (a, b) => a.priority - b.priority || urgencyOf(a) - urgencyOf(b) || a.seq - b.seq;

  /** A validator that throws must never cost a message: unknown means send. */
  function stillTrue(item) {
    if (!validate) return true;
    try {
      return validate({ chatId: item.chatId, text: item.text, meta: item.meta ?? null, createdAt: item.createdAt }) !== false;
    } catch (err) {
      log.error?.('[sender] validate failed:', err?.message ?? err);
      return true;
    }
  }

  function hook(name, fn, ...args) {
    if (!fn) return;
    try {
      fn(...args);
    } catch (hookErr) {
      log.error?.(`[sender] ${name} failed:`, hookErr?.message ?? hookErr);
    }
  }

  function changed() {
    hook('onChange', onChange);
  }

  function wake() {
    const fn = wakeUp;
    wakeUp = null;
    fn?.();
  }

  /** Sleeps up to `ms`, or until something changes. */
  function idle(ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (wakeUp === finish) wakeUp = null;
        resolve();
      };
      wakeUp = finish;
      if (ms != null) Promise.resolve(sleep(Math.min(ms, MAX_IDLE_MS))).then(finish, finish);
    });
  }

  function settleDrains() {
    if (items.length > 0) return;
    for (const resolve of drainWaiters) resolve(true);
    drainWaiters.clear();
  }

  function finish(item, result) {
    const index = items.indexOf(item);
    if (index === -1) return;
    items.splice(index, 1);
    item.resolve(result);
    changed();
    settleDrains();
  }

  function dropExpired(t) {
    for (const item of [...items]) {
      if (!item.busy && item.expiresAt != null && t > item.expiresAt) {
        log.warn?.(`[sender] ${item.chatId}: message expired before it could go out`);
        finish(item, 'expired');
      }
    }
  }

  /** The next message of each idle chat: most urgent first, then oldest. */
  function heads() {
    const byChat = new Map();
    for (const item of items) {
      if (item.busy || chatBusy.has(item.key)) continue;
      const best = byChat.get(item.key);
      if (!best || before(item, best) < 0) {
        byChat.set(item.key, item);
      }
    }
    return [...byChat.values()];
  }

  /** Group ids are negative; a private chat has no per-minute ceiling. */
  const isGroup = (chatKey) => chatKey.startsWith('-');

  function notePost(chatKey) {
    if (!isGroup(chatKey)) return;
    const t = now();
    const recent = (postedAt.get(chatKey) ?? []).filter((at) => t - at < GROUP_WINDOW_MS);
    recent.push(t);
    postedAt.set(chatKey, recent);
    // Groups that have gone quiet are not worth remembering.
    if (postedAt.size > 500) {
      for (const [k, list] of postedAt) if (t - list.at(-1) >= GROUP_WINDOW_MS) postedAt.delete(k);
    }
  }

  /** When a group next has fewer than `limit` messages in its last minute. */
  function roomAt(chatKey, limit = GROUP_ROUTINE_PER_WINDOW) {
    const list = postedAt.get(chatKey);
    if (!list || list.length < limit) return -Infinity;
    return list[list.length - limit] + GROUP_WINDOW_MS;
  }

  function readyAt(item) {
    const paced = Math.max(chatNextAt.get(item.key) ?? -Infinity, item.notBefore);
    // Targets and alerts go whatever has been said: at worst Telegram asks
    // them to wait, which is no later than waiting here would be.
    return item.priority > PRIORITY.alert ? Math.max(paced, roomAt(item.key)) : paced;
  }

  function withTimeout(promise) {
    if (!(sendTimeoutMs > 0)) return promise;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`send timed out after ${sendTimeoutMs} ms`)), sendTimeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function forChat(chatKey) {
    return items.filter((item) => item.key === chatKey);
  }

  function handleFailure(item, err) {
    const t = now();

    const migratedTo = migratedToChatId(err);
    if (migratedTo != null && key(migratedTo) !== item.key) {
      const oldId = item.chatId;
      log.warn?.(`[sender] ${oldId} became supergroup ${migratedTo}, moving`);
      hook('onMigrate', onMigrate, oldId, migratedTo);
      const oldKey = item.key;
      for (const other of forChat(oldKey)) {
        other.chatId = migratedTo;
        other.key = key(migratedTo);
      }
      chatNextAt.delete(oldKey);
      item.notBefore = t;
      changed();
      return;
    }

    if (isThreadGoneError(err) && item.extra?.message_thread_id != null) {
      log.warn?.(`[sender] ${item.chatId}: topic is gone, posting to the main chat`);
      hook('onThreadGone', onThreadGone, item.chatId);
      for (const other of forChat(item.key)) {
        if (other.extra) {
          const { message_thread_id: _gone, ...rest } = other.extra;
          other.extra = rest;
        }
      }
      item.notBefore = t;
      changed();
      return;
    }

    if (isDeadChatError(err)) {
      log.warn?.(`[sender] ${item.chatId} is unreachable, dropping: ${err?.message ?? err}`);
      hook('onDeadChat', onDeadChat, item.chatId, err);
      for (const other of forChat(item.key)) if (other !== item && !other.busy) finish(other, 'dropped');
      finish(item, 'dropped');
      return;
    }

    if (isNoRightsError(err)) {
      const since = noRightsSince.get(item.key) ?? t;
      noRightsSince.set(item.key, since);
      if (t - since >= softDeadAfterMs) {
        log.warn?.(`[sender] ${item.chatId} has refused us for ${Math.round((t - since) / 3_600_000)} h, dropping`);
        noRightsSince.delete(item.key);
        hook('onDeadChat', onDeadChat, item.chatId, err);
        for (const other of forChat(item.key)) if (other !== item && !other.busy) finish(other, 'dropped');
        finish(item, 'dropped');
        return;
      }
      log.warn?.(`[sender] ${item.chatId}: no rights to post, keeping the subscription`);
      for (const other of forChat(item.key)) if (other !== item && !other.busy) finish(other, 'failed');
      finish(item, 'failed');
      return;
    }

    // Flood-waits are honoured outside the retry budget: a 429 during a
    // fan-out is expected, and these are exactly the messages that must not be
    // dropped after three dutiful waits. They pause this chat only.
    const floodWait = retryAfterMs(err);
    if (floodWait != null) {
      // A floor under retry_after: a server that answers retry_after=0 in a
      // loop must still consume the budget, not spin forever.
      const wait = Math.max(floodWait, minIntervalMs);
      item.floodWaitedMs += wait;
      if (item.floodWaitedMs > maxFloodWaitMs) {
        log.error?.(`[sender] giving up on ${item.chatId} after ${item.floodWaitedMs} ms of flood waits`);
        finish(item, 'failed');
        return;
      }
      chatNextAt.set(item.key, Math.max(chatNextAt.get(item.key) ?? 0, t + wait));
      return;
    }

    if (item.attempts >= maxRetries) {
      log.error?.(`[sender] giving up on ${item.chatId}: ${err?.message ?? err}`);
      finish(item, 'failed');
      return;
    }
    item.notBefore = t + retryBaseMs * 2 ** item.attempts;
    item.attempts += 1;
  }

  async function attempt(item) {
    try {
      // Called synchronously so a send is timed where it was dispatched.
      const message = await withTimeout(Promise.resolve(send(item.chatId, item.text, item.extra)));
      noRightsSince.delete(item.key);
      hook('onSent', onSent, { chatId: item.chatId, text: item.text, meta: item.meta ?? null }, message);
      finish(item, 'sent');
    } catch (err) {
      handleFailure(item, err);
    }
  }

  function dispatch(item) {
    const t = now();
    lastDispatchAt = t;
    item.busy = true;
    chatBusy.add(item.key);
    inFlight += 1;
    const chatKey = item.key;
    notePost(chatKey);
    attempt(item).finally(() => {
      inFlight -= 1;
      item.busy = false;
      chatBusy.delete(chatKey);
      // A migrated item now lives under the new key; pace that one.
      chatNextAt.set(item.key, Math.max(chatNextAt.get(item.key) ?? 0, t + perChatIntervalMs));
      wake();
    });
  }

  async function loop() {
    running = true;
    try {
      for (;;) {
        if (items.length === 0) return;
        const t = now();
        dropExpired(t);
        if (items.length === 0) return;

        if (inFlight >= maxInFlight) {
          await idle(null);
          continue;
        }

        const candidates = heads();
        const ready = candidates
          .filter((item) => readyAt(item) <= t)
          .sort(before);

        if (ready.length > 0 && !stillTrue(ready[0])) {
          log.warn?.(`[sender] ${ready[0].chatId}: message no longer true, not sent`);
          finish(ready[0], 'stale');
          continue;
        }

        if (ready.length > 0) {
          const since = t - lastDispatchAt;
          if (since < minIntervalMs) {
            await idle(minIntervalMs - since);
            continue;
          }
          dispatch(ready[0]);
          continue;
        }

        if (candidates.length === 0) {
          // Everything left is in flight; its completion wakes us.
          await idle(null);
          continue;
        }

        const next = Math.min(...candidates.map(readyAt));
        await idle(Math.max(1, next - t));
      }
    } finally {
      running = false;
      if (items.some((item) => !item.busy)) startLoop();
    }
  }

  function startLoop() {
    if (running) {
      wake();
      return;
    }
    loop().catch((err) => log.error?.('[sender] loop failed:', err?.message ?? err));
  }

  function enqueue(
    chatId,
    text,
    { priority = PRIORITY.alert, urgency = null, ttlMs = null, extra = null, createdAt = null, meta = null } = {}
  ) {
    let resolve;
    const result = new Promise((r) => {
      resolve = r;
    });
    const t = now();
    const born = createdAt ?? t;
    items.push({
      chatId,
      key: key(chatId),
      text,
      extra: extra ? { ...extra } : null,
      priority,
      urgency: Number.isFinite(urgency) ? urgency : undefined,
      // Plain JSON describing what the message claims (kind, region, …), so a
      // validator — and the next process, after a restart — can re-check it.
      meta: meta ? { ...meta } : null,
      seq: seq++,
      createdAt: born,
      expiresAt: ttlMs != null ? born + ttlMs : null,
      notBefore: -Infinity,
      attempts: 0,
      floodWaitedMs: 0,
      busy: false,
      resolve,
    });
    changed();
    startLoop();
    return result;
  }

  return {
    /**
     * Queues a message. Never rejects — resolves 'sent' | 'dropped' |
     * 'failed' | 'expired' | 'stale' (the validator said it is no longer true).
     * @param {object} [opts] { priority, urgency, ttlMs, extra, meta } — extra goes to send()
     */
    sendTo(chatId, text, opts) {
      return enqueue(chatId, text, opts);
    },

    /**
     * Resolves true once the queue is empty, or false when `timeoutMs` passes
     * first (shutdown: don't hold the process hostage to a flood-waited chat).
     */
    drain({ timeoutMs = null } = {}) {
      if (items.length === 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        drainWaiters.add(resolve);
        if (timeoutMs != null) {
          setTimeout(() => {
            drainWaiters.delete(resolve);
            resolve(false);
          }, timeoutMs);
        }
      });
    },

    pending() {
      return items.length;
    },

    /**
     * Whether any queued message could be sent at this moment. One that waits
     * for its own chat (a flood wait, pacing, a group's full minute, a send
     * still going) cannot, so nothing is gained by standing aside for it.
     */
    hasReady() {
      const t = now();
      return heads().some((item) => readyAt(item) <= t && !(item.expiresAt != null && t > item.expiresAt));
    },

    /** False while a group's minute is full but for what warnings are owed. */
    hasRoom(chatId, limit = GROUP_ROUTINE_PER_WINDOW) {
      return roomAt(key(chatId), limit) <= now();
    },

    /**
     * Room for one answer posted past this queue; counted from now, not from
     * when the answer is ready, so that a burst of questions cannot all find
     * the same free place.
     * @returns {boolean} false: there is none, do not answer
     */
    takeRoom(chatId, limit = GROUP_ROUTINE_PER_WINDOW) {
      const chatKey = key(chatId);
      if (roomAt(chatKey, limit) > now()) return false;
      notePost(chatKey);
      return true;
    },

    /**
     * What is still waiting to go out, for persisting across a restart.
     * In-flight sends are excluded: they may already have been delivered.
     */
    snapshot() {
      return items
        .filter((item) => !item.busy)
        .map(({ chatId, text, extra, priority, urgency, meta, createdAt, expiresAt }) => ({
          chatId,
          text,
          extra,
          priority,
          urgency,
          meta: meta ?? undefined,
          createdAt,
          expiresAt,
        }));
    },

    /** Re-queues a snapshot. Returns how many were queued (expired ones are not). */
    restore(list = []) {
      const t = now();
      let count = 0;
      for (const entry of Array.isArray(list) ? list : []) {
        if (entry?.chatId == null || typeof entry.text !== 'string') continue;
        if (entry.expiresAt != null && t > entry.expiresAt) continue;
        const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : t;
        const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : null;
        // The backlog was written by a process that has since died; what it
        // meant to say is checked against what is true now.
        if (!stillTrue({ chatId: entry.chatId, text: entry.text, meta, createdAt })) continue;
        enqueue(entry.chatId, entry.text, {
          priority: Number.isFinite(entry.priority) ? entry.priority : PRIORITY.alert,
          urgency: Number.isFinite(entry.urgency) ? entry.urgency : null,
          meta,
          ttlMs: entry.expiresAt != null ? entry.expiresAt - createdAt : null,
          extra: entry.extra ?? null,
          createdAt,
        });
        count += 1;
      }
      return count;
    },
  };
}
