/**
 * Keeps asking alerts.in.ua which sirens are on, within the limit it sets per IP
 * (8–10 requests a minute, 12 at most).
 *
 * Without a good answer for a while the sirens are *unknown*, which is not the
 * same as no alert and must never be read as it.
 */

import { fetchActiveAlerts } from './alertsUaApi.js';
import { toAlertState } from './alertsUaAlerts.js';
import { createPollLoop } from './pollLoop.js';
import { SourceError } from './sourceError.js';

const DEFAULT_INTERVAL_MS = 8_000;
const DEFAULT_MISSING_AFTER_MS = 60_000;
/** For a 429 that names no wait: the limit is counted by the minute. */
const RATE_LIMIT_WAIT_MS = 60_000;
/** A rejected token is a configuration problem that a quick retry cannot mend. */
const BAD_TOKEN_WAIT_MS = 5 * 60_000;
const NO_TOKEN = 'немає ALERTS_IN_UA_TOKEN';

function delayAfterError(err) {
  if (err?.status === 429) return err.retryAfterMs ?? RATE_LIMIT_WAIT_MS;
  if (err?.status === 401 || err?.status === 403) return BAD_TOKEN_WAIT_MS;
  return null;
}

/**
 * @param {object}     options
 * @param {string}     [options.token]     Without one nothing is requested.
 * @param {() => void} [options.onChange]
 *   The alerts differ from the last ones, or the source became missing or came back.
 */
export function createAlertsUaPoller({
  token,
  fetchAlerts = fetchActiveAlerts,
  onChange = () => {},
  intervalMs = DEFAULT_INTERVAL_MS,
  missingAfterMs = DEFAULT_MISSING_AFTER_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  log = console,
} = {}) {
  let stopped = true;
  let alerts = null;
  let seen = null;           // the last state, serialised, to tell a change
  let since = null;          // Last-Modified of the answer that state came from
  let lastOkAt = null;
  let up = false;            // what onChange was last told
  let missingTimer = null;

  const loop = createPollLoop({
    name: 'alerts.in.ua',
    intervalMs,
    delayAfterError,
    poll: ask,
    now,
    setTimer,
    clearTimer,
    log,
  });

  const isMissing = () => lastOkAt === null || now() - lastOkAt >= missingAfterMs;

  function tell() {
    // A broken listener is not a broken source.
    try {
      onChange();
    } catch (err) {
      log.error?.('[alerts.in.ua] listener failed:', err?.message ?? err);
    }
  }

  function disarm() {
    if (missingTimer !== null) clearTimer(missingTimer);
    missingTimer = null;
  }

  // Its own timer, because a source sitting out a block is not asking, and still
  // has to be reported missing on time.
  function arm() {
    disarm();
    missingTimer = setTimer(() => {
      missingTimer = null;
      up = false;
      tell();
    }, Math.max(0, lastOkAt + missingAfterMs - now()));
    missingTimer?.unref?.();
  }

  async function ask() {
    const answer = await fetchAlerts({ token, since });
    if (stopped) return;
    let changed = !up;
    if (answer.notModified) {
      // «Unchanged» is only an answer when there is something it can be unchanged from.
      if (alerts === null) throw new SourceError('alerts.in.ua: 304 with nothing held', { status: 304 });
    } else {
      alerts = toAlertState(answer.alerts);
      since = answer.lastModified ?? null;
      const state = JSON.stringify(alerts);
      changed ||= state !== seen;
      seen = state;
    }
    lastOkAt = now();
    up = true;
    arm();

    if (changed) tell();
  }

  return {
    start() {
      if (!stopped || !token) return;
      stopped = false;
      if (up) arm();
      loop.start();
    },
    stop() {
      stopped = true;
      loop.stop();
      disarm();
    },
    /** Resolves once the first request has ended; at once without a token. */
    ready: () => (token ? loop.ready() : Promise.resolve()),
    /** `alerts` is null while the source is missing. */
    read: () => (isMissing() ? { alerts: null, okAt: null } : { alerts, okAt: lastOkAt }),
    stats: () => ({
      lastOkAt,
      lastError: token ? loop.state().lastError : NO_TOKEN,
      missing: isMissing(),
    }),
  };
}
