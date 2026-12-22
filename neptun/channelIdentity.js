/**
 * Which channel a post in NEPTUN's feed came from.
 *
 * The feed names a channel by its @handle — or, for some of them, by its
 * display title: the Air Force posts arrive under «Повітряні Сили ЗСУ», not
 * "@kpszsu". The trusted list is written in handles, so those posts matched
 * nothing and two of the three trusted channels were ignored without a trace.
 * Here every name becomes one canonical, lower-case handle, before anything
 * downstream (trust, dedupe, the night log, the quoted source) looks at it.
 *
 * NEPTUN publishes the pairs at /api/v1/sources. The two that matter most are
 * built in as well: a take-off must not go unheard because a directory
 * request failed.
 */

/** Titles of the trusted channels, known without asking anyone. */
const BUILT_IN = new Map([
  ['повітряні сили зсу', '@kpszsu'],
  ['повітряні сили зс україни', '@kpszsu'],
  ['розвідка неба', '@rozvidkaneba'],
]);

export const DEFAULT_REFRESH_MS = 6 * 60 * 60 * 1000;
/** An unfamiliar title asks for a fresh directory, but not on every poll. */
export const DEFAULT_RETRY_MS = 10 * 60 * 1000;

const tidy = (name) => String(name ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
/** A bare handle, with or without the @ — titles have spaces or Cyrillic. */
const HANDLE_RE = /^@?[a-z0-9_]+$/u;

export function createChannelDirectory({
  fetchSources = null,   // () => Promise<Array<{ handle, title }>>
  refreshMs = DEFAULT_REFRESH_MS,
  retryMs = DEFAULT_RETRY_MS,
  now = () => Date.now(),
  log = console,
} = {}) {
  let learnt = new Map();
  let okAt = null;
  let triedAt = null;
  let inFlight = null;

  function canonical(name) {
    const s = tidy(name);
    if (!s) return '';
    if (HANDLE_RE.test(s)) return s.startsWith('@') ? s : `@${s}`;
    // Built in first: a directory entry cannot rename a trusted channel.
    return BUILT_IN.get(s) ?? learnt.get(s) ?? s;
  }

  /** Reads the directory. A failure keeps whatever was known before it. */
  function refresh() {
    if (typeof fetchSources !== 'function') return Promise.resolve();
    if (inFlight) return inFlight;
    triedAt = now();
    inFlight = Promise.resolve()
      .then(fetchSources)
      .then((sources) => {
        const next = new Map();
        for (const { handle, title } of Array.isArray(sources) ? sources : []) {
          const h = tidy(handle);
          const t = tidy(title);
          if (HANDLE_RE.test(h) && t && !HANDLE_RE.test(t)) next.set(t, h.startsWith('@') ? h : `@${h}`);
        }
        if (next.size) learnt = next;
        okAt = now();
      })
      .catch((err) => log.warn?.('[channels] directory not read:', err?.message ?? err))
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  /**
   * The same posts, each under its channel's handle. Never waits: a directory
   * that is due for a refresh is asked in the background and helps the next
   * poll, because the posts in hand may be a launch.
   */
  function canonicalize(posts) {
    let unfamiliar = false;
    const out = posts.map((m) => {
      const channel = canonical(m?.channel);
      if (channel && !channel.startsWith('@')) unfamiliar = true;
      return channel === m?.channel ? m : { ...m, channel };
    });
    const t = now();
    const due = okAt == null || t - okAt >= refreshMs || unfamiliar;
    if (due && (triedAt == null || t - triedAt >= retryMs)) refresh();
    return out;
  }

  return { canonical, canonicalize, refresh };
}
