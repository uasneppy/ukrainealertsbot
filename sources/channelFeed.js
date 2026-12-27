/**
 * Reads the posts of a few public channels, each by its handle through its t.me
 * preview: the whole page the first time, then only what follows the last post
 * seen.
 *
 * It has no timer of its own; whoever calls `fetchAll` sets the pace. A channel
 * that fails is left alone for longer each time and costs the others nothing.
 */

import { fetchChannelFeed } from '../channelMessages.js';

export const DEFAULT_CHANNELS = Object.freeze(['@kpszsu', '@monitorwarr', '@war_monitor']);

const FIRST_BACKOFF_MS = 20_000;
const MAX_BACKOFF_MS = 120_000;

/** A title has spaces or Cyrillic; a handle never does. */
const HANDLE_RE = /^@?([a-z0-9_]+)$/;

/** `@name` in lower case; null for a title, or for «all», which names no channel. */
export function canonicalChannel(name) {
  const match = HANDLE_RE.exec(String(name ?? '').trim().toLowerCase());
  return match && match[1] !== 'all' ? `@${match[1]}` : null;
}

/**
 * The channels to read for a configured list. An `.env` written for NEPTUN's
 * feed may hold only titles or `all`; that means the defaults, never silence.
 * An empty list stays empty: it is how «none» arrives.
 */
export function chooseChannels(list) {
  if (list === undefined) return { channels: [...DEFAULT_CHANNELS], ignored: [] };
  const handles = list.map(canonicalChannel);
  const ignored = list.filter((_, index) => handles[index] === null);
  const channels = [...new Set(handles.filter(Boolean))];
  return { channels: channels.length || !list.length ? channels : [...DEFAULT_CHANNELS], ignored };
}

const postNumber = (post) => Number(String(post.id).split('/')[1]);

/**
 * @param {object}   options
 * @param {string[]} [options.channels]  Handles; see `chooseChannels`.
 * @returns `fetchAll()`, the new posts of all channels, oldest first, which
 *   rejects when not one channel could be read; and `stats()` for each channel.
 */
export function createChannelFeed({
  channels,
  fetchChannel = fetchChannelFeed,
  now = () => Date.now(),
  log = console,
} = {}) {
  const chosen = chooseChannels(channels);
  if (chosen.ignored.length) {
    log.warn?.(
      `[channelFeed] not channel handles: ${chosen.ignored.join(', ')}; reading ${chosen.channels.join(', ')}`
    );
  }

  const states = chosen.channels.map((handle) => ({
    handle,
    last: undefined,       // the highest post number handed out
    failures: 0,
    waitUntil: -Infinity,
    lastOkAt: null,
    lastError: null,
    skipped: false,        // whether the latest read left it waiting
  }));
  let inFlight = null;

  /** New posts of one channel; null when it is waiting or has just failed. */
  async function read(state) {
    const startedAt = now();
    state.skipped = startedAt < state.waitUntil;
    if (state.skipped) return null;
    let posts;
    try {
      posts = await fetchChannel(state.handle, { after: state.last });
    } catch (err) {
      const message = err?.message ?? String(err);
      // Once per kind of failure, or a dead channel buries the log.
      if (message !== state.lastError) log.warn?.(`[channelFeed] ${state.handle}: ${message}`);
      state.lastError = message;
      state.failures += 1;
      // Back-off runs from the try, so that a caller on a round interval does
      // not miss the turn by the time the refusal took; Retry-After runs from
      // the refusal, which is what it counts from.
      state.waitUntil = err?.status === 429 && err.retryAfterMs != null
        ? now() + err.retryAfterMs
        : startedAt + Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (state.failures - 1));
      return null;
    }
    state.failures = 0;
    state.waitUntil = -Infinity;
    state.lastOkAt = now();
    state.lastError = null;

    // With nothing newer the page is empty, but for an album whose later parts
    // are numbered above its post: t.me shows that one again.
    const seen = state.last ?? 0;
    const fresh = posts.filter((post) => postNumber(post) > seen);
    for (const post of fresh) state.last = Math.max(state.last ?? 0, postNumber(post));
    return fresh.map((post) => ({ ...post, channel: state.handle }));
  }

  async function readAll() {
    const results = await Promise.all(states.map(read));
    if (states.length && results.every((posts) => posts === null)) {
      const why = states.map((s) =>
        `${s.handle}: ${s.skipped ? `waiting after «${s.lastError}»` : s.lastError}`);
      throw new Error(`no channel was read (${why.join('; ')})`);
    }
    // ISO dates sort as text; a post without one goes first rather than last,
    // where it would pass for the newest.
    return results
      .flatMap((posts) => posts ?? [])
      .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  }

  return {
    // Joined while running: two reads from the same post would hand it out twice.
    fetchAll() {
      inFlight ??= readAll().finally(() => { inFlight = null; });
      return inFlight;
    },
    stats: () =>
      Object.fromEntries(
        states.map((s) => [s.handle, { lastOkAt: s.lastOkAt, lastError: s.lastError }])
      ),
  };
}
