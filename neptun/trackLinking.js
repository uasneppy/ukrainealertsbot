/**
 * Recognising one target under two track ids.
 *
 * A target is known by the id its source gives it, and a source that regroups
 * its reports can give it a new one — so one missile can become "a new missile approaching"
 * twice. This module answers a narrow question: given the tracks that have
 * just vanished and the ones that have just appeared, which new id is
 * plausibly an old track continuing?
 *
 * The match is deliberately strict, because the two mistakes are not equal: a
 * missed link costs a repeated warning; a wrong link merges two targets and
 * the second one is never announced. So: same type, recently vanished, the
 * new point reachable at the type's typical speed, not behind a known course,
 * and unambiguous — if two old tracks fit one new point about equally, nothing
 * is linked. It is also off unless TRACK_LINKING is set (see bot.js).
 */

import { haversineKm, bearingDeg } from './regionContext.js';
import { typicalSpeedKmh } from './kinematics.js';

/** An old track is only a candidate this long after it was last seen. */
export const DEFAULT_LINK_MAX_GAP_MS = 3 * 60_000;
/** Position noise allowed on top of the distance the type could have flown. */
const SLACK_KM = 12;
/** Speeds vary; a track may be this much faster than typical. */
const SPEED_MARGIN = 1.5;
/** A second candidate this close to the best one makes the match ambiguous. */
const AMBIGUITY_RATIO = 1.5;

const hasPosition = (t) => Number.isFinite(t?.lat) && Number.isFinite(t?.lon);

/**
 * @param {object} opts
 * @param {Array<{id, type, lat, lon, heading?, lastSeenAt, title?}>} opts.vanished
 *        tracks known earlier and absent from the feed now
 * @param {Array<{id, type, lat, lon, title?}>} opts.appeared  ids never seen before
 * @param {number} opts.now
 * @returns {Map<string, string>} new id → old id
 */
export function linkTracks({ vanished = [], appeared = [], now, maxGapMs = DEFAULT_LINK_MAX_GAP_MS } = {}) {
  const candidates = [];
  for (const fresh of appeared) {
    if (fresh?.id == null || !hasPosition(fresh)) continue;
    const fits = [];
    for (const old of vanished) {
      if (old?.id == null || !hasPosition(old)) continue;
      if (String(old.type) !== String(fresh.type)) continue;
      const gapMs = now - old.lastSeenAt;
      if (!Number.isFinite(gapMs) || gapMs < 0 || gapMs > maxGapMs) continue;
      const km = haversineKm(old.lat, old.lon, fresh.lat, fresh.lon);
      const reach = (typicalSpeedKmh(old) * SPEED_MARGIN * gapMs) / 3_600_000 + SLACK_KM;
      if (km > reach) continue;
      // With a known course, a point clearly behind the track is another target.
      if (Number.isFinite(old.heading) && km > SLACK_KM) {
        const raw = Math.abs(((bearingDeg(old.lat, old.lon, fresh.lat, fresh.lon) - old.heading + 540) % 360) - 180);
        if (raw > 90) continue;
      }
      fits.push({ oldId: old.id, km });
    }
    if (!fits.length) continue;
    fits.sort((a, b) => a.km - b.km);
    if (fits.length > 1 && fits[1].km <= Math.max(fits[0].km * AMBIGUITY_RATIO, fits[0].km + 3)) continue;
    candidates.push({ newId: fresh.id, oldId: fits[0].oldId, km: fits[0].km });
  }
  // Each old track continues as at most one new id: the closest.
  candidates.sort((a, b) => a.km - b.km);
  const links = new Map();
  const taken = new Set();
  for (const c of candidates) {
    if (taken.has(c.oldId)) continue;
    taken.add(c.oldId);
    links.set(c.newId, c.oldId);
  }
  return links;
}
