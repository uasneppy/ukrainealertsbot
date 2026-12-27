/**
 * Keeps asking Kontur's six endpoints, each on its own clock, within the limit
 * each one has: going over blocks the key for two minutes, and doing it more
 * than three times in an hour blocks it for two hours.
 *
 * An endpoint without a good answer for a while is *missing*, which is not the
 * same as an empty answer and must never be read as one. It is logged once when
 * that happens, with the reason, and once when the endpoint is back.
 */

import { KONTUR_ENDPOINTS, fetchKontur } from './konturApi.js';
import { createPollLoop } from './pollLoop.js';

/** Ballistics cross the country in minutes and have twice the budget. */
const BALLISTIC_INTERVAL_MS = 3_000;
const INTERVAL_MS = 5_000;
const DEFAULT_MISSING_AFTER_MS = 60_000;
/** For a 429 that names no wait: Kontur's ordinary block. */
const RATE_LIMIT_WAIT_MS = 120_000;
/** A rejected key is a configuration problem that a quick retry cannot mend. */
const BAD_KEY_WAIT_MS = 5 * 60_000;
/** How long a 429 counts against an endpoint. */
const STRIKE_MEMORY_MS = 60 * 60_000;
const MAX_SLOWDOWN = 8;
const NO_KEY = 'немає KONTUR_API_KEY';
const REPEATING = 'КОНТУР повторює старий знімок';

function delayAfterError(err) {
  if (err?.status === 429) return err.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
  if (err?.status === 401 || err?.status === 403) return BAD_KEY_WAIT_MS;
  return null;
}

/**
 * @param {object}   options
 * @param {string}   [options.apiKey]    Without one nothing is requested.
 * @param {(endpoint: string, threats: object[], at: number) => void} [options.onAnswer]
 *   Every good answer; a repeated copy from Kontur's cache is not one.
 * @param {(endpoint: string) => void} [options.onChange]
 *   The answer differs from the last one, or the endpoint became missing or came back.
 */
export function createKonturPoller({
  apiKey,
  fetchEndpoint = fetchKontur,
  onAnswer = () => {},
  onChange = () => {},
  missingAfterMs = DEFAULT_MISSING_AFTER_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  log = console,
} = {}) {
  let stopped = true;
  let generated = null;

  const endpoints = new Map(KONTUR_ENDPOINTS.map((name) => [name, createEndpoint(name)]));

  function createEndpoint(name) {
    const interval = name === 'ballistic-missiles' ? BALLISTIC_INTERVAL_MS : INTERVAL_MS;
    const e = {
      name,
      lastOkAt: null,
      builtAt: null,         // `generated_at` of the newest answer taken
      repeating: false,      // the latest answer was one already taken
      seen: null,            // the last answer, serialised, to tell a change
      up: false,             // what onChange was last told
      missingTimer: null,
      reported: false,       // the log was told it is missing
      strikes: 0,
      lastLimitAt: -Infinity,
    };

    e.slowdown = () =>
      now() - e.lastLimitAt < STRIKE_MEMORY_MS ? Math.min(MAX_SLOWDOWN, 2 ** (e.strikes - 1)) : 1;

    e.loop = createPollLoop({
      name: `kontur:${name}`,
      intervalMs: () => interval * e.slowdown(),
      delayAfterError,
      poll: () => ask(e),
      now,
      setTimer,
      clearTimer,
      log,
    });
    return e;
  }

  const isMissing = (e) => e.lastOkAt === null || now() - e.lastOkAt >= missingAfterMs;

  function tell(listener, ...args) {
    // A broken listener is not a broken source.
    try {
      listener(...args);
    } catch (err) {
      log.error?.('[kontur] listener failed:', err?.message ?? err);
    }
  }

  function disarm(e) {
    if (e.missingTimer !== null) clearTimer(e.missingTimer);
    e.missingTimer = null;
  }

  function report(e) {
    e.reported = true;
    const why = e.loop.state().lastError ?? (e.repeating ? REPEATING : 'no answer');
    log.warn?.(`[kontur] ${e.name} missing: ${why}`);
  }

  // Its own timer, because an endpoint sitting out a block is not asking, and
  // still has to be reported missing on time. One that has never answered is
  // counted from the start.
  function arm(e) {
    disarm(e);
    const since = e.up ? e.lastOkAt : now();
    e.missingTimer = setTimer(() => {
      e.missingTimer = null;
      report(e);
      if (!e.up) return;
      e.up = false;
      tell(onChange, e.name);
    }, Math.max(0, since + missingAfterMs - now()));
    e.missingTimer?.unref?.();
  }

  async function ask(e) {
    let answer;
    try {
      answer = await fetchEndpoint(e.name, { apiKey });
    } catch (err) {
      if (err?.status === 429) {
        e.strikes = now() - e.lastLimitAt < STRIKE_MEMORY_MS ? e.strikes + 1 : 1;
        e.lastLimitAt = now();
      }
      throw err;
    }
    if (stopped) return;

    // Kontur answers from a cache. A snapshot no newer than the last one says
    // nothing about now: counted as an answer, a stuck cache would keep the past
    // on the map. Not a failed request either, as one repeat is routine and
    // would fill the log.
    e.repeating = answer.generatedAt !== null && e.builtAt !== null && answer.generatedAt <= e.builtAt;
    if (e.repeating) return;
    e.builtAt = answer.generatedAt ?? e.builtAt;

    const at = now();
    const seen = JSON.stringify(answer.threats);
    const changed = !e.up || seen !== e.seen;
    e.lastOkAt = at;
    e.seen = seen;
    e.up = true;
    if (e.reported) log.log?.(`[kontur] ${e.name} is back`);
    e.reported = false;
    if (answer.generatedAt !== null) generated = { at: answer.generatedAt, receivedAt: at };
    arm(e);

    tell(onAnswer, e.name, answer.threats, at);
    if (changed) tell(onChange, e.name);
  }

  const all = () => [...endpoints.values()];

  return {
    start() {
      if (!stopped || !apiKey) return;
      stopped = false;
      for (const e of all()) {
        arm(e);
        e.loop.start();
      }
    },
    stop() {
      stopped = true;
      for (const e of all()) {
        e.loop.stop();
        disarm(e);
      }
    },
    /** Resolves once every endpoint has been tried; at once without a key. */
    ready: () => (apiKey ? Promise.all(all().map((e) => e.loop.ready())).then(() => {}) : Promise.resolve()),
    missing: () => all().filter(isMissing).map((e) => e.name),
    /** The oldest last good answer among the endpoints that are not missing. */
    okAt() {
      const times = all().filter((e) => !isMissing(e)).map((e) => e.lastOkAt);
      return times.length ? Math.min(...times) : null;
    },
    /** When Kontur built its latest answer, and when that arrived. */
    generatedAt: () => (generated ? { ...generated } : null),
    stats: () =>
      Object.fromEntries(
        all().map((e) => [
          e.name,
          {
            lastOkAt: e.lastOkAt,
            lastError: apiKey
              ? e.loop.state().lastError ?? (e.repeating && isMissing(e) ? REPEATING : null)
              : NO_KEY,
            missing: isMissing(e),
            slowed: e.slowdown() > 1,
          },
        ])
      ),
  };
}
