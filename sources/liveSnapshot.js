/**
 * The single answer to "what is happening right now": targets and facts from
 * Kontur, sirens from alerts.in.ua.
 *
 * Both are read from the pollers' memory, so a question never costs a request:
 * a busy group asking «тривога» would otherwise spend the limit that keeps the
 * warnings coming. A source that is missing is said to be, in `missing` or
 * `alerts.unknown`, because its empty list means nothing.
 */

import { KONTUR_ENDPOINTS } from './konturApi.js';
import { createKonturPoller } from './konturPoller.js';
import { createKonturMapper } from './konturThreats.js';
import { createAlertsUaPoller } from './alertsUaPoller.js';
import { createFeedClock } from '../neptun/feedClock.js';
import { freshThreats, createFirstSeen } from '../neptun/threatFreshness.js';

/** How long the first question waits for the first answers. */
const FIRST_LOAD_MS = 8_000;

/**
 * @param {object}   options
 * @param {string}   [options.konturKey]
 * @param {string}   [options.alertsToken]
 * @param {() => Promise<object>} options.getGeo  Boundaries, for a target's region.
 * @param {number}   [options.waitMs]
 * @param {typeof createKonturPoller}   [options.konturPoller]  Makes the poller. A
 *   factory, as the snapshot's listeners go in when a poller is built.
 * @param {ReturnType<typeof createKonturMapper>} [options.konturMapper]
 * @param {typeof createAlertsUaPoller} [options.alertsPoller]  Likewise a factory.
 */
export function createLiveSnapshot({
  konturKey,
  alertsToken,
  getGeo,
  waitMs = FIRST_LOAD_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  log = console,
  konturPoller = createKonturPoller,
  konturMapper = createKonturMapper({ now }),
  alertsPoller = createAlertsUaPoller,
} = {}) {
  const clock = createFeedClock();
  const firstSeen = createFirstSeen();
  const listeners = new Set();
  let running = false;
  let geo = null;
  // Settled once: the first load is over, whether or not everything arrived.
  let firstLoad = Promise.resolve();
  let endFirstLoad = () => {};

  const listenerFailed = (err) => log.error?.('[live] listener failed:', err?.message ?? err);

  function emit(change) {
    for (const listener of listeners) {
      // One listener's fault must not keep the news from the next.
      try {
        listener(change)?.catch?.(listenerFailed);
      } catch (err) {
        listenerFailed(err);
      }
    }
  }

  /** Our clock minus Kontur's, ms (feedClock.js); 0 until it is known. */
  const skewMs = () => clock.skewMs() ?? 0;

  const wiring = { now, setTimer, clearTimer, log };
  const kontur = konturPoller({
    ...wiring,
    apiKey: konturKey,
    onAnswer(endpoint, threats, at) {
      const built = kontur.generatedAt();
      if (built) clock.observe(built.at, built.receivedAt);
      konturMapper.observe(endpoint, threats, at);
    },
    onChange: (endpoint) => emit({ source: 'kontur', endpoint }),
  });
  const sirens = alertsPoller({
    ...wiring,
    token: alertsToken,
    onChange: () => emit({ source: 'alerts' }),
  });

  function loadGeo() {
    return Promise.resolve()
      .then(() => getGeo())
      .then((loaded) => { geo = loaded ?? geo; })
      .catch((err) => log.warn?.('[live] boundaries unavailable:', err?.message ?? err));
  }

  function start() {
    if (running) return;
    running = true;
    let timer = null;
    firstLoad = new Promise((resolve) => {
      endFirstLoad = () => {
        clearTimer(timer);
        resolve();
      };
      timer = setTimer(endFirstLoad, waitMs);
    });
    kontur.start();
    sirens.start();
    // The boundaries are part of the first load: without them the first answer
    // would place no target in any oblast.
    Promise.all([kontur.ready(), sirens.ready(), loadGeo()]).then(endFirstLoad);
  }

  function stop() {
    running = false;
    kontur.stop();
    sirens.stop();
    // Nothing more is coming; whoever is waiting gets what there is.
    endFirstLoad();
  }

  /**
   * `dataAt` is the oldest answer in use (our clock) and `dataAgeMs` how long
   * ago that was. `skewMs` travels with the data because whoever ages a target
   * afterwards has to use the same clock.
   *
   * @returns {Promise<{threats: object[], facts: object[], missing: string[],
   *   alerts: {oblasts: object[], raions: object[], cities: object[], unknown: boolean},
   *   dataAt: number, dataAgeMs: number, skewMs: number, source: 'live'}>}
   * @throws when both sources are missing: there is nothing to say "now" about.
   */
  async function get() {
    // Asked again in case the last read of them failed, but waited for only as
    // part of the first load: targets without a region beat a late answer.
    loadGeo();
    await firstLoad;

    const missing = kontur.missing();
    const { alerts, okAt: sirensOkAt } = sirens.read();
    if (missing.length === KONTUR_ENDPOINTS.length && !alerts) {
      throw new Error('no data from Kontur or from alerts.in.ua');
    }

    const { threats, facts } = konturMapper.view({ missing, geo });
    const skew = skewMs();
    const dataAt = Math.min(...[kontur.okAt(), sirensOkAt].filter((at) => at !== null));
    return {
      threats: freshThreats(threats, now() - skew, firstSeen),
      facts,
      missing,
      alerts: alerts
        ? { ...alerts, unknown: false }
        : { oblasts: [], raions: [], cities: [], unknown: true },
      dataAt,
      dataAgeMs: Math.max(0, now() - dataAt),
      skewMs: skew,
      source: 'live',
    };
  }

  // The watchers ask every few seconds: an outage is logged when it begins and
  // when it ends, not once a tick.
  let without = false;

  /** Same, but null instead of throwing — for callers that must skip, not guess. */
  async function getOrNull() {
    try {
      const snapshot = await get();
      if (without) log.info?.('[live] Live state is back');
      without = false;
      return snapshot;
    } catch (err) {
      if (!without) log.warn?.('[live] No usable live state:', err?.message ?? err);
      without = true;
      return null;
    }
  }

  return {
    start,
    stop,
    get,
    getOrNull,
    skewMs,
    /** @returns a function that removes the listener. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stats: () => ({ kontur: kontur.stats(), alerts: sirens.stats() }),
  };
}
