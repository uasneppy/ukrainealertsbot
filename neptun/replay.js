/**
 * Runs a recording (neptun/recorder.js) through the warning logic again and
 * returns what a chat would have been sent, and when.
 *
 * The same objects the bot uses — the alert watcher, the region notifier, the
 * chat notifier, the event watcher, the ballistic attack and its messages — with
 * three differences: the clock is the recording's, the snapshot is whatever was
 * recorded for that moment, and "send" and "edit" write to lists. Nothing here
 * knows Telegram exists.
 *
 * One imaginary chat is subscribed to every region asked for, with default
 * settings in the mode asked for. The first look is silent, exactly like a
 * fresh subscription: what was already on the board when the recording
 * starts is not announced.
 */

import { createAlertWatcher, DEFAULT_INTERVAL_MS } from './alertWatcher.js';
import { createRegionNotifier } from './regionNotifier.js';
import { createChatNotifier } from './chatNotifier.js';
import { createTargetDedupe } from './targetDedupe.js';
import { createEventWatcher, DEFAULT_EVENT_POLL_MS } from './eventWatcher.js';
import { createEventFanout } from './eventFanout.js';
import { createAttackRuntime } from './attackRuntime.js';
import { alertRoute, advisoryRoute, threatRoute } from './notifyPolicy.js';
import { NOTIFY_CATEGORIES, DEFAULT_CHAT_MODE } from './chatSettings.js';
import { stripHtml } from './telegramFormat.js';

/** How long the clock keeps running after the last frame (confirmations, held batches). */
export const DEFAULT_REPLAY_TAIL_MS = 6 * 60_000;
const REPLAY_CHAT = 'replay';
/** The attack messages' own beat (attackMessages.js). */
const ATTACK_STEP_MS = 3_000;
const QUIET_LOG = { log() {}, warn() {}, error() {} };

/**
 * Text of a recording → its frames and posts, each in time order. A line that
 * does not parse (a write cut short by a crash) is counted, not fatal.
 */
export function parseRecording(text) {
  const frames = [];
  const posts = [];
  let skipped = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!entry || !Number.isFinite(entry.t)) {
      skipped += 1;
    } else if (entry.k === 's') {
      frames.push({ t: entry.t, snapshot: entry.d ?? null });
    } else if (entry.k === 'p' && entry.d && typeof entry.d.text === 'string') {
      posts.push({ t: entry.t, message: entry.d });
    } else {
      skipped += 1;
    }
  }
  frames.sort((a, b) => a.t - b.t);
  posts.sort((a, b) => a.t - b.t);
  return { frames, posts, skipped };
}

/**
 * @param {object} options
 * @param {{t: number, snapshot: object|null}[]} options.frames
 * @param {{t: number, message: object}[]} [options.posts]
 * @param {object[]} options.regions   resolved regions (regionResolver) to "subscribe" to
 * @param {object} options.geo         { oblasts, raions } feature collections
 * @param {string} [options.mode]      chat mode: calm | standard | max
 * @param {boolean} [options.drones]   switch the opt-in drone pushes on
 * @param {object} [options.watcherOptions]  overrides for createAlertWatcher
 * @param {object} [options.eventOptions]    overrides for createEventWatcher
 * @param {boolean} [options.watchTargets]   false: the attack is told from posts only
 * @returns {Promise<{ messages: object[], edits: { at: number, text: string }[],
 *   from: number|null, to: number|null, ticks: number }>}
 *   each message says whether it would have arrived `silent`
 */
export async function replayRecording({
  frames = [],
  posts = [],
  regions = [],
  geo,
  mode = DEFAULT_CHAT_MODE,
  drones = false,
  stepMs = DEFAULT_INTERVAL_MS,
  eventStepMs = DEFAULT_EVENT_POLL_MS,
  tailMs = DEFAULT_REPLAY_TAIL_MS,
  watcherOptions = {},
  eventOptions = {},
  watchTargets = true,
} = {}) {
  const times = [...frames, ...posts].map((entry) => entry.t);
  if (!times.length || !regions.length) return { messages: [], edits: [], from: null, to: null, ticks: 0 };
  const from = Math.min(...times);
  const to = Math.max(...times) + tailMs;

  let clock = from;
  const now = () => clock;
  const messages = [];
  const edits = [];
  // Set while one watcher event is being turned into messages, so each
  // message can be labelled with what caused it.
  let cause = null;

  const settings = Object.fromEntries(NOTIFY_CATEGORIES.map(({ key, defaultOff }) => [key, defaultOff ? false : true]));
  if (drones) settings.drones = true;

  const chatNotifier = createChatNotifier({
    sendTo: (chatId, text, opts = {}) => {
      messages.push({
        at: clock,
        kind: cause?.kind ?? 'other',
        region: cause?.region ?? '',
        text,
        silent: Boolean(opts.quietAtNight),
      });
      return Promise.resolve('sent');
    },
    getSettings: () => settings,
    now,
    log: QUIET_LOG,
  });
  const notifyRegionEvent = createRegionNotifier({
    chatNotifier,
    targetDedupe: createTargetDedupe({ now }),
    getMode: () => mode,
    routes: { alertRoute, advisoryRoute, threatRoute },
  });

  let frameIndex = -1;
  const currentSnapshot = () => (frameIndex >= 0 ? frames[frameIndex].snapshot : null);

  const watcher = createAlertWatcher({
    getSnapshot: async () => currentSnapshot(),
    getGeo: async () => geo,
    listRegions: () => regions.map((region) => ({ region, chatIds: [REPLAY_CHAT] })),
    notify: (event) => {
      cause = {
        kind: event.kind,
        region: event.region?.name ?? (event.regions ?? []).map((entry) => entry.region?.name).filter(Boolean).join(', '),
      };
      try {
        return notifyRegionEvent(event);
      } finally {
        cause = null;
      }
    },
    now,
    ...watcherOptions,
  });

  let messageId = 0;
  const attack = createAttackRuntime({
    getSnapshot: async () => currentSnapshot(),
    getGeo: async () => geo,
    subscriptions: () => [{ chatId: REPLAY_CHAT, regions }],
    getSettings: () => settings,
    watchTargets,
    send: (chatId, text, { meta, extra } = {}) => {
      messages.push({ at: clock, kind: 'attack', region: '', text, silent: Boolean(extra?.disable_notification) });
      // Delivered at once: the id is what later edits are aimed at.
      messageId += 1;
      attack.messages.onSent({ chatId, text, meta }, { message_id: messageId });
      return Promise.resolve('sent');
    },
    editor: {
      ready: () => true,
      take: () => true,
      attempt: async ({ text }) => {
        edits.push({ at: clock, text });
        return 'ok';
      },
    },
    now,
    log: QUIET_LOG,
  });

  const announceEvent = createEventFanout({
    chatNotifier,
    subscriptions: () => [{ chatId: REPLAY_CHAT, regions }],
    getMode: () => mode,
    getSettings: () => settings,
    now,
  });
  const eventWatcher = createEventWatcher({
    // The feed as it stood at this moment: every post seen so far (the
    // watcher itself drops the ones that have grown old).
    fetchMessages: async () => posts.filter((post) => post.t <= clock).map((post) => post.message),
    getSnapshot: async () => currentSnapshot(),
    notify: (event) => {
      cause = { kind: 'event', region: '' };
      try {
        announceEvent(event);
      } finally {
        cause = null;
      }
    },
    onBallistic: (post) => attack.attack.post(post),
    ballisticRunning: () => attack.attack.running(),
    now,
    log: QUIET_LOG,
    ...eventOptions,
  });

  // Every moment something was recorded, plus the watcher's own beat between
  // them: a confirmation delay or a held batch ends on the clock, not on the
  // next change in the data. The attack messages keep a shorter beat of theirs.
  const watched = new Set(times);
  for (let t = from; t <= to; t += stepMs) watched.add(t);
  const moments = new Set(watched);
  for (let t = from; t <= to; t += ATTACK_STEP_MS) moments.add(t);
  const ordered = [...moments].sort((a, b) => a - b);

  let ticks = 0;
  let nextEventAt = from;
  for (const t of ordered) {
    clock = t;
    let fresh = false;
    while (frameIndex + 1 < frames.length && frames[frameIndex + 1].t <= t) {
      frameIndex += 1;
      fresh = true;
    }
    // Before the first frame nothing was recorded: there is nothing to judge.
    if (frameIndex >= 0 && watched.has(t)) {
      await watcher.tick();
      ticks += 1;
    }
    if (t >= nextEventAt) {
      await eventWatcher.tick();
      nextEventAt = t + eventStepMs;
    } else if (fresh) {
      // Live, a change in Kontur's facts is not left for the next poll.
      await eventWatcher.tickFacts();
    }
    if (frameIndex >= 0) await attack.messages.check();
    // Let the "delivered" promises settle before the clock moves on.
    await Promise.resolve();
  }

  return { messages, edits, from, to, ticks };
}

const KYIV_CLOCK = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/** The replay as text: one block per message or edit, as a chat would get them. */
export function formatReplay(messages, edits = []) {
  if (!messages?.length) return 'За цим записом нічого не було б надіслано.';
  const entries = [
    ...messages.map((m) => ({
      at: m.at, text: m.text,
      head: `${m.silent ? '🔇' : '🔔'} [${m.kind}]${m.region ? ` ${m.region}` : ''}`,
    })),
    // Stable sort: an edit never comes before the message of the same moment.
    ...edits.map((e) => ({ at: e.at, text: e.text, head: '✏️ [редагування]' })),
  ].sort((a, b) => a.at - b.at);
  return entries.map(({ at, head, text }) => {
    const body = stripHtml(text).split('\n').map((line) => `    ${line}`).join('\n');
    return `${KYIV_CLOCK.format(new Date(at))}  ${head}\n${body}`;
  }).join('\n\n');
}
