/**
 * Runs a recording (neptun/recorder.js) through the warning logic again and
 * returns what a chat would have been sent, and when.
 *
 * The same objects the bot uses — the alert watcher, the region notifier, the
 * chat notifier, the event watcher — with three differences: the clock is the
 * recording's, the snapshot is whatever was recorded for that moment, and the
 * "send" writes to a list. Nothing here knows Telegram exists.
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
import { formatEventNotification } from './eventDetector.js';
import { alertRoute, advisoryRoute, threatRoute } from './notifyPolicy.js';
import { NOTIFY_CATEGORIES, DEFAULT_CHAT_MODE } from './chatSettings.js';
import { stripHtml } from './telegramFormat.js';

/** How long the clock keeps running after the last frame (confirmations, held batches). */
export const DEFAULT_REPLAY_TAIL_MS = 6 * 60_000;
const REPLAY_CHAT = 'replay';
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
 * @returns {Promise<{ messages: object[], from: number|null, to: number|null, ticks: number }>}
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
} = {}) {
  const times = [...frames, ...posts].map((entry) => entry.t);
  if (!times.length || !regions.length) return { messages: [], from: null, to: null, ticks: 0 };
  const from = Math.min(...times);
  const to = Math.max(...times) + tailMs;

  let clock = from;
  const now = () => clock;
  const messages = [];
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
        ...(opts.quietAtNight ? { quietAtNight: true } : {}),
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

  const eventWatcher = createEventWatcher({
    // The feed as it stood at this moment: every post seen so far (the
    // watcher itself drops the ones that have grown old).
    fetchMessages: async () => posts.filter((post) => post.t <= clock).map((post) => post.message),
    getSnapshot: async () => currentSnapshot(),
    notify: (event) => {
      cause = { kind: 'event', region: '' };
      try {
        chatNotifier.deliver({
          category: event.category,
          key: event.kind,
          text: formatEventNotification(event),
          chatIds: [REPLAY_CHAT],
          fresh: event.wave === true,
        });
      } finally {
        cause = null;
      }
    },
    now,
    log: QUIET_LOG,
    ...eventOptions,
  });

  // Every moment something was recorded, plus the watcher's own beat between
  // them: a confirmation delay or a held batch ends on the clock, not on the
  // next change in the data.
  const moments = new Set(times);
  for (let t = from; t <= to; t += stepMs) moments.add(t);
  const ordered = [...moments].sort((a, b) => a - b);

  let ticks = 0;
  let nextEventAt = from;
  for (const t of ordered) {
    clock = t;
    while (frameIndex + 1 < frames.length && frames[frameIndex + 1].t <= t) frameIndex += 1;
    // Before the first frame nothing was recorded: there is nothing to judge.
    if (frameIndex >= 0) {
      await watcher.tick();
      ticks += 1;
    }
    if (t >= nextEventAt) {
      await eventWatcher.tick();
      nextEventAt = t + eventStepMs;
    }
    // Let the "delivered" promises settle before the clock moves on.
    await Promise.resolve();
  }

  return { messages, from, to, ticks };
}

const KYIV_CLOCK = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/** The replay as text: one block per message, as a chat would read it. */
export function formatReplay(messages) {
  if (!messages?.length) return 'За цим записом нічого не було б надіслано.';
  return messages.map((m) => {
    const head = `${KYIV_CLOCK.format(new Date(m.at))}  [${m.kind}]${m.region ? ` ${m.region}` : ''}`;
    const body = stripHtml(m.text).split('\n').map((line) => `    ${line}`).join('\n');
    return `${head}\n${body}`;
  }).join('\n\n');
}
