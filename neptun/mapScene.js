/**
 * What the map is told to draw, worked out before the page sees it.
 *
 * The map itself is drawn by Leaflet inside headless Chromium, where nothing
 * can be unit-tested. So everything that is a decision rather than a drawing
 * call lives here, in plain functions: which time the picture shows, where a
 * course line ends, which targets a city frame leaves out, how the legend
 * counts. The few that need the page's own pixels (edge arrows, label
 * placement) are shipped to the page as source text — see PAGE_HELPERS — so
 * the code that runs there is the code the tests ran.
 */

import { haversineKm, bearingDeg, nextPlace } from './regionContext.js';
import { missingNote } from './sourceNotes.js';
import { describeActive } from './activeFacts.js';
import { projectPoint, typicalSpeedKmh } from './kinematics.js';
import { threatAgeMs, formatAge } from './threatFreshness.js';
import {
  isAreaOnly, groupSize, threatNature, threatDisplayName, threatClass, threatKind, threatKindName, normalizeAlertKey,
} from './threatMeta.js';
import { isAimed } from './salvo.js';

// ── The time on the map ───────────────────────────────────────────────────────

/** Data older than this when the picture is drawn gets a visible "затримка". */
export const DATA_LAG_NOTE_MS = 30_000;

const kyiv = (ms, withSeconds) => new Date(ms).toLocaleTimeString('uk-UA', {
  hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}), timeZone: 'Europe/Kyiv',
});

/**
 * The time a map or a report should show: when the data was true, not when the
 * picture was drawn. A render-time clock over minute-old data read as "now".
 *
 * The delay is given as an absolute note ("затримка 3 хв"), never as
 * "12 с тому": a picture sits in a chat for hours, and a relative age baked
 * into it would be wrong from the moment it is sent.
 *
 * @returns {{ at: number, time: string, clock: string, lag: string, known: boolean, missing: string,
 *   active: ReturnType<typeof describeActive> }}
 *   `missing` is the note to show about targets that are not in the data.
 */
export function describeDataTime({ dataAt, dataAgeMs, missing = [], facts = [], now = Date.now() } = {}) {
  const known = Number.isFinite(dataAt);
  const at = known ? dataAt : now;
  const age = !known ? 0 : Number.isFinite(dataAgeMs) ? dataAgeMs : Math.max(0, now - dataAt);
  let lag = '';
  if (age >= DATA_LAG_NOTE_MS) {
    lag = age < 60_000 ? `затримка ${Math.round(age / 1000)} с` : `затримка ${Math.round(age / 60_000)} хв`;
  }
  return {
    at,
    time: kyiv(at, false),
    clock: kyiv(at, true),
    lag,
    known,
    missing: missingNote(missing),
    active: describeActive({ facts, missing }),
  };
}

// ── Course ────────────────────────────────────────────────────────────────────

/** The course line ends where the target would be after this many minutes. */
export const COURSE_AHEAD_MIN = 4;
/**
 * …but no farther than this. Four minutes of a ballistic missile is 400 km:
 * drawn from a reported heading, that is a line across the country on a guess.
 */
export const COURSE_MAX_KM = 150;

/**
 * Where a target will be in a few minutes if it holds its course, or the next
 * named place when that is nearer, as [lat, lon]. Null when there is no course
 * to hold: no heading, a point that is the destination rather than the
 * position, an oblast-wide track, a warning with no object behind it.
 */
export function courseAhead(threat, { minutes = COURSE_AHEAD_MIN, maxKm = COURSE_MAX_KM } = {}) {
  if (!Number.isFinite(threat?.lat) || !Number.isFinite(threat?.lon) || !Number.isFinite(threat?.heading)) return null;
  if (threat.destination === true || isAreaOnly(threat) || threatNature(threat) === 'advisory') return null;
  const km = Math.min((typicalSpeedKmh(threat) * minutes) / 60, maxKm);
  const next = threat.courseTo;
  if (Number.isFinite(next?.lat) && Number.isFinite(next?.lon) && haversineKm(threat.lat, threat.lon, next.lat, next.lon) < km) {
    return [next.lat, next.lon];
  }
  const to = projectPoint(threat.lat, threat.lon, threat.heading, km);
  return [to.lat, to.lon];
}

// ── One target, as the page gets it ───────────────────────────────────────────

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The slim record the page draws one target from. `focus` adds the text label
 * a region view puts under each target.
 */
export function slimTarget(t, { focus = false, now = Date.now() } = {}) {
  const entry = { lat: t?.lat, lon: t?.lon, cls: threatClass(t) };
  const kind = threatKind(t);
  if (kind !== entry.cls) entry.kind = kind;
  const dest = t?.destination === true;
  if (Number.isFinite(t?.heading) && !dest) {
    entry.heading = t.heading;
    const to = courseAhead(t);
    if (to) entry.to = to;
  }
  // No course to show: the page must not leave the silhouette's nose pointing north.
  if (entry.heading === undefined) entry.noCourse = true;
  // The point is where the target is going, not where it is: the page draws
  // it as a ring, never as an object standing over that town.
  if (dest) entry.dest = true;
  if (Number.isFinite(t?.uncertaintyKm) && t.uncertaintyKm > 0) entry.unc = t.uncertaintyKm;
  if (t?.positionQuality === 'approx' || t?.lifecycle === 'uncertain') entry.approx = true;
  const size = groupSize(t);
  if (size > 1) entry.count = size;
  if (t?.stale === true) entry.stale = true;
  const trail = (Array.isArray(t?.trail) ? t.trail : [])
    .map((p) => (Array.isArray(p) ? [p?.[0], p?.[1]] : [p?.lat, p?.lon]))
    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .slice(-12);
  if (trail.length) entry.trail = trail;
  if (focus) {
    // "Загроза балістики · Київ" for an advisory, not "Балістика · Київ" —
    // the label is read as "what is over my city". The group size is on
    // the badge, the age of a stale track after the place.
    const age = t?.stale === true ? threatAgeMs(t, now) : null;
    const name = threatDisplayName(t);
    // Several on one spot: the badge alone is easy to read past, and the label
    // of what is aimed at a city must say how many.
    if (name) entry.labelName = escapeHtml(dest && size > 1 ? `${name} ×${size}` : name);
    const next = nextPlace(t);
    const named = t?.locality || next.at;
    const place = next.to ? `курсом на ${next.to}` : named && dest ? `курсом на ${named}` : named;
    const meta = [place, age != null ? formatAge(age) : null].filter(Boolean).join(' · ');
    if (meta) entry.labelMeta = escapeHtml(meta);
  }
  return entry;
}

/**
 * Area-only tracks: one chip per oblast, "БпЛА ×2, Ракета · по області", at
 * the centroid the feed gives — the one thing that point is good for. `items`
 * is what the chip stands for, per kind, so the legend can count it.
 */
export function buildAreaChips(threats = []) {
  const groups = new Map();
  for (const t of threats) {
    if (!isAreaOnly(t) || !Number.isFinite(t?.lat) || !Number.isFinite(t?.lon)) continue;
    const key = normalizeAlertKey(t.region) || `${t.lat},${t.lon}`;
    const group = groups.get(key) ?? { lat: t.lat, lon: t.lon, names: new Map(), classes: new Map() };
    const name = threatDisplayName(t);
    const cls = threatKind(t);
    group.names.set(name, (group.names.get(name) ?? 0) + groupSize(t));
    group.classes.set(cls, (group.classes.get(cls) ?? 0) + groupSize(t));
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => ({
    lat: g.lat,
    lon: g.lon,
    label: escapeHtml(`${[...g.names].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')} · по області`),
    items: [...g.classes].map(([cls, count]) => ({ cls, count })),
  }));
}

// ── Nationwide warnings ───────────────────────────────────────────────────────

/**
 * A MiG-31K warning is about the whole country, and its point, when it has one,
 * is the carrier's base in Russia: never a marker, never something to point at.
 */
export function isNationwide(threat) {
  return threatClass(threat) === 'mig31k' && threatNature(threat) === 'advisory';
}

// ── Beyond the frame ──────────────────────────────────────────────────────────

/** How far out a target still earns an arrow on the edge of a city frame. */
export const EDGE_ARROW_KM = Object.freeze({ ballistic: 400, missile: 250, default: 150 });
const EDGE_SEVERITY = Object.freeze({ ballistic: 5, missile: 4, jet: 4, kab: 3, uav: 2, fpv: 2, recon: 1 });

/**
 * Targets a city frame cannot show: farther out than its half-extent, but
 * close enough to matter for their type. Nearest first, each with the
 * distance and the bearing from the city, so the page can put an arrow on the
 * edge of the picture — a tight frame over Kyiv otherwise looks calm with a
 * missile sixty kilometres out.
 *
 * Whether a target really is outside the picture is the page's call (the
 * picture is wider than it is tall); this only leaves out what is certainly
 * inside, has no place of its own, or is a warning with no object behind it.
 */
export function offFrameTargets({ centre, frameKm, threats = [] } = {}) {
  if (!Number.isFinite(centre?.lat) || !Number.isFinite(centre?.lon)) return [];
  const out = [];
  for (const t of threats) {
    if (!Number.isFinite(t?.lat) || !Number.isFinite(t?.lon)) continue;
    if (isAreaOnly(t) || threatNature(t) === 'advisory') continue;
    const cls = threatClass(t);
    const km = haversineKm(centre.lat, centre.lon, t.lat, t.lon);
    if (km <= (frameKm ?? 0) || km > (EDGE_ARROW_KM[cls] ?? EDGE_ARROW_KM.default)) continue;
    out.push({
      lat: t.lat,
      lon: t.lon,
      cls,
      count: groupSize(t),
      km: Math.round(km),
      bearing: bearingDeg(centre.lat, centre.lon, t.lat, t.lon),
      // The kind's name, as the caption beside the arrow has it; colour and
      // severity stay the class's.
      label: escapeHtml(threatKindName(threatKind(t)) ?? threatDisplayName(t)),
      sev: EDGE_SEVERITY[cls] ?? 0,
      // `km` is then how far the place is, which no arrow may give as the
      // target's distance: it names the place instead.
      ...(isAimed(t) ? { aimed: true, to: escapeHtml(t.locality ?? '') } : {}),
    });
  }
  return out.sort((a, b) => a.km - b.km);
}

// ── Helpers that run on the page ──────────────────────────────────────────────
// Each is self-contained: the page rebuilds it from its source text, where
// nothing of this module exists. No imports, no outer names, no closures.

/**
 * Where a ray from (cx, cy) along a compass bearing leaves a rectangle — the
 * spot on the edge of the frame for an arrow pointing at a target outside it.
 */
export function edgePoint(cx, cy, bearing, rect) {
  const x0 = Math.min(Math.max(cx, rect.left), rect.right);
  const y0 = Math.min(Math.max(cy, rect.top), rect.bottom);
  const rad = (bearing * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const EPS = 1e-9;
  let k = Infinity;
  if (dx > EPS) k = Math.min(k, (rect.right - x0) / dx);
  if (dx < -EPS) k = Math.min(k, (rect.left - x0) / dx);
  if (dy > EPS) k = Math.min(k, (rect.bottom - y0) / dy);
  if (dy < -EPS) k = Math.min(k, (rect.top - y0) / dy);
  if (!Number.isFinite(k)) k = 0;
  const snap = (v) => Math.round(v * 1e6) / 1e6;
  return { x: snap(x0 + dx * k), y: snap(y0 + dy * k) };
}

/**
 * Arrows closer together than `minGap` px become one, at the nearest target's
 * spot, counting every object behind it and showing the most dangerous kind
 * among them, with the place it is aimed at if it is aimed. The distance is
 * that of the nearest target with a position of its own. `items` come nearest
 * first. Nothing is dropped: past `limit` arrows, the rest fold into the
 * closest arrow already placed.
 */
export function mergeEdgeArrows(items, minGap, limit) {
  const kept = [];
  // `by` counts objects per kind behind one arrow, so the arrow can say "one
  // missile and three more" instead of putting the missile's name on a total
  // that is mostly drones. What is aimed elsewhere is another kind here: the
  // arrow names one place and must not send the rest to it.
  const kindOf = (item) => (item.aimed ? item.cls + '>' + item.to : item.cls);
  const fold = (into, item) => {
    const n = item.count || 1;
    into.count += n;
    into.by[kindOf(item)] = (into.by[kindOf(item)] || 0) + n;
    if (into.km === null && !item.aimed) into.km = item.km;
    if ((item.sev || 0) > (into.sev || 0)) {
      into.cls = item.cls;
      into.label = item.label;
      into.sev = item.sev;
      into.aimed = item.aimed;
      into.to = item.to;
    }
  };
  for (const item of items || []) {
    let nearest = null;
    let nearestD = Infinity;
    for (const k of kept) {
      const d = Math.hypot(k.x - item.x, k.y - item.y);
      if (d < nearestD) { nearestD = d; nearest = k; }
    }
    if (nearest && (nearestD < minGap || kept.length >= limit)) fold(nearest, item);
    else {
      const n = item.count || 1;
      kept.push({ ...item, km: item.aimed ? null : item.km, count: n, mixed: false, by: { [kindOf(item)]: n } });
    }
  }
  return kept.map(({ by, ...k }) => ({ ...k, mixed: Object.keys(by).length > 1, own: by[kindOf(k)] || k.count }));
}

/**
 * The words on an edge arrow. `own` is how many objects of the named kind are
 * behind it, `count` all of them: «Ракета та ще 3 · 61 км» is one missile and
 * three other targets, never four missiles. An aimed one has no distance:
 * «Балістика · курсом на Біла Церква».
 */
export function edgeArrowText(a) {
  const total = a.count || 1;
  const own = a.mixed ? Math.min(a.own || 1, total) : total;
  const rest = total - own;
  const named = a.label + (own > 1 ? ' ×' + own : '');
  const others = rest > 0 ? ' та ще ' + rest : '';
  if (!a.aimed) return named + others + ' · ' + a.km + ' км';
  // The others come after the course, or they would read as sharing it.
  return a.to ? named + ' · курсом на ' + a.to + (others && ',' + others) : named + others;
}

/**
 * Objects per kind over what is actually on the picture: drawn targets and
 * area chips. The legend used to count the region's lists instead, and said
 * "Загрози 3" over a frame that showed one.
 */
export function tallyDrawn(targets, chips) {
  const byCls = {};
  let total = 0;
  const add = (cls, n) => {
    const count = n > 1 ? n : 1;
    byCls[cls] = (byCls[cls] || 0) + count;
    total += count;
  };
  (targets || []).forEach((t) => add(t.kind || t.cls, t.count));
  (chips || []).forEach((chip) => (chip.items || []).forEach((it) => add(it.cls, it.count)));
  return { byCls, total };
}

/**
 * Vertical offsets that keep target labels off each other and off other
 * targets. Labels come in priority order; each takes the first of `offsets`
 * (px, 0 first) that is clear of the obstacles and of the labels placed before
 * it. With no clear offset it stays where it was — never worse than no
 * placement at all, and a label is never hidden.
 */
export function nudgeLabels(labels, obstacles, offsets) {
  const hit = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
  const placed = [];
  return (labels || []).map((r) => {
    let chosen = 0;
    let box = r;
    for (const dy of offsets) {
      const moved = { left: r.left, right: r.right, top: r.top + dy, bottom: r.bottom + dy };
      if (!(obstacles || []).some((o) => hit(moved, o)) && !placed.some((o) => hit(moved, o))) {
        chosen = dy;
        box = moved;
        break;
      }
    }
    placed.push(box);
    return chosen;
  });
}

/**
 * How far to move a box so that all of it is inside `area` and off every one
 * of `blocks`, taking the shortest way out of each. A chip on the edge is
 * centred on its spot, so a long name ran off the picture or under a panel.
 */
export function keepInside(box, area, blocks) {
  const w = box.right - box.left;
  const h = box.bottom - box.top;
  let x = Math.max(area.left, Math.min(box.left, area.right - w));
  let y = Math.max(area.top, Math.min(box.top, area.bottom - h));
  // Bounded: two panels could hand a box back and forth.
  for (let n = 0; n < 8; n++) {
    const o = (blocks || []).find((b) => !(x + w <= b.left || x >= b.right || y + h <= b.top || y >= b.bottom));
    if (!o) break;
    const ways = [[o.left - w, y], [o.right, y], [x, o.top - h], [x, o.bottom]]
      .filter(([px, py]) => px >= area.left && px + w <= area.right && py >= area.top && py + h <= area.bottom)
      .sort((a, b) => Math.abs(a[0] - x) + Math.abs(a[1] - y) - Math.abs(b[0] - x) - Math.abs(b[1] - y));
    if (!ways.length) break;
    [x, y] = ways[0];
  }
  return { dx: x - box.left, dy: y - box.top };
}

/** Source text of the helpers above, as the page payload carries them. */
export const PAGE_HELPERS = Object.freeze({
  edgePoint: edgePoint.toString(),
  mergeEdgeArrows: mergeEdgeArrows.toString(),
  edgeArrowText: edgeArrowText.toString(),
  tallyDrawn: tallyDrawn.toString(),
  nudgeLabels: nudgeLabels.toString(),
  keepInside: keepInside.toString(),
});
