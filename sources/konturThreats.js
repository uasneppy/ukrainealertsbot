/**
 * Kontur's entries → the threats every reader already understands.
 *
 * Kontur sends snapshots only. The course, the trail and the last heading are
 * therefore worked out here from what earlier answers said, and only when an
 * answer arrives: reading the result changes nothing.
 */

import { KONTUR_ENDPOINTS } from './konturApi.js';
import { resolveRegionStrict } from '../neptun/regionResolver.js';
import { haversineKm, bearingDeg, pointInFeature, featureBbox } from '../neptun/regionContext.js';
import { THREAT_NAMES_UA } from '../neptun/threatMeta.js';

/**
 * The take-off warning. Kontur lists it among the ballistic alerts, but it is
 * not one: read as a ballistic fact it would be announced as a ballistic threat,
 * and the take-off never. It is a threat, which the take-off is announced from,
 * and a fact of its own kind, which the answers say it from: a threat belongs to
 * no region and ages out after half an hour, while Kontur still lists it.
 */
const MIG = 'mig31k';
const JET = { type: 'uav', title: 'Реактивний БпЛА' };

/** Keys are Kontur's `threat_type`, lower-cased. */
const TYPES = new Map(Object.entries({
  drone: { type: 'uav' },
  strikeuav: { type: 'uav', subtype: 'molniya' },
  jetuav: JET,
  geran5: { ...JET, subtype: 'geran5' },
  reconuav: { type: 'recon' },
  lancet: { type: 'uav', subtype: 'lancet', title: 'Ланцет' },
  fpv: { type: 'fpv' },
  banderol: { type: 'missile', subtype: 'banderol' },
  missile: { type: 'missile' },
  kh22: { type: 'missile', subtype: 'kh22' },
  kab: { type: 'kab' },
  ballistic: { type: 'ballistic' },
  oniks: { type: 'ballistic', subtype: 'oniks' },
  zircon: { type: 'ballistic', subtype: 'zircon' },
  kinzhal: { type: 'ballistic', subtype: 'kinzhal' },
  oreshnik: { type: 'ballistic', subtype: 'oreshnik' },
  [MIG]: { type: 'mig31k', advisory: true },
}));

/** What an endpoint usually carries: a type nobody has seen must not hide a target. */
const USUAL_TYPE = {
  drones: 'uav',
  'cruise-missiles': 'missile',
  'guided-bombs': 'kab',
  'ballistic-missiles': 'ballistic',
};

/** Neither has anything in the air to draw: they are events. */
const FACT_KINDS = { 'drone-launches': 'uav_launch', 'ballistic-alerts': 'ballistic_threat' };
const FACT_TYPES = new Map([['launch', 'uav_launch'], ['ballisticalert', 'ballistic_threat']]);

/** These say where the object is; the others only say where it is aimed. */
const POSITION_ENDPOINTS = new Set(['drones', 'cruise-missiles']);

/** Closer to its target than this, the bearing to it is noise. */
const HEADING_MIN_KM = 1;
const TRAIL_STEP_KM = 1;
const TRAIL_MAX = 12;
/**
 * Kontur moves the position between reports by its own estimate. A new report
 * this far from it means the estimated leg was wrong, and drawing it on would
 * show a path nobody flew.
 */
const TRAIL_RESET_KM = 5;
const FORGET_AFTER_MS = 20 * 60_000;

const AREA_PREFIX_RE = /^в\s+районі\s*:?\s*/iu;
// The resolver matches by prefix and takes «Сумське», a village, for the oblast.
// Only the forms that name an oblast and nothing else count.
const OBLAST_NAME_RE = /(?:област[ьі]|обл\.?|(?:щ|чч)ин[аиу])$|^(?:(?:ар\s+)?крим|автономна республіка крим|волинь|прикарпаття|закарпаття|буковина)$/iu;

const isPoint = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon);
const positive = (n) => (Number.isInteger(n) && n > 0 ? n : null);
const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

function readName(raw) {
  const full = textOf(raw);
  const name = full.replace(AREA_PREFIX_RE, '');
  return { name, approx: name !== full };
}

/** The oblast a name stands for, spelled as the boundaries spell it; null for a place. */
function oblastNamed(name) {
  if (!OBLAST_NAME_RE.test(name)) return null;
  const region = resolveRegionStrict(name);
  if (region?.kind !== 'oblast') return null;
  return region.geoKey === 'автономна республіка крим' ? 'Автономна Республіка Крим' : region.name;
}

const boxes = new WeakMap();
function boxOf(feature) {
  if (!boxes.has(feature)) boxes.set(feature, featureBbox(feature));
  return boxes.get(feature);
}

/**
 * The oblast a point is in. The smallest one that holds it: only outer rings
 * are tested, so Київська область also "contains" Київ.
 */
function regionAt(lat, lon, geo) {
  let best = null;
  let bestSize = Infinity;
  for (const feature of geo?.oblasts?.features ?? []) {
    const box = boxOf(feature);
    if (!box || lat < box.minLat || lat > box.maxLat || lon < box.minLon || lon > box.maxLon) continue;
    const size = (box.maxLat - box.minLat) * (box.maxLon - box.minLon);
    if (size < bestSize && pointInFeature(lat, lon, feature)) {
      best = feature.properties?.region ?? null;
      bestSize = size;
    }
  }
  return best;
}

function extendTrail(memory, position, report, at) {
  const corrected = report !== memory.report && memory.position
    && haversineKm(memory.position.lat, memory.position.lon, position.lat, position.lon) >= TRAIL_RESET_KM;
  if (corrected) memory.trail = [];
  const last = memory.trail.at(-1);
  if (!last || haversineKm(last.lat, last.lon, position.lat, position.lon) >= TRAIL_STEP_KM) {
    memory.trail = [...memory.trail, { ...position, t: at }].slice(-TRAIL_MAX);
  }
  memory.position = position;
  memory.report = report;
}

/** A target with a position: its course, and the way it has come. */
function flyingFields(entry, memory, at) {
  const position = { lat: entry.current_position.lat, lon: entry.current_position.lon };
  extendTrail(memory, position, entry.timestamp, at);

  const target = isPoint(entry.target_position) ? entry.target_position : null;
  const { name, approx } = readName(entry.target_position_name);
  // An oblast's point is its centroid: flying "to" it is no course at all.
  const course = target && !oblastNamed(name) ? target : null;
  if (course && haversineKm(position.lat, position.lon, course.lat, course.lon) >= HEADING_MIN_KM) {
    memory.heading = bearingDeg(position.lat, position.lon, course.lat, course.lon);
  }

  return {
    ...position,
    locality: '',
    heading: course ? memory.heading : null,
    trail: memory.trail,
    positionEstimated: true,
    ...(course && name ? { courseTo: { name, lat: course.lat, lon: course.lon } } : {}),
    ...(approx ? { positionQuality: 'approx' } : {}),
  };
}

/**
 * The warning needs no place, so it is kept without one. What Kontur gives is
 * the carrier's base in Russia under a fixed label, which is no locality; a
 * target's point is never taken for it.
 */
function carrierFields(entry) {
  const point = [entry.current_position, entry.location].find(isPoint);
  return { lat: point?.lat ?? null, lon: point?.lon ?? null, locality: '', heading: null, trail: [] };
}

/** A target known only by what it is aimed at. */
function aimedFields(entry) {
  const { name, approx } = readName(entry.target_position.name);
  const oblast = oblastNamed(name);
  return {
    lat: entry.target_position.lat,
    lon: entry.target_position.lon,
    locality: name,
    heading: null,
    trail: [],
    destination: true,
    // The region comes from the name, so it is known without the boundaries:
    // an area-only track with no region belongs to nobody and is never shown.
    ...(oblast ? { areaOnly: true, region: oblast } : {}),
    ...(approx ? { positionQuality: 'approx' } : {}),
  };
}

function toThreat(endpoint, entry, typeName, memory, at) {
  const carrier = typeName === MIG;
  const flying = 'current_position' in entry || POSITION_ENDPOINTS.has(endpoint);
  if (!carrier && !isPoint(flying ? entry.current_position : entry.target_position)) return null;
  const known = TYPES.get(typeName) ?? { type: USUAL_TYPE[endpoint] };
  const count = positive(entry.count);
  return {
    id: entry.threat_id,
    endpoint,
    title: THREAT_NAMES_UA[known.type],
    ...known,
    ...(count > 1 ? { count } : {}),
    ...(Number.isFinite(Date.parse(entry.timestamp)) ? { updatedAt: entry.timestamp } : {}),
    ...(carrier ? carrierFields(entry) : flying ? flyingFields(entry, memory, at) : aimedFields(entry)),
  };
}

function toFact(entry, kind, memory) {
  const reported = Date.parse(entry.timestamp);
  // Kontur does not say whether `timestamp` is the first report or the latest.
  // If it is refreshed, a «з 20:14» read from it would creep forward.
  if (Number.isFinite(reported)) memory.since = Math.min(memory.since ?? reported, reported);
  return {
    id: entry.threat_id,
    kind,
    at: new Date(Number.isFinite(reported) ? reported : memory.firstAt).toISOString(),
    ...(memory.since != null ? { since: new Date(memory.since).toISOString() } : {}),
    place: readName((entry.launch_site ?? entry.location)?.name).name,
    // Kontur's 1 may mean «not stated». Settled here, or a reader that adds
    // counts up makes three such entries into three drones nobody counted.
    count: entry.count > 1 ? positive(entry.count) : null,
  };
}

/**
 * @returns {{
 *   observe: (endpoint: string, entries: object[], at?: number) => void,
 *   view: (options?: { missing?: string[], geo?: object|null }) => { threats: object[], facts: object[] },
 * }} `observe` takes every good answer of the poller; `view` is what the
 *   endpoints that are not missing said last.
 */
export function createKonturMapper({ now = () => Date.now() } = {}) {
  /** What is remembered about an id between answers. */
  const memories = new Map();
  /** endpoint → its latest answer, mapped. */
  const latest = new Map();

  function remember(id, at) {
    let memory = memories.get(id);
    if (!memory || at - memory.listedAt > FORGET_AFTER_MS) {
      memory = { firstAt: at, trail: [], heading: null, position: null, report: null };
      memories.set(id, memory);
    }
    memory.listedAt = at;
    return memory;
  }

  return {
    observe(endpoint, entries, at = now()) {
      const threats = [];
      const facts = [];
      for (const entry of entries ?? []) {
        if (!entry?.threat_id) continue;
        const typeName = textOf(entry.threat_type).toLowerCase();
        const kind = typeName === MIG ? undefined : FACT_KINDS[endpoint] ?? FACT_TYPES.get(typeName);
        const memory = remember(entry.threat_id, at);
        if (kind) {
          facts.push(toFact(entry, kind, memory));
          continue;
        }
        const threat = toThreat(endpoint, entry, typeName, memory, at);
        if (threat) threats.push(threat);
        // No place: the label is not a locality, and the carrier's base is not
        // the place at risk.
        if (typeName === MIG) {
          facts.push({ ...toFact(entry, 'mig31k_takeoff', memory), place: '', count: null });
        }
      }
      latest.set(endpoint, { threats, facts });
      for (const [id, memory] of memories) {
        if (at - memory.listedAt > FORGET_AFTER_MS) memories.delete(id);
      }
    },

    view({ missing = [], geo = null } = {}) {
      const answers = KONTUR_ENDPOINTS
        .filter((endpoint) => !missing.includes(endpoint))
        .map((endpoint) => latest.get(endpoint))
        .filter(Boolean);
      return {
        // Copies: a reader that edits its answer must not edit everyone's.
        threats: answers.flatMap(({ threats }) => threats).map((t) => ({
          ...t,
          region: t.region ?? (isPoint(t) ? regionAt(t.lat, t.lon, geo) : null),
          trail: t.trail.map((point) => ({ ...point })),
          ...(t.courseTo ? { courseTo: { ...t.courseTo } } : {}),
        })),
        facts: answers.flatMap(({ facts }) => facts).map((fact) => ({ ...fact })),
      };
    },
  };
}
