/**
 * Watches subscribed regions and reports two kinds of unprompted notification:
 *
 *   • Alert transitions — тривога starting / відбій — per region, and a
 *     running alert changing level (yellow ↔ red, see threatMeta.js).
 *   • Live threat events — a fast, dangerous target (missile, KAB)
 *     appearing near a subscribed region or entering it. These are the
 *     "react now" notifications the operator asked for. Ballistics are not
 *     among them: they are told once per attack, not once per track id.
 *   • Advisories — NEPTUN marks a *risk* ("Балістична загроза" over Kyiv, a
 *     MiG-31K in the air) with the same threat types it uses for tracked
 *     objects. Read as an object, a ballistic advisory became "балістика
 *     наближається, ~40 км" for a missile nobody had launched. So advisories
 *     are told apart (threatMeta.threatNature), phrased as a warning, and said
 *     once per region per quiet window — not on every re-issued track id.
 *
 * Rules that keep this a notifier and not a firehose:
 *
 *  1. Never announce from stale data. If the stream isn't fresh the tick is
 *     skipped entirely — an "відбій" or a phantom missile from a dead socket is
 *     worse than silence, because people act on it.
 *  2. Edge-triggered, and the first observation only seeds state. A restart must
 *     not re-blast "тривога" — or "ракета летить" — for things already in the
 *     sky when the bot came up.
 *  3. Confirmation is asymmetric for alerts: тривога goes out at once, відбій
 *     must hold for CONFIRM_OFF_MS first (a premature all-clear is the costly
 *     mistake). Levels follow the same rule: yellow → red is announced at once,
 *     red → yellow must hold like an all-clear — people leave the shelter on it.
 *  4. Threat events are event-based, not continuous. A target is announced when
 *     it appears (approaching) and again when it enters the region — never per
 *     tick as it drifts, which is the main source of spam. Only high-priority
 *     types qualify; drones/recon are covered by the region alert and the map.
 *     An area-only target («Ракета на Одеську область») is announced to that
 *     oblast as exactly that — no distance, no "над" — and again once it has a
 *     real position.
 *  5. An advisory is said once. NEPTUN re-issues advisory tracks under new ids
 *     as sources repeat the warning; each would otherwise be "news" again.
 *     After one announcement the same kind of advisory for the same region is
 *     silent for advisoryQuietMs, however many ids it goes through.
 *
 *  6. Time, not kilometres. A target is "approaching" when it is expected in
 *     the region within the minutes its type allows (kinematics.js) — or, as
 *     before, when it is close and heading this way. The old distance rule is
 *     kept beside the new one: an estimate may only ever warn earlier.
 *  7. Silence is not calm. When the data has been gone for a while and a
 *     region has an alert or a target, people are told once that the bot is
 *     blind — and once more when it can see again.
 *  8. Targets and sirens come from two sources that fail apart. Each is judged
 *     on its own: unknown sirens change no alert state, and a target list that
 *     is missing neither removes what it held nor, coming back for the first
 *     time, makes it news.
 *
 * Dependencies are injected so the whole thing is testable without a socket.
 */

import { buildRegionStatus, fmtKyivTime, formatDistance, findOblastFeature } from './regionContext.js';
import { subscribedRegions } from './subscriptions.js';
import { ALERT_LEVEL_EMOJI, ALERT_LEVEL_WORDS, THREAT_EMOJI, maxAlertLevel } from './threatMeta.js';
import { esc, b, i } from './telegramFormat.js';
import {
  typicalSpeedKmh, warningSpeedKmh, etaThresholdMin, etaToCircle, etaToPoint, etaToFeature, estimatePosition, formatEtaTo,
} from './kinematics.js';
import { isFastMissile } from './weapons.js';
import { missingNote, sirenLine } from './sourceNotes.js';
import { KONTUR_ENDPOINTS } from '../sources/konturApi.js';
import { linkTracks } from './trackLinking.js';

/** Alert start: announced as soon as it is observed. */
export const DEFAULT_CONFIRM_ON_MS = 0;
/**
 * All-clear: must hold this long before it's announced, so a feed that briefly
 * flaps off-then-on doesn't sound the retreat. A premature "відбій" is the
 * costly mistake, so this stays non-zero — but 30 s balances that against not
 * making people wait a minute-plus for a real all-clear. Tunable via
 * CONFIRM_OFF_MS.
 */
export const DEFAULT_CONFIRM_OFF_MS = 30_000;
/**
 * Safety-net poll. The fast path is wake() — the stream nudges the watcher the
 * moment a threat changes — so this only has to catch changes the stream can't
 * signal (e.g. an alert flip the API shows but the socket missed). Kept short so
 * even that path is timely.
 */
export const DEFAULT_INTERVAL_MS = 8_000;
/**
 * wake() coalesces bursts: at most one triggered tick this often. Kept short
 * because a stream-backed tick is cheap (no network) — the point is only to
 * fold a flurry of upserts into one check.
 */
export const DEFAULT_MIN_TICK_GAP_MS = 1_500;

/**
 * How long the bot may have been down and its persisted state still be worth
 * reconciling against. After a long outage the transitions people missed are
 * history, not news. Measured from `lastAliveAt` (the heartbeat before the
 * restart), not from the state's own timestamp: a region that has been quiet
 * since yesterday has an old `at` and perfectly current state.
 */
export const DEFAULT_STALE_STATE_MS = 6 * 60 * 60 * 1000;

/**
 * How long a vanished target id is remembered. NEPTUN answers alternate
 * between the stream and REST, and a track drops out of one read and back into
 * the next; a missile that wobbles out of the approach cone comes back into
 * it. Forgetting the id at once made each of those a second "ракета
 * наближається" for the same missile.
 */
export const DEFAULT_THREAT_FORGET_MS = 10 * 60 * 1000;

/**
 * Fast, dangerous types that get per-target live notifications. MiG-31K is
 * deliberately absent: the marker is the carrier aircraft over Russia, so
 * "MiG-31K approaching, 110 km" is never true of anyone's region — its
 * take-off is a nationwide event and is announced by the event watcher.
 * Ballistics are absent too, and stay out whatever the option says: a message
 * per track id made eight missiles read as dozens.
 */
export const DEFAULT_LIVE_ALERT_TYPES = ['missile', 'kab'];
/**
 * After an advisory (e.g. ballistic risk) is announced for a region, the same
 * kind of advisory there stays silent this long. Sources repeat the warning
 * every few minutes through the night; one message is the warning, the rest
 * is noise that teaches people to mute the bot.
 */
export const DEFAULT_ADVISORY_QUIET_MS = 30 * 60 * 1000;
/**
 * For a whole-oblast subscription, KAB events are said at most this often.
 * Along the front an oblast sees guided bombs every few minutes all day; a
 * message for each teaches people to mute the bot, and then they miss the
 * missile. The towns under them are covered by their own (city) subscriptions,
 * which are not throttled. Held events are counted into the next message.
 */
export const DEFAULT_KAB_OBLAST_QUIET_MS = 10 * 60 * 1000;
/** A "near" target this far or closer, and approaching, is worth announcing. */
export const DEFAULT_LIVE_ALERT_KM = 120;
/**
 * A missile as fast as ballistics (Х-22, «Циркон»), this far or closer and not
 * flying away, is announced at once: at its speed 400 km is about four
 * minutes, and by the time it is within the usual 120 km there is under a
 * minute left.
 */
export const DEFAULT_BALLISTIC_KM = 400;
/**
 * The same, for a marker of such a missile the feed gives no course for. With
 * a course the wide radius is safe: the missile is flying at the region or it is not.
 * Without one, 400 km took in half the country — Київ was told a missile
 * «наближається» that sat over Високопілля, 395 km away, with nothing saying
 * it was coming. Inside 200 km the unknown is still a minute or two of flight,
 * so it is said, as what it is: a target whose course nobody knows.
 */
export const DEFAULT_BALLISTIC_NO_COURSE_KM = 200;
/**
 * While a target is in or close to a region, its all-clear must hold this
 * long instead of the usual confirmOffMs: an alert lifted with a missile still
 * overhead is the case where a flapping feed costs the most.
 */
export const DEFAULT_CONFIRM_OFF_THREAT_MS = 90_000;
/**
 * How long the feed must be unreadable before people in an affected region
 * are told. The snapshot source already refuses data older than 45 s, so the
 * message goes out after roughly a minute and a half without real data.
 */
export const DEFAULT_DATA_LOST_MS = 45_000;
/** Drone types that get the opt-in "drone close by" notifications. */
export const DEFAULT_DRONE_TYPES = ['uav', 'fpv', 'recon'];
/** A drone this close to a city is "here", whatever its course. */
export const DEFAULT_DRONE_KM = 25;
/** Drone notifications for one region are at most this frequent; the rest is batched. */
export const DEFAULT_DRONE_QUIET_MS = 3 * 60_000;
/** A target absent from the data this long is shown as gone on a live message. */
export const DEFAULT_LIVE_GONE_MS = 45_000;
/** The "maximum" chat mode hears about a target at this multiple of the usual lead time. */
const FAR_FACTOR = 2;
/** An advisory this far outside the region is still offered: to everyone / to "maximum" only. */
const ADVISORY_NEAR_KM = 30;
const ADVISORY_FAR_KM = 100;
/** Inside a city's zone a time is given only to a missile that will pass this close. */
const CITY_PASS_KM = 30;
/** Heading within this many degrees of the region counts as "approaching". */
const APPROACH_CONE_DEG = 60;

/** A region's alert state, weakest to strongest. */
const LEVEL_RANK = { off: 0, yellow: 1, red: 2 };

/**
 * 'off' | 'yellow' | 'red' — what the region is under right now. An entry
 * with no level counts as red (the safe reading) — except while an alert we
 * already know the level of is running: a feed that drops the field for one
 * read has not raised it, and "посилено до червоного" would send people to
 * the shelter on a missing field. `known` is the level we last confirmed.
 */
const regionLevel = (status, known = null) => {
  if (!status.alertActive) return 'off';
  if (status.alertLevelKnown === false && (known === 'yellow' || known === 'red')) return known;
  return status.alertLevel ?? 'red';
};

/**
 * Later stages of the same target are news, earlier ones are not: an
 * area-only warning that gets a position ('area' → 'near'/'in') tells people
 * where it is; the reverse tells them nothing new.
 *   area  the feed names only the oblast
 *   far   on course, further out than the usual lead time ("maximum" mode only)
 *   near  expected within the lead time, or close and heading this way
 *   dest  the feed's point is inside the region, but it is where the target
 *         is *heading* — "курсом на Обухів" is not "над Обухів"
 *   in    reported inside the region
 */
const STAGE_RANK = { area: 1, far: 2, near: 3, dest: 4, in: 5 };
const rankOf = (stage) => STAGE_RANK[stage] ?? 0;
const DRONE_RANK = { near: 1, in: 2 };

/**
 * Which chat modes hear about an event (chatSettings.js): 'calm' events go to
 * everyone, 'standard' to standard and maximum, 'max' to maximum only.
 * Whatever is already in the region, and anything ballistic, is never
 * filtered out by a mode.
 */
const tierOf = (stage, threat) => {
  if (stage === 'far') return 'max';
  if (stage === 'in' || stage === 'dest' || stage === 'area' || isFastMissile(threat)) return 'calm';
  return 'standard';
};

/** True when a nearby target is heading roughly toward the region. */
function isApproaching(threat) {
  if (threat.inRegion) return true;
  // Unknown heading/bearing → assume yes; never suppress a possible threat.
  if (!Number.isFinite(threat.heading) || !Number.isFinite(threat.bearingFromRegion)) return true;
  const towardRegion = (threat.bearingFromRegion + 180) % 360;
  const raw = Math.abs((threat.heading - towardRegion + 360) % 360);
  const angle = Math.min(raw, 360 - raw);
  return angle <= APPROACH_CONE_DEG;
}

const countOf = (threats) => threats.reduce((n, threat) => n + (threat.count ?? 1), 0);

export function createAlertWatcher({
  getSnapshot,
  getGeo,
  notify,
  onLive = null,
  listRegions = subscribedRegions,
  confirmOnMs = DEFAULT_CONFIRM_ON_MS,
  confirmOffMs = DEFAULT_CONFIRM_OFF_MS,
  confirmOffThreatMs = DEFAULT_CONFIRM_OFF_THREAT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  minTickGapMs = DEFAULT_MIN_TICK_GAP_MS,
  initialStates = null,
  lastAliveAt = null,
  onStateChange = null,
  staleStateMs = DEFAULT_STALE_STATE_MS,
  threatForgetMs = DEFAULT_THREAT_FORGET_MS,
  kabOblastQuietMs = DEFAULT_KAB_OBLAST_QUIET_MS,
  liveAlertTypes = DEFAULT_LIVE_ALERT_TYPES,
  liveAlertKm = DEFAULT_LIVE_ALERT_KM,
  ballisticKm = DEFAULT_BALLISTIC_KM,
  ballisticNoCourseKm = DEFAULT_BALLISTIC_NO_COURSE_KM,
  advisoryQuietMs = DEFAULT_ADVISORY_QUIET_MS,
  droneTypes = DEFAULT_DRONE_TYPES,
  droneKm = DEFAULT_DRONE_KM,
  droneQuietMs = DEFAULT_DRONE_QUIET_MS,
  dataLostMs = DEFAULT_DATA_LOST_MS,
  trackLinking = false,
  liveGoneMs = DEFAULT_LIVE_GONE_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof getSnapshot !== 'function') throw new Error('getSnapshot is required');
  if (typeof getGeo !== 'function') throw new Error('getGeo is required');
  if (typeof notify !== 'function') throw new Error('notify is required');

  const prioritySet = new Set(liveAlertTypes.filter((type) => type !== 'ballistic'));
  // Ballistics are still looked for: a chat with one in the air has to hear
  // that the bot has stopped seeing them.
  const watchedSet = new Set([...prioritySet, 'ballistic']);
  // A type the operator made a priority target is announced as one, not twice.
  const droneSet = new Set(droneTypes.filter((type) => !watchedSet.has(type)));
  /**
   * cacheKey → { confirmedLevel, candidateLevel, candidateSince, peak,
   *              threats: Map<id, { stage, lastSeenAt, … }>,
   *              drones: Map<id, { stage, lastSeenAt }>,
   *              advisories: Set<id>, advisoryAt: Map<type, epoch ms> }
   * Levels are 'off' | 'yellow' | 'red'; `peak` is the highest confirmed level
   * of the alert now running (null when none), so its відбій can be routed to
   * the chats that heard about it. A threat's `stage` is the highest stage
   * people were told about (or that was on the board when the region was
   * first seen) — null for a target recorded but never announced. The levels
   * are null until the sirens have been known once. `unheard` holds the
   * endpoints that have not answered since the region was first seen, and
   * `targetAt` when each endpoint last had a target that concerns it.
   */
  const states = new Map();
  let timer = null;
  let ticking = false;   // re-entrancy guard: periodic + wake() must not overlap
  let lastTickAt = 0;
  let wakeTimer = null;
  /**
   * Persisted state describes the moment the bot went down, so it is only
   * meaningful for the first tick that actually reads the feed. A region
   * subscribed hours later must seed silently, not be reconciled against a
   * state from before the restart.
   */
  let bootReconciled = false;
  /**
   * One outage per source, each null while the source answers:
   * { since, missing, hadTarget: Set<cacheKey>, told: Set<cacheKey> | null }.
   */
  const gaps = { targets: null, alerts: null };

  /** How far out a given threat is still worth looking at (see buildRegionStatus). */
  // How far out a fast missile is announced at once. `isApproaching`
  // answers "yes" for an unknown course, which is right next door and wrong
  // 400 km away, so the unknown gets its own, shorter radius.
  const ballisticReachKm = (threat) =>
    (Number.isFinite(threat.heading) ? ballisticKm : Math.min(ballisticKm, ballisticNoCourseKm));

  const reachKm = (threat) => {
    const type = String(threat?.type ?? '').toLowerCase();
    if (!prioritySet.has(type)) return 0;
    if (isFastMissile(threat)) return ballisticKm;
    const lead = (warningSpeedKmh(threat) * etaThresholdMin(type, FAR_FACTOR)) / 60;
    return Math.min(500, Math.max(liveAlertKm * 1.5, lead + 70));
  };

  /**
   * Minutes until a target reaches the region: from its reported position,
   * and from where it probably is by now when the report is not fresh. The
   * sooner of the two wins — an estimate may bring a warning forward, never
   * push it back.
   *
   * `minutes` is the time to the region's edge, at no less than the type's
   * usual speed: it decides when to warn. `say` is what people are told — for
   * a city, the time to the city itself, at the missile's own speed.
   */
  function arrival(threat, region, feature, feedNow, ringKm = null) {
    if (threat.destination || threat.areaOnly || !Number.isFinite(threat.heading)) return null;
    const speed = typicalSpeedKmh(threat);
    const city = region.kind === 'city';
    const ring = ringKm ?? region.radiusKm ?? 60;
    const reachAt = (kmh) => (city ? (p) => etaToCircle(p, region, ring, kmh) : (p) => etaToFeature(p, feature, kmh));
    const reach = reachAt(speed);
    const result = (position, edge, estimated) => {
      // Inside the zone the pass has to be close: a missile crossing its edge
      // is over the region without being minutes from the city.
      const toCity = city ? etaToPoint(position, region, threat.inRegion ? CITY_PASS_KM : ring, speed) : null;
      const say = city
        ? toCity && Number.isFinite(toCity.minutes) ? { etaMin: toCity.minutes, estimated } : {}
        : edge.minutes > 0 ? { etaMin: edge.minutes, etaTo: 'border', estimated } : {};
      return { minutes: Math.min(edge.minutes, soonest()), say };
    };
    const movedAt = (kmh) => {
      const guess = estimatePosition(threat, feedNow, { speedKmh: kmh });
      return guess.estimated ? { lat: guess.lat, lon: guess.lon, heading: threat.heading } : null;
    };
    const soonest = () => {
      const kmh = warningSpeedKmh(threat);
      if (kmh === speed) return Infinity;
      return Math.min(...[threat, movedAt(kmh)].map((p) => (p && reachAt(kmh)(p)?.minutes) ?? Infinity));
    };
    const reported = reach(threat);
    const moved = movedAt(speed);
    const estimated = moved ? reach(moved) : null;
    if (estimated && Number.isFinite(estimated.minutes) && (!reported || estimated.minutes < reported.minutes || threat.inRegion)) {
      return result(moved, estimated, true);
    }
    return reported && Number.isFinite(reported.minutes) ? result(threat, reported, false) : null;
  }

  /** The strongest stage each high-priority target is at for this region. */
  function stageTargets(status, region, feature, feedNow) {
    const byId = new Map();
    const consider = (threat, stage, extra = {}) => {
      // Advisories are handled by trackAdvisories: an approach cone and a
      // distance mean nothing for a warning about a place.
      if (!threat?.id || !watchedSet.has(threat.type) || threat.nature === 'advisory') return;
      const prev = byId.get(threat.id);
      if (!prev || STAGE_RANK[stage] > STAGE_RANK[prev.stage]) byId.set(threat.id, { threat, stage, ...extra });
    };
    for (const threat of status.threatsIn) {
      const eta = threat.stale ? null : arrival(threat, region, feature, feedNow);
      consider(threat, threat.destination ? 'dest' : 'in', eta?.say);
    }
    for (const threat of [...status.threatsNear, ...(status.threatsFar ?? [])]) {
      if (!threat?.id || !watchedSet.has(threat.type) || threat.nature === 'advisory') continue;
      // Aimed at a place outside the region: its point is where it is going,
      // not where it is, so no distance to it means it is coming here.
      if (threat.destination) continue;
      const approaching = isApproaching(threat);
      const eta = threat.stale ? null : arrival(threat, region, feature, feedNow);
      const extra = eta?.say ?? {};
      const lead = etaThresholdMin(threat.type);
      if (threat.distanceKm <= liveAlertKm && approaching) consider(threat, 'near', extra);
      else if (eta && eta.minutes <= lead) consider(threat, 'near', extra);
      else if (isFastMissile(threat) && threat.distanceKm <= ballisticReachKm(threat) && approaching) consider(threat, 'near', extra);
      else if ((eta && eta.minutes <= lead * FAR_FACTOR) || (threat.distanceKm <= liveAlertKm * 1.5 && approaching)) {
        consider(threat, 'far', extra);
      }
    }
    for (const threat of status.threatsArea ?? []) consider(threat, 'area');
    return byId;
  }

  /**
   * Reconciles the tracked high-priority threats for a region against the
   * current status, returning the events to announce. What `isSeed` picks out
   * is recorded silently (first tick / restart, or an endpoint's first answer)
   * so nothing already in the sky is re-announced.
   *
   * @returns {Array<{ stage: string, threat: object, tier: string, etaMin?: number, etaTo?: 'border', estimated?: boolean }>}
   */
  function trackThreats(tracked, byId, { isSeed, missing, t, feedIds }) {
    if (trackLinking) {
      // A track re-issued under a new id carries on as the old one, so it is
      // not "a new missile" (see trackLinking.js for how strict the match is).
      const appeared = [...byId.values()].filter(({ threat }) => !tracked.has(threat.id) && !isSeed(threat)).map(({ threat }) => threat);
      // A track of a missing endpoint has not vanished: nobody is looking.
      const vanished = [...tracked]
        .filter(([id, entry]) => !feedIds.has(id) && !missing.includes(entry.endpoint))
        .map(([id, entry]) => ({ id, ...entry }));
      if (appeared.length && vanished.length) {
        for (const [newId, oldId] of linkTracks({ vanished, appeared, now: t })) {
          tracked.set(newId, tracked.get(oldId));
          tracked.delete(oldId);
        }
      }
    }

    const events = [];
    for (const [id, { threat, stage, ...eta }] of byId) {
      let entry = tracked.get(id);
      if (!entry) {
        entry = { stage: null, announcedAt: null };
        tracked.set(id, entry);
      }
      Object.assign(entry, {
        lastSeenAt: t, current: stage, type: threat.type, title: threat.title,
        lat: threat.lat, lon: threat.lon, heading: threat.heading, endpoint: threat.endpoint,
      });
      const rises = STAGE_RANK[stage] > rankOf(entry.stage);
      if (isSeed(threat)) {
        // Record silently the first time we see it.
        if (rises) entry.stage = stage;
        continue;
      }
      // A track no source has updated for a while is old news: it may already
      // be down. It is not announced — and not marked as announced either, so
      // if a source picks it up again it is still news then.
      if (threat.stale) continue;
      // The stage only ever rises: a target is news when it appears and when
      // it gets closer, never again for flickering back to a stage it already
      // reached (gone from one read, a heading that swung out of the cone).
      if (!rises) continue;
      entry.stage = stage;
      entry.announcedAt ??= t;
      events.push({ stage, threat, tier: tierOf(stage, threat), ...eta });
    }
    forgetGone(tracked, byId, missing, t);
    return events;
  }

  /**
   * A track gone long enough has passed or been shot down; only then is its
   * id forgotten (see DEFAULT_THREAT_FORGET_MS). While its endpoint is missing
   * it is not gone at all, and the wait starts again when the endpoint is back.
   */
  function forgetGone(tracked, byId, missing, t) {
    for (const [id, entry] of [...tracked]) {
      if (missing.includes(entry.endpoint)) entry.heldAt = t;
      else if (!byId.has(id) && t - Math.max(entry.lastSeenAt, entry.heldAt ?? 0) > threatForgetMs) tracked.delete(id);
    }
  }

  /**
   * Drones close to the region, for chats that asked to hear about them.
   * Deliberately narrow — a drone within droneKm of a city or inside an
   * oblast, or minutes away on a known course — because during a mass raid
   * there are dozens in the air and almost none of them is yours.
   */
  function trackDrones(state, status, region, feature, { isSeed, missing, t, feedNow }) {
    if (!droneSet.size) return [];
    const byId = new Map();
    const consider = (threat, stage, extra = {}) => {
      const prev = byId.get(threat.id);
      if (!prev || DRONE_RANK[stage] > DRONE_RANK[prev.stage]) byId.set(threat.id, { threat, stage, ...extra });
    };
    const isDrone = (threat) => threat?.id && droneSet.has(threat.type) && threat.nature !== 'advisory' && !threat.destination;
    const city = region.kind === 'city';
    for (const threat of status.threatsIn) {
      if (!isDrone(threat)) continue;
      if (!city || threat.distanceKm <= droneKm) consider(threat, 'in');
    }
    for (const threat of city ? [...status.threatsIn, ...status.threatsNear] : status.threatsNear) {
      if (!isDrone(threat) || byId.has(threat.id)) continue;
      const eta = threat.stale ? null : arrival(threat, region, feature, feedNow, city ? droneKm : null);
      if (eta && eta.minutes <= etaThresholdMin(threat.type)) consider(threat, 'near', eta.say);
      else if (!city && threat.distanceKm <= droneKm && isApproaching(threat)) consider(threat, 'near');
    }

    const fresh = [];
    for (const [id, { threat, stage, ...eta }] of byId) {
      let entry = state.drones.get(id);
      if (!entry) {
        entry = { stage: null };
        state.drones.set(id, entry);
      }
      entry.lastSeenAt = t;
      entry.endpoint = threat.endpoint;
      const rises = DRONE_RANK[stage] > (DRONE_RANK[entry.stage] ?? 0);
      if (isSeed(threat)) {
        if (rises) entry.stage = stage;
        continue;
      }
      if (threat.stale || !rises) continue;
      entry.stage = stage;
      fresh.push({ stage, threat, tier: 'standard', ...eta });
    }
    forgetGone(state.drones, byId, missing, t);

    // One message per quiet window. What arrives inside the window is held and
    // sent when it ends — by the clock, not by the next drone — and a held
    // drone that has left the data by then is not news any more. One whose
    // endpoint is missing has not left it: it waits, unsaid, for the answer.
    state.droneHeld ??= new Map();
    for (const event of fresh) state.droneHeld.set(event.threat.id, event);
    for (const [id, event] of [...state.droneHeld]) {
      const cur = byId.get(id);
      if (cur) state.droneHeld.set(id, { ...event, threat: cur.threat });
      else if (!missing.includes(event.threat.endpoint)) state.droneHeld.delete(id);
    }
    const events = [...state.droneHeld].filter(([id]) => byId.has(id)).map(([, event]) => event);
    if (!events.length) return [];
    if (state.droneAt != null && droneQuietMs > 0 && t - state.droneAt < droneQuietMs) return [];
    state.droneAt = t;
    for (const event of events) state.droneHeld.delete(event.threat.id);
    return events;
  }

  /**
   * Advisories that apply to the region: a warning positioned inside it (an
   * oblast-wide risk is placed at the oblast; a city one at the city), or
   * just outside it — «загроза балістики» for the neighbouring oblast is
   * offered too, marked as nearby, further out only to chats in "maximum"
   * mode. Announced once per type per quiet window, regardless of how many
   * track ids the feed issues for it; the id set is still recorded so the
   * same track is never considered twice.
   *
   * @returns {Array<{ threat: object, tier: string, nearby?: boolean }>}
   */
  function trackAdvisories(state, status, region, { isSeed, t }) {
    const events = [];
    const seen = new Set();
    const isAdvisory = (threat) => threat?.id && threat.nature === 'advisory' && prioritySet.has(threat.type);
    const offer = (threat, key, tier, blockedBy, extra = {}) => {
      seen.add(threat.id);
      const known = state.advisories.has(threat.id);
      state.advisories.add(threat.id);
      // Whatever is on the board when the region is first seen was announced
      // before (or is history): its ids are recorded, and nothing else. The
      // quiet window is not started — nothing shows a message went out, and a
      // window started on a guess silenced the next real warning for half an
      // hour after every restart.
      if (known || isSeed(threat)) return;
      // "Never announced" must not read as "announced at epoch 0": with a
      // small clock that would look like inside the quiet window.
      if (blockedBy.some((k) => state.advisoryAt.has(k) && t - state.advisoryAt.get(k) < advisoryQuietMs)) return;
      state.advisoryAt.set(key, t);
      events.push({ threat, tier, ...extra });
    };
    for (const threat of status.threatsIn) {
      if (isAdvisory(threat)) offer(threat, threat.type, 'calm', [threat.type]);
    }
    for (const threat of status.threatsNear) {
      if (!isAdvisory(threat)) continue;
      const gapKm = region.kind === 'city' ? threat.distanceKm - (region.radiusKm ?? 60) : threat.distanceKm;
      if (gapKm > ADVISORY_FAR_KM) continue;
      const tier = gapKm <= ADVISORY_NEAR_KM ? 'standard' : 'max';
      // Silent after the same warning for the region itself, or for the same band.
      offer(threat, `${threat.type}:${tier}`, tier, [threat.type, `${threat.type}:${tier}`, `${threat.type}:standard`], { nearby: true });
    }
    for (const id of [...state.advisories]) if (!seen.has(id)) state.advisories.delete(id);
    return events;
  }

  /** Live, tracked objects still in or closing on the region — for the all-clear. */
  function targetsAround(status) {
    // A target's destination is not its position: inside the region it is
    // coming here but not there yet, outside it is not coming here.
    const real = (threat) => !threat.stale && threat.nature !== 'advisory';
    const inside = status.threatsIn.filter(real);
    return {
      inRegion: countOf(inside.filter((threat) => !threat.destination)),
      aimed: countOf(inside.filter((threat) => threat.destination)),
      near: countOf(status.threatsNear.filter((threat) =>
        real(threat) && !threat.destination && threat.distanceKm <= liveAlertKm && isApproaching(threat))),
    };
  }

  /**
   * What became of the targets people were told about, for a message kept up
   * to date (liveMessages.js): still coming, passed, or gone from the data.
   * "Gone" is exactly that — the feed stopped listing it — never "shot down".
   */
  function reportLive(state, byId, status, region, chatIds, { missing, t, feedIds }) {
    if (typeof onLive !== 'function') return;
    const listed = new Map();
    for (const threat of [...status.threatsIn, ...status.threatsNear, ...(status.threatsFar ?? []), ...(status.threatsArea ?? [])]) {
      if (threat?.id) listed.set(threat.id, threat);
    }
    const targets = [];
    for (const [id, entry] of state.threats) {
      if (entry.announcedAt == null) continue;
      const cur = byId.get(id);
      const threat = cur?.threat ?? listed.get(id) ?? null;
      const unseen = !threat && missing.includes(entry.endpoint);
      if (threat) Object.assign(entry, { name: threat.name, emoji: threat.emoji, count: threat.count, listedAt: t });
      else if (feedIds.has(id) || unseen) entry.listedAt = t;
      const lastListed = Math.max(entry.listedAt ?? 0, entry.lastSeenAt ?? 0);
      let condition = 'active';
      if (!cur && feedIds.has(id)) {
        // Still in the feed, no longer inbound: outside the region and either
        // out of range or on a known course that points away.
        const inside = threat && (threat.inRegion || threat.areaOnly);
        const elsewhere = !inside && (threat?.destination || (Number.isFinite(threat?.heading) && !isApproaching(threat)));
        if (!threat || elsewhere) condition = 'passed';
      } else if (!cur && t - lastListed > liveGoneMs) {
        condition = 'gone';
      }
      targets.push({
        id,
        type: entry.type,
        name: entry.name ?? threat?.name ?? '',
        emoji: entry.emoji ?? threat?.emoji ?? '',
        count: entry.count ?? 1,
        stage: cur?.stage ?? entry.stage,
        state: condition,
        unseen,
        ...(cur && Number.isFinite(cur.etaMin) ? { etaMin: cur.etaMin, etaTo: cur.etaTo ?? null, estimated: cur.estimated === true } : {}),
        distanceKm: threat && !threat.inRegion ? threat.distanceKm : null,
        direction: threat?.direction ?? '',
        locality: threat?.locality ?? '',
        destination: threat?.destination === true,
        ...(threat && courseUnknown(threat) ? { courseUnknown: true } : {}),
      });
    }
    if (!targets.length && !state.liveOpen) return;
    state.liveOpen = targets.length > 0;
    try {
      // The siren goes along: a message edited later must not keep the old one.
      onLive({ region, chatIds, targets, at: t, siren: sirenLine({ statuses: [status] }) });
    } catch (err) {
      console.error(`[alert-watcher] onLive failed for ${region.name}:`, err?.message ?? err);
    }
  }

  async function deliver(announced) {
    for (const event of announced) {
      try {
        await notify(event);
      } catch (err) {
        const where = event.region?.name ?? event.kind;
        console.error(`[alert-watcher] notify failed for ${where}:`, err?.message ?? err);
      }
    }
  }

  const alertRunning = (state) => state.confirmedLevel !== null && state.confirmedLevel !== 'off';

  /** A running hold counts known reads only, so it starts over after a blind spell. */
  function restartHold(state) {
    state.candidateLevel = state.confirmedLevel;
  }

  /**
   * A source that cannot be read says nothing about what it covers. If that
   * lasts, the people who are in the middle of something (an alert running, a
   * target that was on its way) must not take the silence for calm.
   *
   * @param {'targets'|'alerts'} source
   * @param {boolean} down  whether the source is an outage now
   * @param {string[]} missing  the missing target endpoints; [] for the sirens
   * @returns {object|null} the `data` event this tick calls for
   */
  function judgeGap(source, down, missing, regions, t) {
    const gap = gaps[source];
    if (!down) {
      gaps[source] = null;
      const back = regions.filter(({ region }) => gap?.told?.has(region.cacheKey));
      return back.length ? { kind: 'data', source, missing: [], state: 'restored', regions: back, since: gap.since } : null;
    }
    const current = gap ?? (gaps[source] = { since: t, missing: [], hadTarget: new Set(), told: null });
    // Who had a target in the data right up to when it went: noted as each
    // kind goes, so that one turning up later in a blind spell does not count.
    const newKinds = missing.filter((endpoint) => !current.missing.includes(endpoint));
    if (!gap || newKinds.length) {
      for (const { region } of regions) {
        const had = [...(states.get(region.cacheKey)?.targetAt ?? [])].some(([endpoint, at]) =>
          (source === 'alerts' || !endpoint || newKinds.includes(endpoint)) && t - at <= 60_000);
        if (had) current.hadTarget.add(region.cacheKey);
      }
    }
    current.missing = missing;
    if (current.told || !(dataLostMs > 0) || t - current.since < dataLostMs) return null;
    const affected = regions.filter(({ region }) => {
      const state = states.get(region.cacheKey);
      return Boolean(state) && (alertRunning(state) || current.hadTarget.has(region.cacheKey));
    });
    if (!affected.length) return null;
    current.told = new Set(affected.map(({ region }) => region.cacheKey));
    return { kind: 'data', source, missing, state: 'lost', regions: affected, since: current.since };
  }

  /** Neither source can be read: nothing is announced from that but the outages. */
  async function blindTick(regions, t) {
    for (const state of states.values()) restartHold(state);
    const announced = [
      judgeGap('targets', true, KONTUR_ENDPOINTS, regions, t),
      judgeGap('alerts', true, [], regions, t),
    ].filter(Boolean);
    await deliver(announced);
    return { skipped: 'stale', announced };
  }

  /**
   * The first known siren state of a region. It is compared with what was last
   * told before a restart, when the region was there at the restart.
   */
  function seedSirens(state, status, t, { record, announce }) {
    const { remembered } = state;
    // How long we were down decides; the state's own `at` only stands in
    // when there is no heartbeat to tell.
    const downSince = Number.isFinite(lastAliveAt) ? lastAliveAt : remembered?.at ?? 0;
    const usable =
      remembered &&
      typeof remembered.confirmed === 'boolean' &&
      t - downSince <= staleStateMs;
    // null: an alert was on but its level wasn't recorded (state written
    // before levels existed) — the one thing we can't compare against.
    const rememberedLevel = !usable
      ? undefined
      : !remembered.confirmed
        ? 'off'
        : remembered.level === 'yellow' || remembered.level === 'red' ? remembered.level : null;

    // A level the feed didn't state is not a rise over the one we knew.
    const seeded =
      status.alertActive && status.alertLevelKnown === false && (rememberedLevel === 'yellow' || rememberedLevel === 'red')
        ? rememberedLevel
        : regionLevel(status);
    state.confirmedLevel = seeded;
    state.candidateLevel = seeded;
    state.candidateSince = t;
    state.peak = seeded === 'off' ? null : seeded;

    if (rememberedLevel === undefined) {
      record(seeded);
    } else if (rememberedLevel === null) {
      if (seeded === 'off') {
        // Held like any відбій below; unknown level counts as a full alert.
        state.confirmedLevel = 'red';
        state.peak = 'red';
      } else {
        record(seeded);
      }
    } else if (LEVEL_RANK[seeded] > LEVEL_RANK[rememberedLevel]) {
      // Тривога began, or went red, while we were down — a deploy during a
      // raid. The one case where the first tick must speak, and at once.
      record(seeded);
      announce(rememberedLevel, seeded, { missedWhileDown: true });
    } else if (LEVEL_RANK[seeded] < LEVEL_RANK[rememberedLevel]) {
      // Відбій (or red → yellow) while we were down. Even here it must
      // survive the confirmOffMs hold: the first read after boot is exactly
      // when a flapping feed or a half-warm stream is most likely, and a
      // premature all-clear is the costly mistake. Seed the old confirmed
      // state and let the normal hold logic announce it.
      state.confirmedLevel = rememberedLevel;
      state.peak = maxAlertLevel(rememberedLevel, seeded === 'off' ? null : seeded);
    }
  }

  async function runTick() {
    const regions = listRegions();
    if (!regions.length) {
      // Nobody is listening, so nothing we remember can be relied on later:
      // a region re-subscribed after an alert ended must seed, not announce
      // a відбій for an alert it left hours ago.
      states.clear();
      bootReconciled = true;
      gaps.targets = null;
      gaps.alerts = null;
      return { skipped: 'no-subscribers', announced: [] };
    }

    const snapshot = await getSnapshot();
    if (!snapshot) return blindTick(regions, now());

    const geo = await getGeo();
    const t = now();
    // The feed's own clock, for judging how old a report is (sources/liveSnapshot.js
    // measures the difference; 0 when it couldn't).
    const feedNow = t - (Number.isFinite(snapshot.skewMs) ? snapshot.skewMs : 0);
    const feedIds = new Set((snapshot.threats ?? []).map((threat) => threat?.id).filter((id) => id != null));
    const missing = snapshot.missing ?? [];
    const announced = [];
    const useInitial = !bootReconciled;
    bootReconciled = true;

    // Same reasoning per region: an unsubscribed region's state is dropped,
    // so its next subscriber starts from what is true then.
    const listed = new Set(regions.map(({ region }) => region.cacheKey));
    for (const key of [...states.keys()]) if (!listed.has(key)) states.delete(key);

    for (const { region, chatIds } of regions) {
      const status = buildRegionStatus({
        region,
        threats: snapshot.threats ?? [],
        alerts: snapshot.alerts ?? {},
        geo,
        reachKm,
      });
      const feature = region.kind === 'oblast' ? findOblastFeature(geo, region.geoKey) : null;
      let state = states.get(region.cacheKey);
      const seeding = !state;
      if (seeding) {
        state = {
          confirmedLevel: null,
          candidateLevel: null,
          candidateSince: t,
          peak: null,
          remembered: useInitial && initialStates ? initialStates[region.cacheKey] ?? null : null,
          unheard: new Set(missing),
          targetAt: new Map(),
          threats: new Map(),
          drones: new Map(),
          advisories: new Set(),
          advisoryAt: new Map(),
        };
        states.set(region.cacheKey, state);
      }
      // An endpoint answering for the first time: what it carries is as much
      // history as what was up when the region was first seen.
      const late = new Set([...state.unheard].filter((endpoint) => !missing.includes(endpoint)));
      for (const endpoint of late) state.unheard.delete(endpoint);
      const isSeed = (threat) => seeding || late.has(threat.endpoint);

      const record = (level) => onStateChange?.(region.cacheKey, level !== 'off', t, level === 'off' ? null : level);
      const announce = (from, to, extra = {}) => {
        announced.push({
          kind: 'alert', region, chatIds, status,
          active: to !== 'off',
          level: to === 'off' ? null : to,
          previousLevel: from === 'off' ? null : from,
          // The alert's highest level, so a відбій reaches whoever heard the alert.
          peakLevel: to === 'off' ? state.peak ?? from : state.peak,
          ...extra,
        });
      };

      // ── Alert transition (тривога / level change / відбій) ──
      if (status.alertUnknown) {
        restartHold(state);
      } else if (state.confirmedLevel === null) {
        seedSirens(state, status, t, { record, announce });
      } else {
        const current = regionLevel(status, state.confirmedLevel !== 'off' ? state.confirmedLevel : null);
        if (current !== state.candidateLevel) {
          state.candidateLevel = current;
          state.candidateSince = t;
        }
        const rising = LEVEL_RANK[state.candidateLevel] > LEVEL_RANK[state.confirmedLevel];
        // A відбій (or red → yellow) with a target still in or closing on the
        // region holds longer: that is when a flapping feed costs the most.
        const around = rising ? null : targetsAround(status);
        const busy = around && around.inRegion + around.aimed + around.near > 0;
        const requiredHoldMs = rising ? confirmOnMs : busy ? Math.max(confirmOffMs, confirmOffThreatMs) : confirmOffMs;
        if (state.candidateLevel !== state.confirmedLevel && t - state.candidateSince >= requiredHoldMs) {
          const previous = state.confirmedLevel;
          const next = state.candidateLevel;
          state.confirmedLevel = next;
          if (next !== 'off') state.peak = maxAlertLevel(previous === 'off' ? null : state.peak, next);
          record(next);
          // What is still in the air goes into the відбій itself.
          announce(previous, next, next === 'off' && busy ? { remaining: around } : {});
          if (next === 'off') state.peak = null;
        }
      }

      // ── Live threat events (missiles / KABs) ──
      const staged = stageTargets(status, region, feature, feedNow);
      for (const { threat } of staged.values()) state.targetAt.set(threat.endpoint, t);
      const byId = new Map([...staged].filter(([, entry]) => entry.threat.type !== 'ballistic'));
      let events = trackThreats(state.threats, byId, { isSeed, missing, t, feedIds });
      let heldKab = 0;
      if (region.kind === 'oblast' && kabOblastQuietMs > 0) {
        // Counted by target, not by event: a KAB already announced that only
        // gets located more precisely is not another bomb.
        const kabs = events.filter((e) => e.threat.type === 'kab');
        state.kabAnnounced ??= new Set();
        state.kabHeld ??= new Map();
        if (state.kabAt != null && t - state.kabAt < kabOblastQuietMs) {
          const pass = new Set();
          for (const e of kabs) {
            if (state.kabAnnounced.has(e.threat.id)) continue;
            if (e.stage === 'in' || e.stage === 'dest') {
              // A new bomb already located over the oblast is not held back:
              // that one is somebody's, and ten minutes is its whole flight.
              pass.add(e.threat.id);
              state.kabAnnounced.add(e.threat.id);
              state.kabHeld.delete(e.threat.id);
            } else {
              state.kabHeld.set(e.threat.id, e.threat.count ?? 1);
            }
          }
          events = events.filter((e) => e.threat.type !== 'kab' || pass.has(e.threat.id));
        } else if (kabs.length || state.kabHeld.size) {
          // The window is over. What was held is told now, by the clock —
          // waiting for the next bomb meant the last ones of a series were
          // never mentioned at all.
          state.kabAt = t;
          const told = new Set(kabs.map((e) => e.threat.id));
          for (const [id, count] of state.kabHeld) if (!told.has(id)) heldKab += count;
          state.kabHeld = new Map();
          state.kabAnnounced = told;
        }
      }
      if (events.length || heldKab) {
        // One message per region per tick, even for several targets at once.
        announced.push({ kind: 'threat', region, chatIds, events, status, ...(heldKab ? { heldKab } : {}) });
      }

      // ── Drones close by (opt-in per chat) ──
      const drones = trackDrones(state, status, region, feature, { isSeed, missing, t, feedNow });
      if (drones.length) announced.push({ kind: 'drones', region, chatIds, events: drones, status });

      // ── Advisories (a risk announced for the region, not an object) ──
      const advisories = trackAdvisories(state, status, region, { isSeed, t });
      if (advisories.length) {
        announced.push({ kind: 'advisory', region, chatIds, events: advisories, status });
      }

      reportLive(state, byId, status, region, chatIds, { missing, t, feedIds });
    }

    // Judged last, when every region's state knows what it had. Said first:
    // «дані відновились» belongs ahead of what the data then brings.
    announced.unshift(...[
      judgeGap('targets', missingNote(missing) !== '', missing, regions, t),
      judgeGap('alerts', snapshot.alerts?.unknown === true, [], regions, t),
    ].filter(Boolean));

    await deliver(announced);

    return { skipped: null, announced };
  }

  /**
   * Runs one tick, but never overlapping another. The periodic timer and wake()
   * both call this; a tick that arrives while one is in flight is dropped (the
   * running one already reflects the latest state by the time it reads it).
   */
  async function tick() {
    if (ticking) return { skipped: 'busy', announced: [] };
    ticking = true;
    lastTickAt = now();
    try {
      return await runTick();
    } finally {
      ticking = false;
    }
  }

  /**
   * Nudge the watcher to check soon — called when the stream reports changed
   * state. Coalesced to at most one triggered tick per minTickGapMs so a burst
   * of upserts during a raid doesn't become a burst of REST fetches.
   */
  function wake() {
    if (wakeTimer) return; // one already scheduled — it'll pick up the latest
    const delay = Math.max(0, minTickGapMs - (now() - lastTickAt));
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      tick().catch((err) => console.error('[alert-watcher] wake tick failed:', err?.message ?? err));
    }, delay);
    wakeTimer.unref?.();
  }

  return {
    tick,
    wake,
    snapshotStates: () => new Map([...states].map(([k, v]) => [k, {
      ...v,
      confirmed: alertRunning(v),
      threats: new Map(v.threats),
      drones: new Map(v.drones),
      advisories: new Set(v.advisories),
      advisoryAt: new Map(v.advisoryAt),
    }])),
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((err) => console.error('[alert-watcher] tick failed:', err?.message ?? err));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
    },
  };
}

// ── Notification text ─────────────────────────────────────────────────────────

// Every notification ends the same way, so the eye lands on the map hint
// without reading. Two-space indented bullets under a title read as a list
// on a phone without the bullets colliding with the bold line above.
const mapHint = (region) => `🗺 Мапа: /map ${esc(region.name)}`;

// The feed's reason for the alert ("Ракетна загроза (червоний рівень)"), or the
// bare level when it named one without a reason; never a level it didn't state.
const alertReasonText = (status) => {
  const reasons = status?.alertReasons ?? [];
  if (reasons.length) return reasons.join(' · ');
  const words = status?.alertLevelKnown ? ALERT_LEVEL_WORDS[status.alertLevel] : '';
  return words ? words[0].toUpperCase() + words.slice(1) : '';
};

const LEVEL_UP = { yellow: 1, red: 2 };

/** Raions named before "та ще N": enough to find yours, short enough for a phone. */
const MAX_RAIONS_NAMED = 5;

/**
 * For an oblast subscription whose alert covers only some districts, which
 * ones. "Тривога — Київщина" read as the whole oblast, so people in the
 * districts that were quiet went to the shelter and the ones under the alert
 * couldn't tell it was theirs.
 */
function alertedRaionsLine(status) {
  if (status?.alertScope !== 'raions') return '';
  const names = [...new Set((status.alertedRaions ?? []).map((r) => String(r?.name ?? r?.key ?? '').trim()).filter(Boolean))];
  if (!names.length) return '';
  const shown = names.slice(0, MAX_RAIONS_NAMED).map(esc).join(', ');
  const more = names.length > MAX_RAIONS_NAMED ? ` ${i(`та ще ${names.length - MAX_RAIONS_NAMED}`)}` : '';
  return `📍 Лише ${names.length === 1 ? 'район' : 'райони'}: ${shown}${more}`;
}

/**
 * Telegram-HTML text for an alert transition: тривога starting, a running
 * alert changing level, відбій. A level change is its own message because it
 * is its own instruction — red means everyone to the shelter, yellow means the
 * alert goes on without that.
 */
export function formatAlertNotification({ region, active, level, previousLevel, status, remaining = null }) {
  if (!active) {
    const head = `🟢 ${b('Відбій тривоги')} — ${b(region.name)}`;
    // The alert is lifted; what the data still shows nearby is said with it,
    // so "відбій" is not read as "the sky is empty".
    const parts = [
      remaining?.inRegion > 0 ? `у регіоні ще ${remaining.inRegion} ${pluralTargets(remaining.inRegion)}` : '',
      remaining?.aimed > 0 ? `курсом на регіон ще ${remaining.aimed} ${pluralTargets(remaining.aimed)}` : '',
      remaining?.near > 0 ? `поблизу ще ${remaining.near} ${pluralTargets(remaining.near)}` : '',
    ].filter(Boolean);
    if (!parts.length) return head;
    const line = parts.join(', ');
    return [head, `⚠️ За даними моніторингу ${line}.`, '', mapHint(region)].join('\n');
  }

  const current = level ?? status?.alertLevel ?? 'red';
  const emoji = ALERT_LEVEL_EMOJI[current] ?? ALERT_LEVEL_EMOJI.red;
  // "Червоний рівень" only when the feed said so (see CLAUDE.md, alert levels).
  const levelStated = status?.alertLevelKnown !== false;
  const lines = [];
  if (levelStated && previousLevel && LEVEL_UP[current] > LEVEL_UP[previousLevel]) {
    lines.push(`${emoji} ${b('Червоний рівень')} — ${b(region.name)}`);
    lines.push('Тривогу посилено до червоного рівня.');
  } else if (levelStated && previousLevel && LEVEL_UP[current] < LEVEL_UP[previousLevel]) {
    lines.push(`${emoji} ${b('Жовтий рівень')} — ${b(region.name)}`);
    lines.push('Тривогу знижено до жовтого рівня — вона триває.');
  } else {
    const since = fmtKyivTime(status?.alertSince);
    lines.push(`${emoji} ${b('Повітряна тривога')} — ${b(region.name)}${since ? ` ${i(`з ${since}`)}` : ''}`);
  }
  const raionLine = alertedRaionsLine(status);
  if (raionLine) lines.push(raionLine);
  const reason = alertReasonText(status);
  if (reason) lines.push(i(reason));

  // A missile on its way to a place here is not yet here, and is not said to
  // be. A warning is not on its way anywhere.
  const threats = status?.threatsIn ?? [];
  const aimed = (threat) => threat.destination === true && threat.nature !== 'advisory';
  const groups = [
    ['⚠️ У регіоні:', threats.filter((threat) => !aimed(threat))],
    ['⚠️ Курсом на регіон:', threats.filter(aimed)],
  ].filter(([, group]) => group.length);
  if (groups.length) lines.push('');
  for (const [heading, group] of groups) lines.push(heading, ...countedByName(group));

  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

// Group sizes, not markers: «Група БпЛА (5+)» is five drones on one track.
function countedByName(threats) {
  const summary = new Map();
  for (const threat of threats) summary.set(threat.name, (summary.get(threat.name) ?? 0) + (threat.count ?? 1));
  return [...summary].map(([name, count]) => `  • ${esc(name)} ×${count}`);
}

const etaNote = (event) => {
  const eta = formatEtaTo(event);
  return eta ? ` · ${eta}` : '';
};

const threatWhere = (event) => {
  const { stage, threat } = event;
  // An area-only target has an oblast and nothing else — no "над", no "~N км".
  // The oblast name is nominative, so it can't follow "на"; it stands alone.
  if (stage === 'area') return `${threat.sourceRegion || threat.locality || 'область'} · точне місце невідоме`;
  // `destination` means the feed's point is where the target is heading, so
  // "над Обухів" would put it overhead a town it hasn't reached yet.
  const heading = threat.destination && threat.locality ? `курсом на ${threat.locality}` : '';
  // The next place a moving target is aimed at; the feed names no town it is
  // over, and a target already at the place has no `courseTo`.
  const towards = !heading && threat.courseTo ? `курсом на ${threat.courseTo}` : '';
  if (stage === 'dest') return heading || 'курсом на регіон';
  if (stage === 'in') {
    if (heading) return heading;
    if (towards) return `у регіоні, ${towards}${etaNote(event)}`;
    const place = !threat.locality ? 'у регіоні' : threat.approx ? `у районі ${threat.locality}` : `над ${threat.locality}`;
    return `${place}${etaNote(event)}`;
  }
  const dir = threat.direction ? ` на ${threat.direction}` : '';
  const compass = !heading && threat.headingWord ? `, курс ${threat.headingWord}` : '';
  const course = towards ? `, ${towards}` : compass;
  const place = heading ? ` · ${heading}` : threat.locality ? ` · ${threat.locality}` : '';
  return `${formatDistance(threat.distanceKm, threat.uncertaintyKm)}${dir}${course}${place}${etaNote(event)}`;
};
// threatWhere builds from feed strings (locality); escaped at the one place it is used.

// KABs held back by the oblast throttle since the last message, so the count
// isn't lost — just not said one by one.
const heldKabLine = (n) => (n > 0 ? [i(`Також ${n} КАБ по області з попереднього повідомлення.`)] : []);

// The official siren next to any word about a target: the targets come from a
// source that is not official. Without a status there is nothing to say.
const sirenOf = (status) => sirenLine({ statuses: status ? [status] : [] });
const sirenLines = (status) => [sirenOf(status)].filter(Boolean);

// What each stage is called when one target is the whole message. 'in' and
// 'dest' already read as a place ("над …", "курсом на …") and take no lead.
const STAGE_LEAD = { far: 'на курсі, ще далеко:', near: 'наближається:', area: 'по області:' };

// «наближається» and «на курсі» are claims about a course. A ballistic marker
// outside the region with no course in the feed has not made them, and the
// message must not make them for it. Only ballistics: it is the one type
// announced from far enough for the claim to matter, and the wording of the
// others stays as subscribers know it.
const courseUnknown = (threat) =>
  isFastMissile(threat) &&
  !threat.destination && !threat.inRegion && !threat.headingWord && !Number.isFinite(threat.heading);
const stageLead = ({ stage, threat }) =>
  ((stage === 'near' || stage === 'far') && courseUnknown(threat) ? 'курс невідомий:' : STAGE_LEAD[stage]);

// "Ракета ×3" when one track is a salvo.
const targetName = (threat) => (threat.count > 1 ? `${threat.name} ×${threat.count}` : threat.name);

/**
 * Ukrainian text for one or more live threat events in a region. A single
 * missile is one urgent line; several at once are summarised so a raid is one
 * message per region per tick, not a burst.
 */
export function formatThreatNotification({ region, events, heldKab = 0, status = null }) {
  // Urgency marker, distinct from the threat's own type emoji (so a missile
  // isn't "🚀 🚀"): 🚨 once something is overhead, ⚠️ while it's inbound.
  const anyIn = events.some((e) => e.stage === 'in');
  const head = anyIn ? '🚨' : '⚠️';

  if (!events.length) {
    // Nothing new — only the bombs held back during the quiet window, told
    // when it ended.
    return [
      `⚠️ ${THREAT_EMOJI.kab} ${b(`КАБ — ${region.name}`)}`,
      `З попереднього повідомлення: ще ${heldKab} КАБ по області.`,
      ...sirenLines(status),
      '',
      mapHint(region),
    ].join('\n');
  }

  if (events.length === 1) {
    const e = events[0];
    const lead = stageLead(e);
    const detail = lead ? `${i(lead)} ${esc(threatWhere(e))}` : esc(threatWhere(e));
    return [
      `${head} ${e.threat.emoji} ${b(`${targetName(e.threat)} — ${region.name}`)}`,
      detail,
      ...heldKabLine(heldKab),
      ...sirenLines(status),
      '',
      mapHint(region),
    ].join('\n');
  }

  const lines = [`${head} ${b(region.name)}: ${events.length} ${pluralTargets(events.length)}`];
  for (const e of events.slice(0, 6)) {
    // In a list the stage has to be said per line: «ще далеко» and
    // «наближається» side by side are different instructions.
    const lead = e.stage === 'far' || e.stage === 'near' ? `${i(stageLead(e))} ` : '';
    lines.push(`  • ${e.threat.emoji} ${b(targetName(e.threat))} — ${lead}${esc(threatWhere(e))}`);
  }
  if (events.length > 6) lines.push(`  ${i(`…та ще ${events.length - 6}`)}`);
  lines.push(...heldKabLine(heldKab), ...sirenLines(status));
  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

/**
 * Ukrainian text for advisories in a region. Deliberately not urgent-sounding:
 * it says a risk was announced, quotes NEPTUN's own explanation when there is
 * one, and states plainly that nothing has been launched — the sentence that
 * was missing when "Балістика — Київ, наближається" went out for a warning.
 */
export function formatAdvisoryNotification({ region, events }) {
  const lines = [];
  for (const { threat, nearby } of events.slice(0, 4)) {
    lines.push(`⚠️ ${threat.emoji} ${b(`${threat.name} — ${region.name}`)}`);
    // Announced for a neighbouring place, not for this one: say which.
    if (nearby) {
      const place = threat.locality || threat.sourceRegion;
      lines.push(place ? `Оголошено поруч: ${esc(place)}.` : 'Оголошено поруч із регіоном.');
    }
    const explanation = String(threat.explanationShort ?? '').trim();
    if (explanation) lines.push(i(explanation.length > 200 ? `${explanation.slice(0, 199)}…` : explanation));
  }
  lines.push('');
  lines.push('Це попередження про ризик, а не зафіксований пуск. Стежте за тривогою у своєму районі.');
  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

// A drone near a city is located by distance and direction even when it is
// inside the city's wide "region" circle; in an oblast, by the town it is over.
const droneWhere = (e, region) =>
  region.kind === 'city' && Number.isFinite(e.threat.distanceKm)
    ? threatWhere({ ...e, stage: 'near' })
    : threatWhere(e);

/**
 * Text for drones close to a region — sent only to chats that asked for it
 * (chatSettings `drones`). One message for all of them: during a raid they
 * come in groups, and a message per drone is what the opt-in is there to avoid.
 */
export function formatDroneNotification({ region, events, status = null }) {
  if (events.length === 1) {
    const e = events[0];
    const lead = e.stage === 'in' ? 'поруч:' : 'наближається:';
    return [
      `⚠️ ${e.threat.emoji} ${b(`${targetName(e.threat)} — ${region.name}`)}`,
      `${i(lead)} ${esc(droneWhere(e, region))}`,
      ...sirenLines(status),
      '',
      mapHint(region),
    ].join('\n');
  }
  const total = events.reduce((n, e) => n + (e.threat.count ?? 1), 0);
  const lines = [`⚠️ ${THREAT_EMOJI.uav} ${b(`БпЛА поблизу — ${region.name}`)}: ${total}`];
  for (const e of events.slice(0, 6)) {
    lines.push(`  • ${e.threat.emoji} ${b(targetName(e.threat))} — ${esc(droneWhere(e, region))}`);
  }
  if (events.length > 6) lines.push(`  ${i(`…та ще ${events.length - 6}`)}`);
  lines.push(...sirenLines(status));
  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

/**
 * Text for one source going dark, or coming back, while something was going on
 * in the chat's regions. It says what the bot can't do and what to go by
 * instead, and nothing about why the data is missing, which the bot doesn't
 * know.
 *
 * @param {object} opts
 * @param {'targets'|'alerts'} [opts.source]
 * @param {string[]} [opts.missing]  missing target endpoints, to name the kind
 * @param {'lost'|'restored'} opts.state
 * @param {Array<{ name: string }>} opts.regions  the chat's affected regions
 */
export function formatDataNotification({ source = 'targets', missing = [], state, regions = [] }) {
  const names = [...new Set(regions.map((region) => region?.name).filter(Boolean))];
  const where = names.length ? ` — ${b(names.slice(0, 4).join(', '))}` : '';
  const sirens = source === 'alerts';
  if (state === 'restored') {
    return [
      `✅ ${b(sirens ? 'Дані про офіційну тривогу відновились' : 'Дані про цілі відновились')}${where}`,
      sirens ? 'Сповіщення про тривогу й відбій знову працюють.' : 'Сповіщення про цілі знову працюють.',
    ].join('\n');
  }
  if (sirens) {
    return [
      `⚠️ ${b('Дані про офіційну тривогу недоступні')}${where}`,
      'Бот зараз не бачить тривог і може не повідомити про тривогу чи відбій. Орієнтуйтесь на сирени та офіційний застосунок.',
    ].join('\n');
  }
  const everything = 'Дані про цілі недоступні';
  const note = missingNote(missing) || everything;
  const blind = note === everything
    ? 'Бот зараз не бачить цілей і може не попередити про нові.'
    : 'Бот може не попередити про нові цілі цього виду.';
  return [
    `⚠️ ${b(note)}${where}`,
    `${blind} Орієнтуйтесь на офіційну тривогу; відсутність повідомлень не означає, що небезпека минула.`,
  ].join('\n');
}

function pluralTargets(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'ціль';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'цілі';
  return 'цілей';
}
