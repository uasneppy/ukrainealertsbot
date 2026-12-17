/**
 * The single answer to "what is happening right now".
 *
 * The REST API is the authority. The WebSocket stream is faster and is what
 * drives cheap freshness checks, but it cannot be trusted as the source of
 * truth for a user-facing answer: its freshness clock is reset by `heartbeat`
 * and `pong`, so a connection that is alive but has missed an `upsert` or a
 * `remove` looks perfectly healthy while its state has quietly drifted. Nothing
 * ever reconciled that drift, so a map could disagree with the API for as long
 * as the socket stayed up.
 *
 * For an air-raid map that disagreement is the whole failure mode — "there were
 * ballistic missiles inbound and the map was out of sync". So every user-facing
 * request now reads the API, and the stream is the fallback for when the API is
 * unreachable, not the default.
 *
 * Concurrent callers share one request, so a burst of "тривога" in a busy group
 * is a single fetch — but a *current* one, never a cached older answer.
 *
 * Both sources also age the threats (threatFreshness.js): NEPTUN lists a track
 * until its sources go quiet, so a missile that was shot down twenty minutes
 * ago is still in the list. Gone tracks are dropped here, once, so the map,
 * the region text and the watcher can't disagree about what "now" means.
 */

import { freshThreats, createFirstSeen } from './threatFreshness.js';
import { createFeedClock } from './feedClock.js';

/** How stale stream state may be before it stops being an acceptable fallback. */
export const DEFAULT_STREAM_FALLBACK_MS = 60_000;

/**
 * How old a REST snapshot may be, by NEPTUN's own `serverTime`, and still be
 * served as "now". Normal is a few seconds: the CDN in front of the API caches
 * for 5 s and may revalidate in the background for 25 more. Far past that the
 * CDN is serving a stale copy while the origin is down — the "live" map would
 * then be a picture of the past. Generous enough that clock skew between us
 * and NEPTUN never trips it.
 */
export const DEFAULT_REST_STALE_MS = 90_000;

export function createSnapshotSource({
  fetchSnapshot,
  getState,
  hasSnapshot,
  streamAgeMs,
  fallbackMs = DEFAULT_STREAM_FALLBACK_MS,
  restStaleMs = DEFAULT_REST_STALE_MS,
  now = () => Date.now(),
  clock = createFeedClock(),
  firstSeen = createFirstSeen(),
  log = console,
} = {}) {
  if (typeof fetchSnapshot !== 'function') throw new Error('fetchSnapshot is required');
  if (typeof getState !== 'function') throw new Error('getState is required');
  if (typeof hasSnapshot !== 'function') throw new Error('hasSnapshot is required');
  if (typeof streamAgeMs !== 'function') throw new Error('streamAgeMs is required');

  let inFlight = null;

  function fetchOnce() {
    if (!inFlight) {
      // Promise.resolve().then(...) so a synchronous throw is a rejection too.
      inFlight = Promise.resolve()
        .then(() => fetchSnapshot())
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  /**
   * The CDN caches /threats and /alerts separately, so the REST alerts can lag
   * what the socket has already delivered — and an alert that just ended would
   * come back for one read, long enough for the watcher to announce it again.
   * Alert state carries a version (the time it last changed); the higher one is
   * newer whichever path brought it. Without versions on both sides REST stays
   * the authority, as before.
   */
  function newerAlerts(rest) {
    if (!hasSnapshot()) return rest;
    const stream = getState()?.alerts;
    if (Number.isFinite(stream?.version) && Number.isFinite(rest?.version) && stream.version > rest.version) {
      return stream;
    }
    return rest;
  }

  /** Our clock minus NEPTUN's, ms (feedClock.js); 0 until it is known. */
  const skewMs = () => clock.skewMs() ?? 0;

  /**
   * Ages a list by NEPTUN's clock. One place, and one memory of when undated
   * tracks were first seen, for the API, the fallback and the watcher's
   * stream reads alike — or they would disagree about what is still there.
   */
  const fresh = (threats) => freshThreats(threats ?? [], now() - skewMs(), firstSeen);

  /**
   * `dataAt` is when the answer was true (NEPTUN's clock for the API, the last
   * socket traffic for the fallback) and `dataAgeMs` how long ago that is —
   * so a map can say "дані на 02:14, 12 с тому" instead of looking equally
   * fresh whatever it was drawn from. `skewMs` travels with the data because
   * whoever ages a target afterwards has to use the same clock.
   *
   * @returns {Promise<{threats: Array, alerts: object, source: 'api'|'stream',
   *   dataAt: number|null, dataAgeMs: number|null, skewMs: number}>}
   * @throws when the API fails and no usable stream state exists — the caller
   *         must say "не вдалося" rather than show something outdated.
   */
  async function get() {
    try {
      const snapshot = await fetchOnce();
      const builtAt = Date.parse(snapshot?.serverTime ?? '');
      clock.observe(builtAt, now());
      const skew = skewMs();
      const feedNow = now() - skew;
      if (Number.isFinite(builtAt) && feedNow - builtAt > restStaleMs) {
        // Answered, but from the past: handled exactly like an unreachable API.
        throw new Error(`NEPTUN API snapshot is ${Math.round((feedNow - builtAt) / 1000)} s old`);
      }
      return {
        threats: fresh(snapshot?.threats),
        alerts: newerAlerts(snapshot?.alerts ?? { oblasts: [], raions: [] }),
        source: 'api',
        dataAt: Number.isFinite(builtAt) ? builtAt : null,
        dataAgeMs: Number.isFinite(builtAt) ? Math.max(0, feedNow - builtAt) : null,
        skewMs: skew,
      };
    } catch (err) {
      if (hasSnapshot() && streamAgeMs() < fallbackMs) {
        log.warn?.('[neptun] API unavailable, falling back to stream state:', err?.message ?? err);
        const state = getState();
        const skew = skewMs();
        const age = streamAgeMs();
        return {
          threats: fresh(state.threats),
          alerts: state.alerts,
          source: 'stream',
          dataAt: now() - age,
          dataAgeMs: age,
          skewMs: skew,
        };
      }
      throw err;
    }
  }

  /** Same, but null instead of throwing — for callers that must skip, not guess. */
  async function getOrNull() {
    try {
      return await get();
    } catch (err) {
      log.warn?.('[neptun] No usable live state:', err?.message ?? err);
      return null;
    }
  }

  return { get, getOrNull, skewMs, fresh };
}

/**
 * Freshest-first source for the *alert watcher* — the opposite priority to the
 * map source above.
 *
 * A map is a user asking "what's true right now", so it reads authoritative
 * REST. A notification is a race: a missile is on the WebSocket the instant
 * NEPTUN sees it, while the REST snapshot can lag it by seconds. Being a few
 * seconds late on "ballistic inbound" is the failure the operator reported, so
 * the watcher reads the live stream while it's fresh.
 *
 * The safety valve is a periodic reconcile against REST (every reconcileMs):
 * the stream's `alerts` message is a full replacement, but if the socket ever
 * dropped one, the stream would sit on a stale alert state — so at least that
 * often, and whenever the stream is quiet, we read authoritative REST instead.
 * That bounds a missed "відбій" to reconcileMs rather than "until the socket
 * reconnects".
 */
export function createWatcherSource({
  apiSource,
  getState,
  hasSnapshot,
  streamAgeMs,
  freshMs = 45_000,
  reconcileMs = 30_000,
  now = () => Date.now(),
} = {}) {
  if (!apiSource || typeof apiSource.getOrNull !== 'function') {
    throw new Error('apiSource with getOrNull is required');
  }
  if (typeof getState !== 'function') throw new Error('getState is required');
  if (typeof hasSnapshot !== 'function') throw new Error('hasSnapshot is required');
  if (typeof streamAgeMs !== 'function') throw new Error('streamAgeMs is required');

  let lastReconcileAt = 0;
  const fromStream = () => {
    const s = getState();
    // The offset is learnt from the API (the socket carries no server time),
    // but the targets on the socket are stamped by the same NEPTUN clock.
    const skew = apiSource.skewMs?.() ?? 0;
    const age = streamAgeMs();
    return {
      threats: apiSource.fresh ? apiSource.fresh(s?.threats) : freshThreats(s?.threats ?? [], now() - skew),
      alerts: s?.alerts ?? { oblasts: [], raions: [] },
      source: 'stream',
      dataAt: now() - age,
      dataAgeMs: age,
      skewMs: skew,
    };
  };

  async function get() {
    const streamFresh = hasSnapshot() && streamAgeMs() < freshMs;
    const reconcileDue = now() - lastReconcileAt >= reconcileMs;

    if (streamFresh && !reconcileDue) return fromStream();

    // Reconcile against authoritative REST — or it's our only option because the
    // stream is quiet/down.
    const rest = await apiSource.getOrNull();
    if (rest) {
      lastReconcileAt = now();
      return rest;
    }
    // REST failed. A fresh stream still beats nothing; otherwise skip the tick.
    return streamFresh ? fromStream() : null;
  }

  return { get };
}
