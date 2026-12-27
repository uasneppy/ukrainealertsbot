/**
 * Region-scoped threat/alert analysis: which threats are inside or near a
 * given oblast/city, whether an alert is active there, and Ukrainian-language
 * report/caption builders shared by the map renderer, the bot fallback text
 * and the AI prompt.
 */

import {
  THREAT_EMOJI,
  ALERT_LEVEL_RANK,
  ALERT_LEVEL_EMOJI,
  ALERT_LEVEL_WORDS,
  normalizeAlertKey,
  extractAlertKeys,
  entryAlertLevel,
  entryAlertReasons,
  maxAlertLevel,
  isAreaOnly,
  groupSize,
  threatNature,
  threatDisplayName,
  isNationwide,
} from './threatMeta.js';
import { identifyWeapon } from './weapons.js';
import { esc, b, i } from './telegramFormat.js';
import { joinSalvos, isAimed } from './salvo.js';
import { lastSeenAt, formatAge } from './threatFreshness.js';
import { DATA_CREDIT } from './sourceNotes.js';
import { activeLines, ballisticsOpen } from './activeFacts.js';
import { hromadaKeyOf } from './regionResolver.js';

// ── Geometry helpers ──────────────────────────────────────────────────────────

const EARTH_R_KM = 6371;
const toRad = (d) => (d * Math.PI) / 180;

export function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R_KM * Math.asin(Math.sqrt(a));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const DIR_FULL = ['північ', 'північний схід', 'схід', 'південний схід', 'південь', 'південний захід', 'захід', 'північний захід'];
const DIR_SHORT = ['пн', 'пн-сх', 'сх', 'пд-сх', 'пд', 'пд-зх', 'зх', 'пн-зх'];

export function bearingToWord(deg, { short = false } = {}) {
  if (!Number.isFinite(deg)) return '';
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return (short ? DIR_SHORT : DIR_FULL)[idx];
}

/** Bounding box { minLat, maxLat, minLon, maxLon } of a GeoJSON feature. */
export function featureBbox(feature) {
  const box = { minLat: Infinity, maxLat: -Infinity, minLon: Infinity, maxLon: -Infinity };
  const walk = (node) => {
    if (!Array.isArray(node)) return;
    if (node.length >= 2 && typeof node[0] === 'number' && typeof node[1] === 'number') {
      const [lon, lat] = node;
      if (lat < box.minLat) box.minLat = lat;
      if (lat > box.maxLat) box.maxLat = lat;
      if (lon < box.minLon) box.minLon = lon;
      if (lon > box.maxLon) box.maxLon = lon;
      return;
    }
    for (const child of node) walk(child);
  };
  walk(feature?.geometry?.coordinates);
  return Number.isFinite(box.minLat) ? box : null;
}

const pointInRing = (lat, lon, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]; // x = lon, y = lat
    const [xj, yj] = ring[j];
    const intersects = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
};

/** Ray-cast point-in-polygon for Polygon/MultiPolygon features (outer rings). */
export function pointInFeature(lat, lon, feature) {
  const geom = feature?.geometry;
  if (!geom) return false;
  if (geom.type === 'Polygon') return pointInRing(lat, lon, geom.coordinates?.[0] ?? []);
  if (geom.type === 'MultiPolygon') {
    return (geom.coordinates ?? []).some((poly) => pointInRing(lat, lon, poly?.[0] ?? []));
  }
  return false;
}

/** Distance from a point to a bbox (0 when inside). */
export function distanceToBboxKm(lat, lon, bbox) {
  const clampedLat = Math.min(Math.max(lat, bbox.minLat), bbox.maxLat);
  const clampedLon = Math.min(Math.max(lon, bbox.minLon), bbox.maxLon);
  return haversineKm(lat, lon, clampedLat, clampedLon);
}

/**
 * Min distance from a point to a feature's border: to the nearest point of the
 * nearest ring segment, not to the nearest vertex. Vertex distance reads too
 * far wherever a border runs straight between sparse points, and a warning
 * decided by distance must never come later because of how a polygon was
 * digitised. Unlike bbox distance, this is not ~0 for points inside the
 * bounding box but outside the polygon itself.
 *
 * The closest point of a segment is found on a flat local projection centred
 * on the query point (exact enough over one border segment), then measured
 * with the same haversine as everything else.
 */
export function distanceToFeatureKm(lat, lon, feature) {
  let best = Infinity;
  const isPos = (n) => Array.isArray(n) && n.length >= 2 && typeof n[0] === 'number' && typeof n[1] === 'number';
  const kx = Math.cos((lat * Math.PI) / 180);
  const toPoint = (pos) => {
    const d = haversineKm(lat, lon, pos[1], pos[0]);
    if (d < best) best = d;
  };
  const toSegment = (a, b) => {
    const ax = (a[0] - lon) * kx;
    const ay = a[1] - lat;
    const dx = (b[0] - a[0]) * kx;
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    // t = where along a→b the perpendicular from the point lands, clamped to the segment.
    const t = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
    toPoint([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  };
  const walk = (node) => {
    if (!Array.isArray(node)) return;
    if (isPos(node)) return toPoint(node);
    if (isPos(node[0])) {
      if (node.length === 1) return toPoint(node[0]);
      for (let i = 1; i < node.length; i++) if (isPos(node[i])) toSegment(node[i - 1], node[i]);
      return;
    }
    for (const child of node) walk(child);
  };
  walk(feature?.geometry?.coordinates);
  return best;
}

const featKey = (feature) => {
  const p = feature?.properties ?? {};
  return normalizeAlertKey(p.key ?? p.region ?? p.rayon ?? p.name);
};

export function findOblastFeature(geo, geoKey) {
  const target = normalizeAlertKey(geoKey);
  return (geo?.oblasts?.features ?? []).find((f) => featKey(f) === target) ?? null;
}

export function fmtKyivTime(iso) {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
}

/**
 * "~31 км", or "~31 км (±10)" when the feed's own uncertainty is a material part
 * of the distance. A bare "~31 км" for a position the feed places within ±10 km
 * reads as a measurement it isn't; ±4 on a 96 km distance is noise and stays
 * off the line.
 */
export function formatDistance(distanceKm, uncertaintyKm) {
  const d = Math.round(distanceKm);
  const u = Number.isFinite(uncertaintyKm) ? Math.round(uncertaintyKm) : 0;
  return u >= 5 && u * 4 >= d ? `~${d} км (±${u})` : `~${d} км`;
}

// Apostrophes are typed three ways, and a hromada missed for one is a siren missed.
const plainKey = (value) => normalizeAlertKey(value).replace(/[’ʼ`´]/g, "'");

// ── Region status ─────────────────────────────────────────────────────────────

/** Closer to the next named place than this, the target is there, not headed there. */
const AT_PLACE_KM = 1;

/**
 * The next place a moving target is aimed at, as the feed names it: `to` while
 * it is on its way, `at` once it is there. A point that already is the
 * destination, an oblast-wide track and a warning have neither.
 */
export function nextPlace(t) {
  const name = t?.courseTo?.name;
  if (!name || t.destination === true || isAreaOnly(t) || threatNature(t) === 'advisory') return { to: '', at: '' };
  const { lat, lon } = t.courseTo;
  const there = [t.lat, t.lon, lat, lon].every(Number.isFinite) && haversineKm(t.lat, t.lon, lat, lon) < AT_PLACE_KM;
  return there ? { to: '', at: name } : { to: name, at: '' };
}

const describeThreat = (t, { distanceKm, direction, directionShort, inRegion, bearingFromRegion = null }) => {
  const type = String(t?.type ?? 'unknown').toLowerCase();
  const nature = threatNature(t);
  const next = nextPlace(t);
  const weapon = identifyWeapon(t);
  return {
    id: t?.id,
    type,
    // Which list of the source it came from, so a gap in that list is not read
    // as the target having gone. Not the type: «Бандероль» is a missile that
    // arrives with the drones.
    ...(t?.endpoint ? { endpoint: t.endpoint } : {}),
    ...(t?.subtype ? { subtype: t.subtype } : {}),
    // «Х-101», with its speed, when the feed or its sources name the missile.
    weapon,
    motion: t?.motion ?? null,
    // Objects this one track stands for («Група БпЛА (5+)» → 5).
    count: groupSize(t),
    uncertaintyKm: Number.isFinite(t?.uncertaintyKm) ? t.uncertaintyKm : null,
    areaOnly: isAreaOnly(t),
    // 'advisory' is a warning that something may be used; 'tracked' is an
    // object with a position. The name already reflects it ("Загроза
    // балістики" vs "Балістика") so no caller can print a warning as a missile.
    nature,
    // «Ракета Х-101». A warning keeps its plain name: a risk of «Іскандери»
    // is not an «Іскандер».
    name: weapon && nature === 'tracked' ? `${threatDisplayName(t)} ${weapon.name}` : threatDisplayName(t),
    emoji: THREAT_EMOJI[type] ?? THREAT_EMOJI.unknown,
    // The feed sets `destination` when lat/lon is where the target is *heading*
    // ("курсом на Обухів"), not where it is. "над Обухів" would then put it
    // overhead a town it hasn't reached.
    destination: t?.destination === true && !isAreaOnly(t),
    approx: isAreaOnly(t) || t?.positionQuality === 'approx' || t?.lifecycle === 'uncertain',
    // The watcher times these records, not the feed's: without the flag it
    // would fly an already estimated position forward again.
    positionEstimated: t?.positionEstimated === true,
    title: t?.title ?? '',
    locality: t?.locality || next.at,
    courseTo: next.to,
    sourceRegion: t?.region ?? '',
    // An area-only track has no position — the feed's lat/lon is the oblast
    // centroid — so it has no coordinates, course or distance here either.
    lat: isAreaOnly(t) ? null : t?.lat,
    lon: isAreaOnly(t) ? null : t?.lon,
    heading: Number.isFinite(t?.heading) && !isAreaOnly(t) ? t.heading : null,
    headingWord: Number.isFinite(t?.heading) && !isAreaOnly(t) ? bearingToWord(t.heading) : '',
    headingShort: Number.isFinite(t?.heading) && !isAreaOnly(t) ? bearingToWord(t.heading, { short: true }) : '',
    distanceKm: Number.isFinite(distanceKm) ? Math.round(distanceKm) : null,
    direction,
    directionShort,
    // Numeric bearing from the region to the threat — lets the watcher tell an
    // approaching threat from one that's merely nearby but heading away.
    bearingFromRegion: Number.isFinite(bearingFromRegion) ? bearingFromRegion : null,
    inRegion,
    explanationShort: t?.explanationShort ?? '',
    // Set by threatFreshness: no source has updated the track for a while.
    // It stays listed (it may still be there) but says how old it is.
    stale: t?.stale === true,
    seenAt: Number.isFinite(lastSeenAt(t)) ? lastSeenAt(t) : null,
  };
};

const minSince = (entries) => {
  const times = entries
    .map((e) => new Date(e?.since ?? '').getTime())
    .filter((t) => Number.isFinite(t) && t > 0);
  return times.length ? new Date(Math.min(...times)).toISOString() : '';
};

/** An alert entry as the report and the watcher use it. */
const describeAlertEntry = (entry, fallbackKey = '') => {
  const { level, known } = entryAlertLevel(entry);
  const key = normalizeAlertKey(entry) || fallbackKey;
  return {
    key,
    name: (entry && typeof entry === 'object' && entry.name) || key,
    since: (entry && typeof entry === 'object' && entry.since) || '',
    level,
    levelKnown: known,
    reasons: entryAlertReasons(entry),
  };
};

/**
 * The level that applies across several entries, and the reasons given at that
 * level — a yellow district's "Дронова загроза" is not the reason a region is
 * red, so it is left out.
 */
const summariseLevel = (entries) => {
  let level = null;
  for (const e of entries) level = maxAlertLevel(level, e.level);
  const top = entries.filter((e) => e.level === level);
  return {
    level,
    levelKnown: top.some((e) => e.levelKnown),
    reasons: [...new Set(top.flatMap((e) => e.reasons))],
  };
};

/**
 * Does an area-only track (one that names only an oblast) concern this region?
 * An oblast: when it is that oblast. A city: when the city is in it — by its
 * parent key, or by lying inside the oblast's outer boundary, which is how
 * «Ракета на Київщину» reaches Київ, an enclave with its own alert key.
 */
const areaConcerns = (t, region, geo) => {
  const key = normalizeAlertKey(t?.region);
  if (!key) return false;
  if (region.kind === 'oblast') return key === region.geoKey;
  if (region.kind !== 'city') return false;
  if (key === region.oblastGeoKey) return true;
  const feature = findOblastFeature(geo, key);
  return feature ? pointInFeature(region.lat, region.lon, feature) : false;
};

/**
 * Builds the live status of a region: alert state + threats inside / nearby.
 *
 * @param {object} opts
 * @param {object} opts.region   Descriptor from resolveRegion() (kind oblast|city)
 * @param {Array}  opts.threats  the snapshot's threats
 * @param {object} opts.alerts   { oblasts: [], raions: [], cities?: [], unknown?: boolean };
 *        `unknown` means the siren source is down, not that nothing is on
 * @param {object} opts.geo      { oblasts, raions, ukraine } GeoJSON
 * @param {(threat: object) => number} [opts.reachKm]
 *        How far beyond the usual "nearby" range a given threat is still worth
 *        listing — a ballistic missile 300 km out is minutes away, a drone is
 *        not. Threats in that extra band are returned as `threatsFar`, apart
 *        from `threatsNear`, so reports and captions that print "nearby" keep
 *        meaning what they did.
 */
export function buildRegionStatus({ region, threats: listed = [], alerts = {}, geo = {}, reachKm = null }) {
  // Said on a line of its own: listed here too, a base inside a region would
  // put the carrier over it.
  const threats = listed.filter((t) => !isNationwide(t));
  const oblastEntries = alerts.oblasts ?? [];
  const raionEntries = alerts.raions ?? [];
  const raionKeySet = new Set(extractAlertKeys(raionEntries));
  const cityEntries = alerts.cities ?? [];

  const threatsIn = [];
  const threatsNear = [];
  const threatsFar = [];
  const reachOf = (t) => {
    const km = typeof reachKm === 'function' ? reachKm(t) : 0;
    return Number.isFinite(km) ? km : 0;
  };
  // Area-only tracks that name this region's oblast. Kept apart from in/near
  // so nothing that sorts, frames or measures by distance ever sees them.
  const threatsArea = [];
  let alertScope = null;
  let alertSince = '';
  let alertedRaions = [];
  let alertedLocal = [];
  let oblastAlert = null;
  let applicable = [];
  let refPoint = null;

  const validThreats = threats.filter(
    (t) => Number.isFinite(t?.lat) && Number.isFinite(t?.lon) && !isAreaOnly(t)
  );
  for (const t of threats) {
    if (isAreaOnly(t) && areaConcerns(t, region, geo)) {
      threatsArea.push(describeThreat(t, { distanceKm: null, direction: '', directionShort: '', inRegion: true }));
    }
  }

  if (region.kind === 'oblast') {
    const feature = findOblastFeature(geo, region.geoKey);
    const bbox = feature ? featureBbox(feature) : null;
    refPoint = bbox
      ? { lat: (bbox.minLat + bbox.maxLat) / 2, lon: (bbox.minLon + bbox.maxLon) / 2 }
      : null;

    const oblastEntry = oblastEntries.find((e) => normalizeAlertKey(e) === region.geoKey) ?? null;
    alertedRaions = raionEntries
      .filter((e) => e && typeof e === 'object' && normalizeAlertKey(e.oblast) === region.geoKey)
      .map((e) => describeAlertEntry(e));
    // Towns and hromadas under their own siren. They never put the oblast under
    // alert: some have been on for months.
    alertedLocal = cityEntries
      .filter((e) => normalizeAlertKey(e?.oblast) === region.geoKey)
      .map((e) => ({ ...describeAlertEntry(e), place: e.place, raionKey: normalizeAlertKey(e.raion) }));

    if (oblastEntry) {
      alertScope = 'oblast';
      alertSince = oblastEntry.since ?? '';
      oblastAlert = describeAlertEntry(oblastEntry, region.geoKey);
    } else if (alertedRaions.length) {
      alertScope = 'raions';
      alertSince = minSince(alertedRaions);
    }
    // Everyone in the oblast is under the oblast-wide level, and the people in
    // a red district inside a yellow oblast are under red.
    applicable = [...(oblastAlert ? [oblastAlert] : []), ...alertedRaions];

    const NEARBY_KM = 90;
    for (const t of validThreats) {
      const inside = feature ? pointInFeature(t.lat, t.lon, feature) : false;
      if (inside) {
        const d = refPoint ? haversineKm(refPoint.lat, refPoint.lon, t.lat, t.lon) : 0;
        threatsIn.push(describeThreat(t, { distanceKm: d, direction: '', directionShort: '', inRegion: true }));
        continue;
      }
      const limit = Math.max(NEARBY_KM, reachOf(t));
      if (bbox && distanceToBboxKm(t.lat, t.lon, bbox) <= limit) {
        // Cheap bbox prefilter, then honest distance to the oblast border.
        const d = distanceToFeatureKm(t.lat, t.lon, feature);
        if (d <= limit) {
          const b = refPoint ? bearingDeg(refPoint.lat, refPoint.lon, t.lat, t.lon) : NaN;
          (d <= NEARBY_KM ? threatsNear : threatsFar).push(describeThreat(t, {
            distanceKm: d,
            direction: bearingToWord(b),
            directionShort: bearingToWord(b, { short: true }),
            bearingFromRegion: b,
            inRegion: false,
          }));
        }
      }
    }
  } else if (region.kind === 'city') {
    refPoint = { lat: region.lat, lon: region.lon };
    const inKm = region.radiusKm ?? 60;
    const nearKm = Math.max(140, inKm * 2);

    const cityKey = region.alertKey ? normalizeAlertKey(region.alertKey) : '';
    const cityEntry = cityKey ? oblastEntries.find((e) => normalizeAlertKey(e) === cityKey) ?? null : null;
    const raionEntry = region.raionKey
      ? raionEntries.find((e) => normalizeAlertKey(e) === region.raionKey) ?? null
      : null;
    const parentOblastKey = region.oblastGeoKey && region.oblastGeoKey !== cityKey ? region.oblastGeoKey : '';
    const oblastEntry = parentOblastKey
      ? oblastEntries.find((e) => normalizeAlertKey(e) === parentOblastKey) ?? null
      : null;

    // Its own siren can be listed as the town or as its hromada, and hromada
    // names repeat across oblasts, so the oblast has to match too.
    const ownKeys = { city: plainKey(region.name), hromada: plainKey(hromadaKeyOf(region)) };
    const ownEntries = cityEntries.filter((e) =>
      plainKey(e?.key) === ownKeys[e.place] && normalizeAlertKey(e.oblast) === region.oblastGeoKey);

    // Every entry that covers the city: its own alert, the whole parent
    // oblast, its raion. The most severe one is what the city is under, so it
    // also decides which scope the report names; among equals the old
    // precedence holds (own city → full oblast → raion), because a full oblast
    // alert subsumes raion entries (feeds often list both at once).
    const covering = [
      cityEntry && { scope: 'city', entry: describeAlertEntry(cityEntry, cityKey) },
      ...ownEntries.map((e) => ({ scope: 'city', entry: describeAlertEntry(e) })),
      oblastEntry && { scope: 'oblast', entry: describeAlertEntry(oblastEntry, parentOblastKey) },
      raionEntry && typeof raionEntry === 'object' && { scope: 'raion', entry: describeAlertEntry(raionEntry, region.raionKey) },
    ].filter(Boolean);
    let chosen = null;
    for (const c of covering) {
      if (!chosen || ALERT_LEVEL_RANK[c.entry.level] > ALERT_LEVEL_RANK[chosen.entry.level]) chosen = c;
    }

    if (chosen) {
      alertScope = chosen.scope;
      alertSince = chosen.entry.since;
      if (chosen.scope === 'raion') {
        alertedRaions = [{ ...chosen.entry, key: region.raionKey, name: chosen.entry.name || region.raionKey }];
      }
      applicable = covering.map((c) => c.entry);
    } else if (region.raionKey && raionKeySet.has(region.raionKey)) {
      // A bare-string raion entry: an alert with no level or time attached.
      alertScope = 'raion';
      applicable = [describeAlertEntry(region.raionKey)];
    }

    for (const t of validThreats) {
      const d = haversineKm(region.lat, region.lon, t.lat, t.lon);
      if (d > Math.max(nearKm, reachOf(t))) continue;
      const b = bearingDeg(region.lat, region.lon, t.lat, t.lon);
      const desc = describeThreat(t, {
        distanceKm: d,
        direction: bearingToWord(b),
        directionShort: bearingToWord(b, { short: true }),
        bearingFromRegion: b,
        inRegion: d <= inKm,
      });
      (desc.inRegion ? threatsIn : d <= nearKm ? threatsNear : threatsFar).push(desc);
    }
  }

  alertedLocal.sort((a, b) => ALERT_LEVEL_RANK[b.level] - ALERT_LEVEL_RANK[a.level]);
  threatsIn.sort((a, b) => a.distanceKm - b.distanceKm);
  threatsNear.sort((a, b) => a.distanceKm - b.distanceKm);
  threatsFar.sort((a, b) => a.distanceKm - b.distanceKm);

  const level = alertScope != null ? summariseLevel(applicable) : { level: null, levelKnown: false, reasons: [] };

  return {
    region,
    alertUnknown: alerts.unknown === true,
    // For the siren line of a chat that follows the whole country. A district
    // alert counts: «областей — 0» under one would read as a quiet country.
    ...(region.kind === 'country' ? {
      oblastsOnAlert: new Set([
        ...extractAlertKeys(oblastEntries),
        ...extractAlertKeys(raionEntries.map((e) => e?.oblast)),
      ]).size,
    } : {}),
    alertActive: alertScope != null,
    alertScope, // 'oblast' | 'raions' | 'city' | 'raion' | null
    alertSince,
    // 'red' | 'yellow' | null — the most severe level covering the region.
    alertLevel: level.level,
    alertLevelKnown: level.levelKnown,
    alertReasons: level.reasons,
    oblastAlert,
    alertedRaions,
    alertedLocal,
    threatsIn,
    threatsNear,
    // Only filled when `reachKm` asks for it (the alert watcher).
    threatsFar,
    threatsArea,
    refPoint,
  };
}

// ── Report / caption builders ─────────────────────────────────────────────────

const sinceSuffix = (iso) => {
  const t = fmtKyivTime(iso);
  return t ? ` (з ${t})` : '';
};

// Two renderings of every line: plain (the AI prompt reads it) and
// Telegram HTML (a person reads it). `f` is the formatter set for the mode so
// the wording is written once. In plain mode the helpers pass text through.
const PLAIN = { esc: (s) => String(s ?? ''), b: (s) => String(s ?? ''), i: (s) => String(s ?? '') };
const RICH = { esc, b, i };
const fmt = (html) => (html ? RICH : PLAIN);

const levelEmoji = (level) => ALERT_LEVEL_EMOJI[level] ?? ALERT_LEVEL_EMOJI.red;

// What the alert is about, in the feed's own words ("Ракетна загроза (червоний
// рівень)"); the bare level when the feed gave a level but no reason; nothing
// when it gave neither — never a colour the feed didn't state.
const reasonLine = ({ reasons = [], level, levelKnown }, f) => {
  if (reasons.length) return f.i(reasons.join(' · '));
  if (levelKnown && ALERT_LEVEL_WORDS[level]) {
    const words = ALERT_LEVEL_WORDS[level];
    return f.i(words[0].toUpperCase() + words.slice(1));
  }
  return '';
};

// Districts grouped by level, most severe first: "🔴 Тривога у районах: …"
// and "🟡 Тривога у районах: …" as separate lines, each with its reason.
const raionGroupLines = (raions, f, { max = 5 } = {}) => {
  const lines = [];
  for (const level of ['red', 'yellow']) {
    const group = raions.filter((r) => r.level === level);
    if (!group.length) continue;
    const parts = group.slice(0, max).map((r) => `${f.esc(r.name)}${f.i(sinceSuffix(r.since))}`);
    const extra = group.length > max ? ` та ще ${group.length - max}` : '';
    lines.push(`${levelEmoji(level)} ${f.b('Тривога у районах:')} ${parts.join(', ')}${extra}`);
    const reason = reasonLine(summariseLevel(group), f);
    if (reason) lines.push(reason);
  }
  return lines;
};

// «Липецька громада», «м. Нікополь».
const localName = (entry) => entry.name.replace(/територіальна громада$/u, 'громада');

const MAX_LOCAL = 5;
const localNames = (entries, label) => {
  const extra = entries.length > MAX_LOCAL ? ` та ще ${entries.length - MAX_LOCAL}` : '';
  return `${entries.slice(0, MAX_LOCAL).map(label).join(', ')}${extra}`;
};

// Towns whose siren is worse than the one already listed over them. Where the
// entry names no listed district, the mildest listed level is what a reader
// there may take for their own.
const worseLocalLine = (status, f) => {
  const { alertedLocal = [], alertedRaions, oblastAlert } = status;
  const rankOf = (e) => ALERT_LEVEL_RANK[e.level];
  const floor = alertedRaions.length ? Math.min(...alertedRaions.map(rankOf)) : 0;
  const covering = (entry) => {
    if (oblastAlert) return rankOf(oblastAlert);
    const own = alertedRaions.find((r) => r.key === entry.raionKey);
    return own ? rankOf(own) : floor;
  };
  const worse = alertedLocal.filter((e) => rankOf(e) > covering(e));
  if (!worse.length) return '';
  const label = (e) => `${f.esc(localName(e))}${e.levelKnown ? ` — ${ALERT_LEVEL_WORDS[e.level]}` : ''}`;
  return `${f.b('Окремо:')} ${localNames(worse, label)}`;
};

const alertLine = (status, f) => {
  const { region, alertScope, alertSince, alertedRaions, oblastAlert } = status;
  const overall = { reasons: status.alertReasons, level: status.alertLevel, levelKnown: status.alertLevelKnown };
  const head = (text, level = status.alertLevel) => `${levelEmoji(level)} ${f.b(text)}${f.i(sinceSuffix(alertSince))}`;
  const withReason = (line, summary = overall) => [line, reasonLine(summary, f)].filter(Boolean).join('\n');
  if (status.alertUnknown) return `⚪ ${f.b('Стан тривоги невідомий')}`;
  switch (alertScope) {
    case 'oblast': {
      // A city under its parent oblast's alert: one line, like its own alert.
      if (!oblastAlert) return withReason(head('Тривога — вся область'));
      // The oblast itself: the oblast-wide line carries that entry's own level,
      // and a district inside it that is more severe (red inside yellow) gets
      // its own line — it is the part of the oblast that must go to shelter.
      const lines = [withReason(head('Тривога — вся область', oblastAlert.level), oblastAlert)];
      const rank = ALERT_LEVEL_RANK[oblastAlert.level];
      lines.push(...raionGroupLines(alertedRaions.filter((r) => ALERT_LEVEL_RANK[r.level] > rank), f));
      lines.push(worseLocalLine(status, f));
      return lines.filter(Boolean).join('\n');
    }
    case 'city':
      return withReason(head(`Тривога у м. ${region.name}`));
    case 'raion':
      return withReason(head(`Тривога — ${alertedRaions[0]?.name ?? 'район міста'}`));
    case 'raions':
      return [...raionGroupLines(alertedRaions, f), worseLocalLine(status, f)].filter(Boolean).join('\n');
    default: {
      const local = status.alertedLocal ?? [];
      if (!local.length) return `🟢 ${f.b('Тривоги немає')}`;
      return `${levelEmoji(local[0].level)} ${f.b('Тривога лише в окремих громадах:')} ${localNames(local, (e) => f.esc(localName(e)))}`;
    }
  }
};

// One threat, one line. A single " · " separator throughout — mixing "—",
// commas and "(…)" is what made these hard to scan on a phone.
// Where a threat is, in words: "курсом на X" when the feed names the place it
// is aimed at or marks the point as the destination, plain locality otherwise.
// An advisory has no course — it is a warning about a place, not an object
// moving toward it.
const threatPlace = (t) => {
  if (t.courseTo) return `курсом на ${t.courseTo}`;
  const place = t.locality || t.sourceRegion || '';
  if (t.destination && t.locality && t.nature !== 'advisory') return `курсом на ${t.locality}`;
  return place;
};

const threatCourse = (t, short) => {
  if (t.nature === 'advisory' || t.destination || t.courseTo || !t.headingWord) return '';
  return `курс ${short ? t.headingShort : t.headingWord}`;
};

// "БпЛА ×5" for a group, so one marker doesn't read as one drone.
const threatName = (t) => (t.count > 1 ? `${t.name} ×${t.count}` : t.name);

// A quiet track says how quiet: "оновлено 12 хв тому" is the difference
// between "it's over my town" and "it was, a while ago".
const staleNote = (t, f) => {
  if (!t.stale) return '';
  const age = t.seenAt != null ? formatAge(Date.now() - t.seenAt) : '';
  return f.i(age ? `оновлено ${age}` : 'давно без оновлень');
};

const threatLineIn = (t, { short = false, f = PLAIN } = {}) =>
  `• ${[`${t.emoji} ${f.b(threatName(t))}`, f.esc(threatPlace(t)), f.esc(threatCourse(t, short)), staleNote(t, f)].filter(Boolean).join(' · ')}`;

const threatLineNear = (t, { short = false, f = PLAIN } = {}) => {
  const dir = short ? t.directionShort : t.direction;
  // Locality alone: the parenthetical oblast doubled the line length and the
  // map already shows which oblast it's over.
  const distance = `${formatDistance(t.distanceKm, t.uncertaintyKm)}${dir ? ` на ${dir}` : ''}`;
  // Aimed at a place nearby, the distance is that of the place and follows it:
  // in front of it, it read as a missile that many kilometres out.
  const where = isAimed(t) && t.locality
    ? [`${f.esc(threatPlace(t))} (${distance})`]
    : [distance, f.esc(threatCourse(t, short)), f.esc(threatPlace(t))];
  return `• ${[`${t.emoji} ${f.b(threatName(t))}`, ...where, staleNote(t, f)].filter(Boolean).join(' · ')}`;
};

// An area-only track: the oblast it was reported for and nothing else — no
// distance, no direction, no course, because there is no point to measure from.
const threatLineArea = (t, { f = PLAIN } = {}) =>
  `• ${[`${t.emoji} ${f.b(threatName(t))}`, f.esc(t.sourceRegion || t.locality), staleNote(t, f)].filter(Boolean).join(' · ')}`;

/**
 * The body as an array of blocks. Each block is a group of lines that belong
 * together (the alert line, the in-region list, the nearby list); the callers
 * join blocks with a blank line so the sections breathe.
 */
const statusBlocks = (status, { maxIn = 8, maxNear = 5, maxArea = 3, maxActive = 3, short = false, html = false, data = null } = {}) => {
  const f = fmt(html);
  const blocks = [alertLine(status, f)];
  const area = status.threatsArea ?? [];
  const missing = data?.missing;
  if (missing) blocks.push(`⚠️ ${f.b(missing)}`);

  // A target aimed at the region is not in it. The two blocks share `maxIn`,
  // and one line of it is kept for what is on its way.
  const inside = joinSalvos(status.threatsIn);
  const there = inside.filter((t) => !isAimed(t));
  const aimed = inside.filter(isAimed);
  const shownThere = there.slice(0, Math.max(0, maxIn - Math.min(aimed.length, 1)));
  const shownAimed = aimed.slice(0, maxIn - shownThere.length);
  const countOf = (list) => list.reduce((n, t) => n + t.count, 0);
  const inBlock = (title, shown, left) => {
    const lines = [`⚠️ ${f.b(title)}`, ...shown.map((t) => threatLineIn(t, { short, f }))];
    if (left) lines.push(f.i(`…та ще ${left}`));
    blocks.push(lines.join('\n'));
  };
  if (there.length) inBlock(`У регіоні — ${there.length}`, shownThere, there.length - shownThere.length);
  // Counted in objects, shown and left out alike: a line can stand for seven.
  if (aimed.length) {
    inBlock(`Курсом на регіон — ${countOf(aimed)}`, shownAimed, countOf(aimed) - countOf(shownAimed));
  }

  if (area.length) {
    const lines = [`🗺 ${f.b(`По області, місце невідоме — ${area.length}`)}`];
    area.slice(0, maxArea).forEach((t) => lines.push(threatLineArea(t, { f })));
    if (area.length > maxArea) lines.push(f.i(`…та ще ${area.length - maxArea}`));
    blocks.push(lines.join('\n'));
  }

  if (status.threatsNear.length) {
    const lines = [`📡 ${f.b(`Поблизу — ${status.threatsNear.length}`)}`];
    const near = joinSalvos(status.threatsNear);
    near.slice(0, maxNear).forEach((t) => lines.push(threatLineNear(t, { short, f })));
    // A salvo left out counts all of itself, as it does in the title.
    const left = near.slice(maxNear).reduce((n, t) => n + (isAimed(t) ? t.count : 1), 0);
    if (left) lines.push(f.i(`…та ще ${left}`));
    blocks.push(lines.join('\n'));
  }

  if (!missing && !status.threatsIn.length && !status.threatsNear.length && !area.length) {
    // "Nothing seen" is the line people decide to stay in bed on, so it says
    // as of when — and how late that is — rather than reading as a standing
    // fact. Without a data time it stays the plain line.
    // A ballistic alert has no target to list, so an empty region is not a
    // quiet one.
    const open = ballisticsOpen(data?.active);
    const what = open ? 'цілей' : 'загроз';
    const line = data?.known
      ? `Станом на ${data.time}${data.lag ? ` (${data.lag})` : ''} ${what} у регіоні та поблизу не зафіксовано`
      : `${open ? 'Цілей' : 'Загроз'} у регіоні та поблизу не зафіксовано`;
    blocks.push(open ? line : `✅ ${line}`);
  }

  const active = activeLines(data?.active, f, { max: maxActive });
  if (active.length) blocks.push(active.join('\n'));

  return blocks;
};

/**
 * The last line of a caption: the time, and whose data it is. With `data`
 * (mapScene.describeDataTime) it is the time the data was true, and a late
 * answer is flagged; without it, the time the caption was built.
 */
export const footerLine = (date, f = PLAIN, data = null) => {
  if (data?.known) {
    return f.i([`${data.lag ? '⚠️' : '🕐'} Станом на ${data.time} за Києвом`, data.lag, DATA_CREDIT].filter(Boolean).join(' · '));
  }
  const timeStr = date.toLocaleTimeString('uk-UA', {
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv',
  });
  return f.i(`🕐 ${timeStr} за Києвом · ${DATA_CREDIT}`);
};

/**
 * Region report. Plain by default (it is the AI prompt's facts); with
 * `html: true` it is the Telegram fallback message when a render fails.
 */
export function formatRegionReport(status, opts = {}) {
  const f = fmt(opts.html);
  return [`📍 ${f.b(status.region.name)}`, ...statusBlocks(status, { maxIn: 10, maxNear: 6, ...opts })]
    .join('\n\n');
}

/**
 * Telegram photo caption for the focused map (kept under the 1024-char limit).
 * `extra` is an optional block appended before the footer — the night summary —
 * and it takes part in the shrink loop, so a long night never pushes the
 * caption over the limit.
 */
export function buildFocusCaption(status, date = new Date(), { extra = '', data = null } = {}) {
  // Captions are only ever read by Telegram, so they are always HTML.
  const header = `🗺 ${b(status.region.name)}`;
  const footer = footerLine(date, RICH, data);

  let maxIn = 7;
  let maxNear = 4;
  let maxArea = 3;
  let maxActive = 3;
  const build = () =>
    [header, ...statusBlocks(status, { maxIn, maxNear, maxArea, maxActive, short: true, html: true, data }), extra, footer].filter(Boolean).join('\n\n');
  let caption = build();
  while (caption.length > 1000 && (maxIn > 1 || maxNear > 0 || maxArea > 1 || maxActive > 1)) {
    if (maxIn > 1) maxIn -= 1;
    if (maxNear > 0) maxNear -= 1;
    if (maxArea > 1) maxArea -= 1;
    if (maxActive > 1) maxActive = 1;
    caption = build();
  }
  return caption;
}
