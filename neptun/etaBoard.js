/**
 * «Що летить» and «підліт київ»: every missile in the data right now, and when
 * it is where.
 *
 * A push tells a chat about its own region once per stage. In between, people
 * ask — and the only answer was a map they had to measure by eye. This is the
 * same data as text: one line per missile (or salvo), with the cities on its
 * course and the time to each.
 *
 * What it will not do is guess. A time needs a position, a course and a fresh
 * report; without one of them the line says what is missing. And an empty list
 * is what the data shows, never «безпечно».
 *
 * Pure: the caller brings the snapshot, the geography and the clock.
 */

import { ETA_CITIES } from './regionResolver.js';
import {
  buildRegionStatus, haversineKm, bearingToWord, formatDistance, fmtKyivTime, findOblastFeature, nextPlace,
} from './regionContext.js';
import { activeLines } from './activeFacts.js';
import { typicalSpeedKmh, estimatePosition, etaToPoint, etaToFeature, formatEta, formatEtaTo } from './kinematics.js';
import { lastSeenAt } from './threatFreshness.js';
import { identifyWeapon } from './weapons.js';
import { droneName, groupSize, isAreaOnly, threatClass, threatDisplayName, threatNature, THREAT_EMOJI } from './threatMeta.js';
import { relevantRegionKeys } from './regionMentions.js';
import { joinSalvos } from './salvo.js';
import { b, i, esc } from './telegramFormat.js';

/** A course passing a city closer than this is a course through it. */
const PASS_KM = 40;
/** Further ahead than this a straight line says nothing about a cruise missile. */
const HORIZON_MIN = 60;
const MAX_CITIES = 5;
const MAX_FLIGHTS = 6;
const MAX_POSTS = 3;
/** Missiles this close, on about the same course, are one salvo to a reader. */
const SALVO_KM = 80;
const SALVO_DEG = 20;
/** For a missile with no known course: near enough to be worth a line. */
const NEARBY_KM = 250;

const isMissile = (t) => t?.type === 'missile' || t?.type === 'ballistic';
const isDrone = (t) => t?.type === 'uav' || t?.type === 'fpv' || t?.type === 'recon';
const headingGap = (a, z) => Math.abs(((a - z + 540) % 360) - 180);
const count = (list) => list.reduce((n, t) => n + groupSize(t), 0);

const nameOf = (t) => {
  const weapon = identifyWeapon(t);
  return weapon ? `${threatDisplayName(t)} ${weapon.name}` : threatDisplayName(t);
};

/** Where to count from: the last report, moved on along the course if it is not new. */
function placeNow(t, now) {
  const guess = estimatePosition({ ...t, seenAt: lastSeenAt(t) }, now);
  return { lat: guess.lat, lon: guess.lon, heading: t.heading, estimated: guess.estimated };
}

const canBeTimed = (t) =>
  !t.stale && !isAreaOnly(t) && t.destination !== true &&
  Number.isFinite(t.lat) && Number.isFinite(t.lon) && Number.isFinite(t.heading);

/** Missiles that look like one salvo, each with the soonest time to every city ahead. */
function groupFlights(missiles, now, cities) {
  const flights = [];
  for (const t of missiles) {
    const place = placeNow(t, now);
    const speed = typicalSpeedKmh(t);
    const arrivals = new Map();
    for (const city of cities) {
      const eta = etaToPoint(place, city, PASS_KM, speed);
      if (eta && eta.minutes <= HORIZON_MIN) arrivals.set(city.name, eta.minutes);
    }
    const name = nameOf(t);
    const flight = flights.find((f) =>
      f.name === name && headingGap(f.heading, t.heading) <= SALVO_DEG && haversineKm(f.lat, f.lon, place.lat, place.lon) <= SALVO_KM);
    if (!flight) {
      flights.push({
        name, emoji: THREAT_EMOJI[t.type], count: groupSize(t), heading: t.heading, lat: place.lat, lon: place.lon,
        arrivals, estimated: place.estimated,
      });
      continue;
    }
    flight.count += groupSize(t);
    flight.estimated ||= place.estimated;
    for (const [city, minutes] of arrivals) flight.arrivals.set(city, Math.min(minutes, flight.arrivals.get(city) ?? Infinity));
  }
  return flights
    .map((f) => ({ ...f, arrivals: [...f.arrivals].map(([city, minutes]) => ({ city, minutes })).sort((x, y) => x.minutes - y.minutes) }))
    // Whatever reaches a city soonest is read first.
    .sort((x, y) => (x.arrivals[0]?.minutes ?? Infinity) - (y.arrivals[0]?.minutes ?? Infinity));
}

/** What one region has coming: timed, near with no course, already in, oblast-wide. */
function regionArrivals(missiles, region, geo, now) {
  const feature = region.kind === 'oblast' ? findOblastFeature(geo, region.geoKey) : null;
  const status = buildRegionStatus({ region, threats: missiles, geo, reachKm: () => 1200 });
  const raw = new Map(missiles.map((t) => [t.id, t]));
  const items = [];
  for (const d of status.threatsArea) items.push({ state: 'area', threat: d });
  for (const d of joinSalvos([...status.threatsIn, ...status.threatsNear, ...status.threatsFar])) {
    const t = raw.get(d.id);
    const inside = d.inRegion;
    let eta = null;
    if (t && canBeTimed(t)) {
      const place = placeNow(t, now);
      const speed = typicalSpeedKmh(t);
      const reached = region.kind === 'city'
        ? etaToPoint(place, region, PASS_KM, speed)
        : inside ? null : etaToFeature(place, feature, speed, { maxKm: 1200 });
      if (reached && reached.minutes <= HORIZON_MIN) {
        eta = { etaMin: reached.minutes, etaTo: region.kind === 'city' ? null : 'border', estimated: place.estimated };
      }
    }
    if (d.destination) {
      if (inside) items.push({ state: 'dest', threat: d });
    } else if (inside) items.push({ state: 'in', threat: d, eta });
    else if (eta) items.push({ state: 'coming', threat: d, eta });
    else if ((d.stale || !Number.isFinite(d.heading)) && d.distanceKm <= NEARBY_KM) items.push({ state: 'unknown', threat: d });
  }
  const rank = { in: 0, coming: 1, dest: 2, unknown: 3, area: 4 };
  items.sort((x, y) => rank[x.state] - rank[y.state] || (x.eta?.etaMin ?? 999) - (y.eta?.etaMin ?? 999));
  return items;
}

/**
 * @param {object} opts
 * @param {Array} opts.threats    the live snapshot's threats (sources/liveSnapshot.js)
 * @param {object} [opts.geo]     boundary GeoJSON, for oblasts
 * @param {number} opts.now       the feed's clock
 * @param {object} [opts.region]  «підліт київ»: this place only
 * @param {object[]} [opts.own]   the asking chat's regions, answered first
 */
export function buildEtaBoard({ threats = [], geo = {}, now = Date.now(), region = null, own = [], cities = ETA_CITIES }) {
  const list = threats.map((t) => ({ ...t, type: String(t?.type ?? '').toLowerCase() }));
  // A MiG-31K is not among them: its line comes with the launches and alerts.
  const warnings = list.filter((t) => isMissile(t) && threatNature(t) === 'advisory');
  const missiles = list.filter((t) => isMissile(t) && threatNature(t) !== 'advisory');
  const drones = list.filter((t) => isDrone(t) && threatNature(t) !== 'advisory');
  const board = {
    region,
    missiles: count(missiles),
    drones: { total: count(drones), jets: count(drones.filter((t) => threatClass(t) === 'jet')) },
    warnings: [...new Set(warnings.map((t) => {
      const place = t.locality || t.region || '';
      return `${THREAT_EMOJI[t.type]} ${threatDisplayName(t)}${place ? ` — ${place}` : ''}`;
    }))],
  };
  if (region) {
    board.items = regionArrivals(missiles, region, geo, now);
    board.elsewhere = Math.max(0, board.missiles - board.items.reduce((n, { threat }) => n + threat.count, 0));
    const status = buildRegionStatus({ region, threats: drones, geo });
    board.nearestDrone = status.threatsIn.length || status.threatsNear.length
      ? [...status.threatsIn, ...status.threatsNear].filter((d) => region.kind === 'city' || !d.inRegion)[0] ?? null
      : null;
    board.dronesIn = status.threatsIn.reduce((n, d) => n + d.count, 0);
    return board;
  }
  board.flights = groupFlights(missiles.filter(canBeTimed), now, cities);
  board.untimed = joinSalvos(missiles.filter((t) => !canBeTimed(t)));
  board.own = own.map((r) => ({ region: r, items: regionArrivals(missiles, r, geo, now) }));
  return board;
}

/** Channel posts (eventWatcher.recent()) that bear on a region; all of them without one. */
export function postsForRegion(posts, region) {
  if (!region) return posts;
  const keys = relevantRegionKeys(region);
  // A post that names no region is about the whole country, this one included.
  return posts.filter((post) => !post.regions?.length || post.regions.some((key) => keys.has(key)));
}

// ── Text ──────────────────────────────────────────────────────────────────────

const times = (name, n) => (n > 1 ? `${name} ×${n}` : name);
const OLD_REPORT = 'давно не оновлювалась';

function itemLine({ state, threat, eta }) {
  const head = `${threat.emoji} ${b(times(threat.name, threat.count))}`;
  if (state === 'area') return `${head}: ${esc(threat.sourceRegion || threat.locality || 'область')} · точне місце невідоме`;
  if (state === 'dest') return `${head}: курсом на ${esc(threat.locality || 'регіон')} · час невідомий`;
  const where = threat.courseTo ? `курсом на ${threat.courseTo}` : threat.locality;
  const place = where ? ` · ${esc(where)}` : '';
  const away = Number.isFinite(threat.distanceKm)
    ? ` · ${formatDistance(threat.distanceKm, threat.uncertaintyKm)}${threat.direction ? ` на ${threat.direction}` : ''}`
    : '';
  const when = eta ? formatEtaTo(eta) : '';
  if (state === 'in') return `${head}: ${b('уже в регіоні')}${when ? ` · ${when}` : ''}${place}${threat.stale ? ` · ${OLD_REPORT}` : ''}`;
  if (state === 'coming') return `${head}: ${b(when)}${away}${place}`;
  return `${head}: ${threat.stale ? OLD_REPORT : 'курс невідомий'}${away}${place}`;
}

function untimedLine(t) {
  const head = `${THREAT_EMOJI[t.type]} ${b(times(nameOf(t), groupSize(t)))}`;
  if (isAreaOnly(t)) return `${head}: ${esc(t.region || t.locality || 'область')} · точне місце невідоме`;
  const next = nextPlace(t);
  const where = next.to ? `курсом на ${next.to}` : t.locality || next.at;
  const place = where ? ` · ${esc(where)}` : '';
  if (t.destination === true) return `${head}: курсом на ${esc(t.locality || 'невідоме місце')} · час невідомий`;
  return `${head}: ${t.stale ? OLD_REPORT : 'курс невідомий'}${place}`;
}

/** One line per own region: what gets there first, or that nothing is on its way. */
function ownLine({ region, items }) {
  const first = items.find((item) => item.state === 'in' || item.state === 'coming') ?? items[0];
  const name = b(region.name);
  if (!first) return `📍 ${name}: ракет на курсі в даних немає`;
  const more = items.length > 1 ? ` ${i(`(і ще ${items.length - 1})`)}` : '';
  return `📍 ${name}: ${itemLine(first)}${more}`;
}

const capped = (lines, max) =>
  (lines.length > max ? [...lines.slice(0, max), i(`…та ще ${lines.length - max}`)] : lines);

/** «1 ракета», «3 ракети», «7 ракет». */
function missilesWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'ракета';
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20) ? 'ракети' : 'ракет';
}

/**
 * @param {object} board  from buildEtaBoard()
 * @param {object} [opts]
 * @param {string} [opts.alertLine]  the region's alert state, already HTML
 * @param {object} [opts.data]       describeDataTime() of the snapshot; with targets
 *        missing from it, no line may read as «нічого не летить»
 * @param {Array} [opts.recent]      missile events the channels reported lately (eventWatcher.recent())
 */
export function formatEtaBoard(board, { alertLine = '', data = null, recent = [] } = {}) {
  const { region } = board;
  const blocks = [];
  let timed = false;
  let estimated = false;

  const missing = data?.missing;
  const warning = missing ? [`⚠️ ${b(missing)}`] : [];

  if (region) {
    blocks.push([`🛰 ${b(`Підліт — ${region.name}`)}`, ...(alertLine ? [alertLine] : []), ...warning].join('\n'));
    if (board.items.length) blocks.push(capped(board.items.map(itemLine), MAX_FLIGHTS + 2).join('\n'));
    else if (!missing) blocks.push('Ракет і балістики на цей регіон зараз немає в даних моніторингу.');
    timed = board.items.some((item) => item.eta);
    estimated = board.items.some((item) => item.eta?.estimated);
    // «Деінде», not «не сюди»: the course of some of them is not known.
    if (board.elsewhere) blocks.push(`Ще ${board.elsewhere} ${missilesWord(board.elsewhere)} у повітрі деінде: /eta`);
    const drone = board.nearestDrone;
    if (drone) {
      // «~0 км на північ» is a direction from nowhere.
      const away = region.kind === 'city' && drone.distanceKm < 5
        ? 'менш як 5 км від центру'
        : `${formatDistance(drone.distanceKm, drone.uncertaintyKm)}${drone.direction ? ` на ${drone.direction}` : ''}`;
      const kind = droneName(drone);
      blocks.push(`${THREAT_EMOJI.fpv} Найближчий БпЛА: ${kind ? `${kind} · ` : ''}${away}`);
    } else if (board.dronesIn) {
      blocks.push(`${THREAT_EMOJI.fpv} БпЛА в регіоні: ${board.dronesIn}`);
    }
  } else {
    blocks.push([`🛰 ${b('Що летить зараз')}`, ...warning].join('\n'));
    const own = board.own.filter(({ items }) => items.length || !missing);
    if (own.length) blocks.push(own.map(ownLine).join('\n'));
    if (!board.missiles && !missing) blocks.push('У повітрі ракет і балістики за даними зараз немає.');
    const flights = board.flights.map((f) => {
      const head = `${f.emoji} ${b(times(f.name, f.count))}, курс на ${bearingToWord(f.heading)}`;
      const cities = f.arrivals.slice(0, MAX_CITIES).map(({ city, minutes }) => `${esc(city)} ${formatEta(minutes)}`);
      return `${head}\n  ${cities.length ? cities.join(' · ') : i('великих міст на курсі немає')}`;
    });
    if (flights.length) blocks.push(capped(flights, MAX_FLIGHTS).join('\n'));
    if (board.untimed.length) blocks.push(capped(board.untimed.map(untimedLine), MAX_FLIGHTS).join('\n'));
    timed = board.flights.some((f) => f.arrivals.length) || board.own.some(({ items }) => items.some((item) => item.eta));
    estimated = board.flights.some((f) => f.estimated && f.arrivals.length);
    if (board.drones.total) {
      blocks.push(`${THREAT_EMOJI.fpv} БпЛА: ${board.drones.total}${board.drones.jets ? `, з них реактивних ${board.drones.jets}` : ''}`);
    }
  }

  if (board.warnings.length) blocks.push(`⚠️ Попередження: ${capped(board.warnings.map(esc), 4).join('; ')}`);

  const active = activeLines(data?.active, { esc, b, i });
  if (active.length) blocks.push(active.join('\n'));

  if (recent.length) {
    const lines = recent.slice(0, MAX_POSTS).map((post) => {
      const source = [fmtKyivTime(post.date), post.channel].filter(Boolean).join(' ');
      return `  • ${esc(source)}: ${i(`«${post.quote}»`)}`;
    });
    blocks.push([`📡 Останнє з каналів:`, ...lines].join('\n'));
  }

  const notes = [];
  if (timed) notes.push(`Час — якщо ракета не змінить курсу${estimated ? '; частина — оцінка за останнім відомим місцем' : ''}.`);
  if (!(region ? board.items.length : board.missiles)) notes.push('Це не відбій: дані можуть запізнюватися, орієнтуйтеся на офіційну тривогу.');
  if (data?.time) notes.push(`Дані на ${data.time}${data.lag ? ` (${data.lag})` : ''}.`);
  if (notes.length) blocks.push(i(notes.join(' ')));
  return blocks.join('\n\n');
}
