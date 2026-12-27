/**
 * How long until a target reaches a place — the question a distance alone
 * doesn't answer: 90 km is under a minute for a ballistic missile and half an
 * hour for a Shahed.
 *
 * Everything here is an estimate from a reported position, a reported course
 * and a *typical* speed for the type. So the rules for using it are strict:
 *   • an unknown course gives no time at all (null), never a guessed one;
 *   • callers use a time to warn earlier, never to decide a target is no
 *     longer a threat — a wrong course must not be able to cancel a warning;
 *   • a time shown to people is rounded and prefixed "≈".
 */

import { haversineKm, bearingDeg, pointInFeature, featureBbox, distanceToBboxKm } from './regionContext.js';
import { threatClass } from './threatMeta.js';
import { identifyWeapon, FAST_KMH } from './weapons.js';
import { FRESHNESS_BY_TYPE } from './threatFreshness.js';

/**
 * Typical cruise speeds, km/h. Rough by design (the analysis asked for them to
 * be tuned on recorded raids — see neptun/replay.js); erring fast is the safe
 * side, because a faster assumed target is warned about sooner.
 */
export const TYPICAL_SPEED_KMH = Object.freeze({
  ballistic: 6000,
  mig31k: 2500,
  kab: 950,
  missile: 800,
  jet: 450,
  uav: 170,
  recon: 120,
  fpv: 100,
  unknown: 300,
});

/** A measured speed this far from what the missile can do is a bad measurement. */
const MEASURED_RANGE = [0.6, 1.5];

/**
 * The speed to count with: the named missile's own where the feed names one,
 * the type's otherwise. A slow name never slows down what the feed calls
 * ballistic — of two readings that disagree the faster one warns in time.
 */
export function typicalSpeedKmh(threat) {
  const cls = threatClass(threat);
  const byType = TYPICAL_SPEED_KMH[cls] ?? TYPICAL_SPEED_KMH.unknown;
  const named = identifyWeapon(threat)?.speedKmh;
  const typical = named && !(cls === 'ballistic' && named < FAST_KMH) ? named : byType;
  const measured = threat?.motion?.speedSource === 'measured' ? Number(threat.motion.speedKmh) : NaN;
  return measured >= typical * MEASURED_RANGE[0] && measured <= typical * MEASURED_RANGE[1] ? measured : typical;
}

/**
 * The speed for deciding *when to warn*: never below the type's own. Knowing
 * that it is a slow «Бандероль» makes the time we say longer; it is no reason
 * to say it later than for a missile nobody named.
 */
export function warningSpeedKmh(threat) {
  return Math.max(typicalSpeedKmh(threat), TYPICAL_SPEED_KMH[threatClass(threat)] ?? TYPICAL_SPEED_KMH.unknown);
}

/**
 * Minutes of warning each type gets: a target expected in the region within
 * this time is "approaching", however many kilometres that is. `factor`
 * widens it for the "maximum" chat mode.
 */
const ETA_THRESHOLD_MIN = Object.freeze({
  ballistic: 6,
  missile: 12,
  kab: 5,
  jet: 10,
  uav: 10,
  recon: 10,
  fpv: 5,
});

export function etaThresholdMin(type, factor = 1) {
  return (ETA_THRESHOLD_MIN[String(type ?? '').toLowerCase()] ?? 10) * factor;
}

const EARTH_R_KM = 6371;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

/** The point `distanceKm` from (lat, lon) along `bearing` (degrees from north). */
export function projectPoint(lat, lon, bearing, distanceKm) {
  const δ = distanceKm / EARTH_R_KM;
  const θ = toRad(bearing);
  const φ1 = toRad(lat);
  const λ1 = toRad(lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: toDeg(φ2), lon: ((toDeg(λ2) + 540) % 360) - 180 };
}

const hasCourse = (p) =>
  Number.isFinite(p?.lat) && Number.isFinite(p?.lon) && Number.isFinite(p?.heading);

const eta = (distanceKm, speedKmh) => ({
  distanceKm,
  minutes: speedKmh > 0 ? (distanceKm / speedKmh) * 60 : null,
});

/**
 * Time until a target on a straight course enters a circle (a city and the
 * area around it). Null when the course is unknown, points away or passes the
 * circle by — the closest point of the course is what counts, not whether the
 * centre lies within some cone of it, so a pass along the edge is caught.
 *
 * @returns {{ distanceKm: number, minutes: number|null } | null}
 */
export function etaToCircle(position, centre, radiusKm, speedKmh) {
  if (!Number.isFinite(position?.lat) || !Number.isFinite(position?.lon)) return null;
  if (!Number.isFinite(centre?.lat) || !Number.isFinite(centre?.lon)) return null;
  const d = haversineKm(position.lat, position.lon, centre.lat, centre.lon);
  if (d <= radiusKm) return { distanceKm: 0, minutes: 0 };
  if (!Number.isFinite(position.heading)) return null;
  // Flat-earth triangle: fine at the few hundred kilometres this is used for.
  const off = toRad(position.heading - bearingDeg(position.lat, position.lon, centre.lat, centre.lon));
  const along = d * Math.cos(off);
  const cross = Math.abs(d * Math.sin(off));
  if (along <= 0 || cross > radiusKm) return null;
  return eta(Math.max(0, along - Math.sqrt(radiusKm * radiusKm - cross * cross)), speedKmh);
}

/**
 * Time until a target on a straight course is at a place — level with it, if
 * the course passes a little to the side. This is the number people are told:
 * «підліт ≈ 15 хв» is about the city, not about the edge of a circle drawn
 * around it for deciding when to warn. Null when the course is unknown, points
 * away, or passes further than `maxPassKm` from the place.
 *
 * @returns {{ distanceKm: number, minutes: number|null } | null}
 */
export function etaToPoint(position, place, maxPassKm, speedKmh) {
  if (!hasCourse(position) || !Number.isFinite(place?.lat) || !Number.isFinite(place?.lon)) return null;
  const d = haversineKm(position.lat, position.lon, place.lat, place.lon);
  const off = toRad(position.heading - bearingDeg(position.lat, position.lon, place.lat, place.lon));
  const along = d * Math.cos(off);
  if (along <= 0 || Math.abs(d * Math.sin(off)) > maxPassKm) return null;
  return eta(along, speedKmh);
}

const STEP_KM = 4;

/**
 * Time until a target on a straight course crosses into a GeoJSON feature (an
 * oblast): the course is walked in small steps until a point lands inside,
 * then the crossing is narrowed down. Null when the course is unknown or does
 * not cross the feature within `maxKm`.
 *
 * @returns {{ distanceKm: number, minutes: number|null } | null}
 */
export function etaToFeature(position, feature, speedKmh, { maxKm = 500 } = {}) {
  if (!feature || !Number.isFinite(position?.lat) || !Number.isFinite(position?.lon)) return null;
  if (pointInFeature(position.lat, position.lon, feature)) return { distanceKm: 0, minutes: 0 };
  if (!hasCourse(position)) return null;
  const bbox = featureBbox(feature);
  if (!bbox || distanceToBboxKm(position.lat, position.lon, bbox) > maxKm) return null;
  const at = (km) => projectPoint(position.lat, position.lon, position.heading, km);
  const inside = (km) => {
    const p = at(km);
    // The bounding box first: the polygon test walks every vertex of an
    // oblast border, and most steps of most courses are nowhere near it.
    if (p.lat < bbox.minLat || p.lat > bbox.maxLat || p.lon < bbox.minLon || p.lon > bbox.maxLon) return false;
    return pointInFeature(p.lat, p.lon, feature);
  };
  for (let km = STEP_KM; km <= maxKm; km += STEP_KM) {
    if (!inside(km)) continue;
    let lo = km - STEP_KM;
    let hi = km;
    for (let n = 0; n < 6; n += 1) {
      const mid = (lo + hi) / 2;
      if (inside(mid)) hi = mid;
      else lo = mid;
    }
    return eta(hi, speedKmh);
  }
  return null;
}

/** Below this a report is simply the position. */
const ESTIMATE_MIN_AGE_MS = 20_000;
/** Beyond this a straight line is no longer a prediction worth acting on. */
const ESTIMATE_MAX_AGE_MS = 3 * 60_000;
/**
 * A missile is counted on for as long as its report counts as live: stopped at
 * three minutes, one last seen seven minutes ago was given four minutes more
 * than it had. Drones turn too often for that.
 */
const estimateMaxAgeMs = (threat) => {
  const type = String(threat?.type ?? '').toLowerCase();
  return type === 'missile' || type === 'kab' ? FRESHNESS_BY_TYPE[type].staleMs : ESTIMATE_MAX_AGE_MS;
};
/** Share of the distance flown that is added to the uncertainty. */
const ESTIMATE_DRIFT = 0.35;

/**
 * Where a target probably is now, given where it was last reported and its
 * course: between two reports a missile covers tens of kilometres, so a
 * position a minute old understates how close it is. The estimate comes with
 * an uncertainty that grows with the time flown, and `estimated: true` so no
 * caller prints it as a fact.
 *
 * Only ever used to warn earlier. A threat is never dropped, or called gone,
 * because its estimated position left a region.
 */
export function estimatePosition(threat, nowMs, { maxMs = estimateMaxAgeMs(threat), minMs = ESTIMATE_MIN_AGE_MS, speedKmh = typicalSpeedKmh(threat) } = {}) {
  const base = {
    lat: threat?.lat ?? null,
    lon: threat?.lon ?? null,
    estimated: false,
    uncertaintyKm: Number.isFinite(threat?.uncertaintyKm) ? threat.uncertaintyKm : null,
    ageMs: null,
  };
  if (!hasCourse(threat) || threat.destination === true || threat.areaOnly === true) return base;
  // The source has moved it already; moved twice, it is past where it is.
  if (threat.positionEstimated === true) return base;
  if (!Number.isFinite(threat.seenAt) || !Number.isFinite(nowMs)) return base;
  const ageMs = nowMs - threat.seenAt;
  if (ageMs < minMs) return { ...base, ageMs: Math.max(0, ageMs) };
  const flownKm = (speedKmh * Math.min(ageMs, maxMs)) / 3_600_000;
  const p = projectPoint(threat.lat, threat.lon, threat.heading, flownKm);
  return {
    lat: p.lat,
    lon: p.lon,
    estimated: true,
    uncertaintyKm: (base.uncertaintyKm ?? 0) + flownKm * ESTIMATE_DRIFT,
    ageMs,
  };
}

/** "≈ 6 хв" for people; empty when there is no time to state. */
export function formatEta(minutes) {
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'менш як хвилина';
  return `≈ ${Math.round(minutes)} хв`;
}

/**
 * The same with what it is the time *to*: «підліт ≈ 6 хв» is the city itself,
 * an oblast has no single point to arrive at, so there it is «до межі області».
 * «(оцінка)» when it was worked out from where the target probably is by now
 * and not from its last reported position.
 */
export function formatEtaTo({ etaMin, etaTo = null, estimated = false } = {}) {
  const eta = formatEta(etaMin);
  if (!eta) return '';
  return `${etaTo === 'border' ? 'до межі області' : 'підліт'} ${eta}${estimated ? ' (оцінка)' : ''}`;
}
