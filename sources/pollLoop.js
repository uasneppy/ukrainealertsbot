/**
 * The clock of one polled source: one request at a time, the interval counted
 * from start to start, and whatever wait a refusal asks for.
 *
 * A chain of timeouts rather than setInterval, because the gap changes (a rate
 * limit, a rejected key) and a slow request must not be overtaken by the next.
 */

/** Past this setTimeout overflows and fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * @param {object}   options
 * @param {string}   options.name              For the log.
 * @param {number|(() => number)} options.intervalMs  Start of one request to start of the next.
 * @param {() => Promise<void>} options.poll   One request; throwing means it failed.
 * @param {(err: Error) => number|null} [options.delayAfterError]
 *   Shortest wait, counted from the failure, before asking again.
 * @returns `start`, `stop`, `poll` (joins a running request), `ready` (resolves
 *   after the first attempt, whatever its result) and `state`.
 */
export function createPollLoop({
  name,
  intervalMs,
  poll,
  delayAfterError = () => null,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  log = console,
} = {}) {
  const state = { lastTryAt: null, lastOkAt: null, lastError: null, nextAt: null };
  let running = false;
  let timer = null;
  let inFlight = null;
  let markReady;
  const firstAttempt = new Promise((resolve) => { markReady = resolve; });

  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    state.nextAt = null;
  }

  function schedule(at) {
    cancel();
    state.nextAt = at;
    timer = setTimer(() => {
      timer = null;
      run();
    }, Math.min(Math.max(0, at - now()), MAX_TIMER_MS));
    timer?.unref?.();
  }

  async function attempt() {
    const startedAt = now();
    state.lastTryAt = startedAt;
    let wait = 0;
    try {
      await poll();
      state.lastOkAt = now();
      state.lastError = null;
    } catch (err) {
      const message = err?.message ?? String(err);
      // Once per kind of failure: a dead source polled every few seconds would
      // otherwise bury the log.
      if (message !== state.lastError) log.warn?.(`[${name}] ${message}`);
      state.lastError = message;
      wait = delayAfterError(err) ?? 0;
    }
    if (running) {
      const every = typeof intervalMs === 'function' ? intervalMs() : intervalMs;
      schedule(Math.max(startedAt + every, now() + wait));
    }
  }

  function run() {
    if (!inFlight) {
      cancel();
      inFlight = attempt().finally(() => {
        inFlight = null;
        markReady();
      });
    }
    return inFlight;
  }

  return {
    poll: run,
    ready: () => firstAttempt,
    state: () => ({ ...state }),
    start() {
      if (running) return;
      running = true;
      run();
    },
    stop() {
      running = false;
      cancel();
    },
  };
}
