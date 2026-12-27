/**
 * Renders the threat map to a PNG buffer using Puppeteer + Leaflet.
 * Leaflet is inlined from node_modules — no CDN dependency at render time.
 *
 * Usage:
 *   const { buffer, caption } = await renderNeptunMap({ threats, alerts, geo });
 */

import fs from 'fs/promises';
import { createRequire } from 'module';

import { getOrLaunchBrowser } from './browser.js';
import { getGeoData } from './fetchGeo.js';
import { loadThreatIcons, BUILT_IN_ICONS_DIR } from './threatIcons.js';
import { getMapFontCss, MAP_FONT_SANS, MAP_FONT_MONO } from './mapFonts.js';
import {
  THREAT_COLORS,
  THREAT_EMOJI,
  ALERT_LEVEL_EMOJI,
  ALERT_LEVEL_WORDS,
  computeAlertKeySets,
  computeAlertLevels,
  entryAlertLevel,
  normalizeAlertKey,
  isAreaOnly,
  groupSize,
  threatKind,
  threatKindName,
  threatClass,
} from './threatMeta.js';
import { esc, b, i } from './telegramFormat.js';
import { DATA_CREDIT, missingNote } from './sourceNotes.js';
import { activeLines, ballisticsOpen } from './activeFacts.js';
import { buildRegionStatus, buildFocusCaption, footerLine } from './regionContext.js';
import {
  describeDataTime, slimTarget, buildAreaChips, offFrameTargets, isNationwide, PAGE_HELPERS, COURSE_AHEAD_MIN,
} from './mapScene.js';
import { joinSalvos } from './salvo.js';

const require = createRequire(import.meta.url);

// ── Threat metadata & alert-key helpers moved to threatMeta.js ───────────────
// Re-exported here for back-compat (tests and existing imports keep working).

export {
  THREAT_COLORS,
  THREAT_EMOJI,
  THREAT_NAMES_UA,
  THREAT_LABELS_UA,
  normalizeAlertKey,
  extractAlertKeys,
  computeAlertKeySets,
  computeAlertLevels,
} from './threatMeta.js';

// ── Cities labelled on the map ────────────────────────────────────────────────

export const CITY_LABELS = [
  { name: 'Київ',      lat: 50.4501, lon: 30.5234 },
  { name: 'Львів',     lat: 49.8397, lon: 24.0297 },
  { name: 'Житомир',   lat: 50.2547, lon: 28.6587 },
  { name: 'Дніпро',    lat: 48.4647, lon: 35.0462 },
  { name: 'Запоріжжя', lat: 47.8388, lon: 35.1396 },
  { name: 'Суми',      lat: 50.9077, lon: 34.7981 },
  { name: 'Харків',    lat: 49.9935, lon: 36.2304 },
  { name: 'Донецьк',   lat: 48.0159, lon: 37.8028 },
  { name: 'Маріуполь', lat: 47.0971, lon: 37.5434 },
];

// ── Map palette ────────────────────────────────────────────────────────────
// Single source of truth for every non-marker color on the map. Marker
// colours per threat class live in THREAT_COLORS (threatMeta.js).
//
// The look is a dark instrument panel: near-black green-tinted ground, 1 px
// hairlines, square corners, uppercase mono labels. Colour is kept for what
// matters — the threat classes and the two alert levels — so those are what
// the eye finds first.
//
// An alert is filled in its level's colour — yellow or red, the colours the
// official alert system uses since September 2026 — so the map says what
// people there are told to do. A translucent fill with a solid outline: the
// land and the targets stay readable underneath.
export const MAP_COLORS = {
  bg:                 '#0a0c0b',  // page / space beyond the country outline
  oblastFill:         '#141a17',  // land
  oblastBorder:       'rgba(236,233,225,0.34)', // thin pale oblast borders
  raionGrid:          '#1c2521',  // faint raion grid (texture only)
  countryOutline:     '#ece9e1',  // Ukraine border — brightest line on the map

  redAlertFill:       '#ff2a26',  // red level — missile / massive drone threat
  redAlertBorder:     '#ff4b3e',
  redAlertAlpha:      0.25,
  yellowAlertFill:    '#ffc400',  // yellow level — drone threat
  yellowAlertBorder:  '#ffc400',
  yellowAlertAlpha:   0.17,

  panel:              '#101412',
  panel2:             '#161c19',
  rule:               '#25302b',
  rule2:              '#3a4b43',
  text:               '#ece9e1',
  text2:              '#a9b2ac',
  text3:              '#838e88',
  ok:                 '#43e0a0',
  warn:               '#ffb224',
  bad:                '#ff4b3e',

  cityDot:            '#ece9e1',
  cityLabel:          '#ece9e1',
  halo:               '#0a0c0b',  // text halo for names drawn straight on the map
  course:             '#ffffff',  // probable-course dashed line
  focusOutline:       '#ece9e1',  // dashed oblast-of-interest outline
  focusCityRing:      '#ffffff',
};

// ── Leaflet assets (vendored, inlined once per process) ──────────────────────

let _leafletAssetsPromise = null;
function getLeafletAssets() {
  if (!_leafletAssetsPromise) {
    _leafletAssetsPromise = (async () => {
      const [js, css] = await Promise.all([
        fs.readFile(require.resolve('leaflet/dist/leaflet.js'), 'utf8'),
        fs.readFile(require.resolve('leaflet/dist/leaflet.css'), 'utf8'),
      ]);
      return { js: js.replace(/<\/script>/gi, '<\\/script>'), css };
    })().catch((err) => {
      // Don't cache the failure — a transient FS error must not poison every
      // render until restart (same rule as the browser singleton).
      _leafletAssetsPromise = null;
      throw err;
    });
  }
  return _leafletAssetsPromise;
}

const PAGE_W = 1280;
const PAGE_H = 800;
// Telegram keeps a photo up to 2560 px a side, and shows a smaller one enlarged.
export const RENDER_SCALE = 2;

// ── Street tiles for the city view (optional) ─────────────────────────────────
// The map is self-contained by default — boundaries only, rendered offline, no
// third-party tiles (see CLAUDE.md). Streets are an opt-in enhancement for the
// tight city view, where precise coordinates let you see which street a
// threat is over. Off unless configured, so the default stays self-contained.
//
//   STADIA_API_KEY        → dark Stadia basemap, the recommended path (one var)
//   CITY_TILES_URL        → any {z}/{x}/{y} template (wins over STADIA_API_KEY)
//   CITY_TILES_ATTRIBUTION→ overrides the attribution string
//
// Returns null when nothing is configured — the render then behaves exactly as
// it did before street tiles existed.
export function resolveCityTiles(env = process.env) {
  const attribution = env.CITY_TILES_ATTRIBUTION;
  if (env.CITY_TILES_URL) {
    return {
      url: env.CITY_TILES_URL,
      attribution: attribution || '© OpenStreetMap',
      maxZoom: Number(env.CITY_TILES_MAX_ZOOM) || 19,
    };
  }
  if (env.STADIA_API_KEY) {
    return {
      url: `https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png?api_key=${env.STADIA_API_KEY}`,
      attribution: attribution || '© Stadia Maps · © OpenStreetMap',
      maxZoom: 20,
    };
  }
  return null;
}

// ── Render concurrency ────────────────────────────────────────────────────────
// Every render opens a page on the shared Chromium, and a page holding a full
// raion-level GeoJSON is not cheap. Unbounded concurrency (a busy group, or
// several regions asked for at once) can push the container past the 2G cap in
// docker-compose and take the bot down. Queue instead: a render that waits
// 200 ms is invisible to the user, an OOM-killed container is not.

const MAX_CONCURRENT_RENDERS = Math.max(1, Number(process.env.MAX_CONCURRENT_RENDERS) || 2);

let _activeRenders = 0;
const _renderQueue = [];

function acquireRenderSlot() {
  if (_activeRenders < MAX_CONCURRENT_RENDERS) {
    _activeRenders += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => _renderQueue.push(resolve));
}

function releaseRenderSlot() {
  const next = _renderQueue.shift();
  // Hand the slot straight to the next waiter rather than decrementing and
  // letting it re-check — that would let a newcomer barge in ahead of it.
  if (next) next();
  else _activeRenders = Math.max(0, _activeRenders - 1);
}

/** Introspection for tests and diagnostics. */
export function renderQueueStats() {
  return { active: _activeRenders, queued: _renderQueue.length, limit: MAX_CONCURRENT_RENDERS };
}

/** Distance below which a threat is close enough to belong in the city frame. */
export const CITY_FRAME_INCLUDE_KM = 40;
/** Never zoom out past this half-extent — beyond it the city is a dot. */
export const CITY_FRAME_MAX_KM = 46;

/**
 * Half-extent of a city view, in km.
 *
 * A city view must stay a *city* view. It shows the city and its immediate
 * surroundings, expanding just enough to include threats that are genuinely
 * close (≤ CITY_FRAME_INCLUDE_KM). A target tens of km out belongs on the
 * oblast map — pulling the frame out to fit one distant drone turns Kyiv into a
 * dot, which is the bug this guards against. Distant threats are still in the
 * caption's "Поблизу" section and counted only there, not on this map.
 *
 * @param {object} opts
 * @param {Array}  opts.threatsIn     Threats classified as inside the region
 * @param {Array}  opts.threatsNear   Threats outside it but nearby
 */
export function computeCityFrameKm({ threatsIn = [], threatsNear = [] } = {}) {
  const framed = [...threatsIn, ...threatsNear].filter((t) => t.distanceKm <= CITY_FRAME_INCLUDE_KM);

  let frameKm = framed.length ? 16 : 24;
  for (const threat of framed) {
    frameKm = Math.max(frameKm, threat.distanceKm * 1.2 + 6);
  }
  return Math.min(frameKm, CITY_FRAME_MAX_KM);
}

/**
 * Per-kind counts, names, emoji and colours for the legend and captions.
 * `count` is objects, not markers: a «Група БпЛА (5+)» track adds five.
 * Keyed by threatKind(): a jet drone or a Lancet is its own line, apart from
 * Shaheds.
 */
export function computeTypeMeta(threats = []) {
  const typeMeta = {};
  for (const t of threats) {
    const kind = threatKind(t);
    const cls = threatClass(t);
    if (!typeMeta[kind]) {
      typeMeta[kind] = {
        count: 0,
        name: threatKindName(kind) ?? (t?.title || t?.name || kind),
        emoji: THREAT_EMOJI[cls] ?? THREAT_EMOJI.unknown,
        color: THREAT_COLORS[cls] ?? THREAT_COLORS.unknown,
      };
    }
    typeMeta[kind].count += groupSize(t);
  }
  return typeMeta;
}

/**
 * The national caption as plain text, without rendering anything. Used as the
 * answer when a render fails: the facts are known even when Chromium isn't
 * available to draw them.
 */
export function buildNationalReport({ threats = [], alerts = {}, date = new Date(), data = null } = {}) {
  return buildCaption(computeTypeMeta(listedInCaption(threats, data)), alerts, date, data);
}

/**
 * The targets the national text lists: a MiG-31K with a line of its own is not
 * listed a second time. Without that line it stays, or nothing would say it.
 */
const listedInCaption = (threats, data) =>
  (data?.active?.carriers.length ? threats.filter((t) => !isNationwide(t)) : threats);

function buildSkeletonHtml({ js, css, fonts = '' }) {
  const C = MAP_COLORS;
  const SANS = MAP_FONT_SANS;
  const MONO = MAP_FONT_MONO;
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>${css}</style>
<style>${fonts}</style>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: ${PAGE_W}px; height: ${PAGE_H}px; overflow: hidden; background: ${C.bg}; }
  body { font-family: ${SANS}; color: ${C.text}; }
  #map { width: ${PAGE_W}px; height: ${PAGE_H}px; background: ${C.bg}; }
  .leaflet-container { background: ${C.bg} !important; font-family: ${SANS}; }
  /* No fade-in: a rendered still must not catch tiles mid-transition (they show
     as a translucent dark rectangle). A loaded tile is opaque immediately. */
  .leaflet-tile { transition: none !important; }
  .leaflet-fade-anim .leaflet-tile { will-change: auto; }

  /* Mono labels: uppercase, tracked out — the panel's own type. */
  .mono { font-family: ${MONO}; font-weight: 500; text-transform: uppercase; letter-spacing: 0.14em; }

  /* Cities: a small square marker and the name straight on the map, bold
     uppercase with a dark halo. A halo holds against the translucent alert
     fills, so no chip is needed. */
  .city-marker { pointer-events: none; }
  .city-dot {
    position: absolute; left: 0; top: 0; width: 7px; height: 7px;
    background: ${C.cityDot}; border: 1.5px solid ${C.halo};
  }
  .city-name {
    position: absolute; left: 12px; top: -9px;
    font: 700 14px/1 ${SANS}; color: ${C.cityLabel}; white-space: nowrap;
    text-transform: uppercase; letter-spacing: 0.06em;
    text-shadow: 0 0 2px ${C.halo}, 0 0 3px ${C.halo}, 0 0 4px ${C.halo}, 1px 1px 0 ${C.halo}, -1px -1px 0 ${C.halo}, 1px -1px 0 ${C.halo}, -1px 1px 0 ${C.halo};
  }

  /* Target: the silhouette filled in its class colour, nose along its course.
     The shape comes from the icon file used as a mask, so any icon (svg or a
     picture with a transparent background) becomes a silhouette. The dark
     outline is a shadow on the wrapper: a filter on the masked element itself
     would be masked away with the rest. */
  .tgt-wrap { display: flex; flex-direction: column; align-items: center; }
  .tgt {
    position: relative; width: var(--s, 28px); height: var(--s, 28px);
    filter: drop-shadow(0 0 1px ${C.halo}) drop-shadow(0 0 1px ${C.halo}) drop-shadow(0 0 2px rgba(0,0,0,0.85));
  }
  .tgt-sil {
    position: absolute; inset: 0; background: var(--c, #9aa3a0);
    -webkit-mask-size: contain; mask-size: contain;
    -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;
    -webkit-mask-position: center; mask-position: center;
  }
  /* No course: a disc, which points nowhere. */
  .tgt-nocourse { position: absolute; inset: 22%; border-radius: 50%; background: var(--c, #9aa3a0); }
  /* Group size: a square mono badge in the class colour. */
  .tgt-n {
    position: absolute; left: 70%; top: 62%;
    font: 600 11px/1 ${MONO}; color: ${C.bg}; background: var(--c, #9aa3a0);
    padding: 2px 3px 2px 3px; border: 1px solid ${C.halo}; white-space: nowrap;
  }
  /* No source has updated the track for a while (threatFreshness.js): still
     shown — it may still be there — but dimmed, so it never reads as "now". */
  .tgt-stale { opacity: 0.55; }
  /* The feed's point is where the target is heading, not where it is: a
     dashed ring around a faint icon — never an object standing over that town. */
  .tgt-dest .tgt-sil { opacity: 0.45; }
  .tgt-dest .tgt::after {
    content: ''; position: absolute; inset: -7px; border: 1.5px dashed var(--c, #9aa3a0); border-radius: 50%;
  }
  /* Approximate position with no stated margin: a "≈" on the icon. */
  .tgt-q {
    position: absolute; right: 72%; bottom: 62%;
    font: 700 12px/1 ${MONO}; color: var(--c, #9aa3a0);
    text-shadow: 0 0 2px ${C.halo}, 0 0 3px ${C.halo}, 1px 1px 0 ${C.halo}, -1px -1px 0 ${C.halo};
  }

  /* A target beyond the frame: a chip on the edge, its arrow pointing at it. */
  .edge-arrow {
    position: fixed; z-index: 900; transform: translate(-50%, -50%);
    display: flex; align-items: center; gap: 6px; white-space: nowrap;
    font: 600 11px/1 ${MONO}; color: ${C.text}; letter-spacing: 0.04em;
    background: rgba(16,20,18,0.94); border: 1px solid var(--c, ${C.text2});
    padding: 4px 7px; border-radius: 2px;
  }
  .edge-arrow .ar {
    width: 0; height: 0; flex-shrink: 0;
    border-left: 5px solid transparent; border-right: 5px solid transparent;
    border-bottom: 9px solid var(--c, ${C.text2}); transform: rotate(var(--r, 0deg));
  }

  /* Region view: a label under each target. Name in the class colour, the
     place and the age in the secondary text colour. */
  .tgt-label {
    margin-top: 3px; white-space: nowrap;
    font: 600 12px/1.2 ${SANS}; color: ${C.text2};
    background: rgba(16,20,18,0.92); border: 1px solid ${C.rule2};
    padding: 2px 6px; border-radius: 2px;
  }
  .tgt-label b { color: var(--c, ${C.text}); font-weight: 700; }

  /* An area-only track: the sources named an oblast, not a place. A dashed
     mono chip at the oblast's middle — never an icon, an icon is a place. */
  .area-chip {
    position: absolute; left: 0; top: 0; transform: translate(-50%, -50%);
    font: 500 11px/1.2 ${MONO}; text-transform: uppercase; letter-spacing: 0.08em;
    color: ${C.text}; white-space: nowrap;
    background: rgba(16,20,18,0.9); border: 1px dashed ${C.text2};
    padding: 3px 7px; border-radius: 2px;
  }

  /* ── Top bar ── */
  .topbar {
    position: fixed; top: 0; left: 0; right: 0; height: 44px; z-index: 1000;
    background: ${C.panel}; border-bottom: 1px solid ${C.rule};
    display: flex; align-items: center; padding: 0 16px; gap: 18px; white-space: nowrap;
  }
  .brand { font: 700 18px/1 ${SANS}; color: ${C.text}; letter-spacing: 0.01em; }
  .brand-sub { font-size: 11px; color: ${C.text3}; }
  .topbar-sep { width: 1px; height: 20px; background: ${C.rule}; }
  .topbar-spacer { flex: 1; }
  .led { width: 8px; height: 8px; background: var(--led, ${C.ok}); }
  .clock { font: 600 15px/1 ${MONO}; color: ${C.text}; letter-spacing: 0.06em; }
  .clock-tz { font-size: 10px; color: ${C.text3}; margin-left: 6px; }
  .clock-pre { font-size: 10px; color: ${C.text3}; margin-right: 7px; }
  /* Late or missing data: said in the warning colour. */
  .data-badge { font-size: 10px; color: ${C.warn}; border: 1px solid ${C.warn}; padding: 3px 6px; border-radius: 2px; }
  /* Missing targets change what the whole picture means: large enough to read
     when the map is shrunk to a phone's width. It hangs under the clock, left
     of the legend: in the bar, a long note pushed the clock off the picture. */
  .data-missing {
    position: fixed; top: 52px; right: 252px; z-index: 1000; white-space: nowrap;
    font: 700 15px/1 ${SANS}; padding: 6px 10px; background: rgba(16,20,18,0.95);
  }
  .counters { display: flex; gap: 12px; }
  .counter { display: flex; align-items: center; gap: 5px; font: 600 13px/1 ${MONO}; color: ${C.text}; }
  .sq { width: 9px; height: 9px; background: var(--c, ${C.text3}); flex-shrink: 0; }

  /* ── Legend panel ── */
  .legend {
    position: fixed; top: 56px; right: 14px; z-index: 1000; width: 224px;
    background: rgba(16,20,18,0.95); border: 1px solid ${C.rule}; border-radius: 2px;
  }
  .legend-head {
    background: ${C.panel2}; border-bottom: 1px solid ${C.rule};
    padding: 7px 10px; font-size: 11px; color: ${C.text2};
    display: flex; justify-content: space-between; gap: 14px;
  }
  .legend-sec { padding: 6px 10px 7px; }
  .legend-sec + .legend-sec { border-top: 1px solid ${C.rule}; }
  .legend-sec-title { font-size: 10px; color: ${C.text3}; margin-bottom: 4px; }
  .legend-item { display: flex; align-items: center; gap: 8px; margin: 4px 0; font: 500 13px/1.2 ${SANS}; color: ${C.text}; }
  .legend-item .n { margin-left: auto; padding-left: 12px; font: 600 12px/1 ${MONO}; color: ${C.text}; }
  .legend-sil { width: 16px; height: 16px; flex-shrink: 0; position: relative; }
  .legend-key { display: flex; align-items: center; gap: 8px; margin: 4px 0; font: 500 12px/1.2 ${SANS}; color: ${C.text2}; }
  .key-mark { width: 22px; height: 10px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
  .key-trail { width: 22px; height: 0; border-top: 2px solid ${C.text2}; }
  .key-course { width: 22px; height: 0; border-top: 2px dashed ${C.course}; }
  .key-course.ahead { position: relative; }
  .key-course.ahead::after { content: ''; position: absolute; right: -3px; top: -4px; width: 6px; height: 6px; border-radius: 50%; background: ${C.course}; }
  .key-dim { width: 10px; height: 10px; background: ${C.text2}; opacity: 0.55; }
  .key-disc { width: 9px; height: 9px; border-radius: 50%; background: ${C.text2}; }
  .key-ring { width: 11px; height: 11px; border: 1.5px dashed ${C.text2}; border-radius: 50%; }
  .key-unc { width: 14px; height: 10px; border: 1px dashed ${C.text2}; border-radius: 50%; background: rgba(255,255,255,0.06); }
  .key-q { font: 700 12px/1 ${MONO}; color: ${C.text2}; }
  .key-edge { width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-bottom: 9px solid ${C.text2}; }
  .key-n { font: 600 10px/1 ${MONO}; color: ${C.bg}; background: ${C.text2}; padding: 1px 3px; }
  .swatch { width: 18px; height: 10px; flex-shrink: 0; }
  .swatch-red    { background: rgba(255,42,38,0.35); border: 1px solid ${C.redAlertBorder}; }
  .swatch-yellow { background: rgba(255,196,0,0.25); border: 1px solid ${C.yellowAlertBorder}; }

  /* ── Footer ── */
  .footer {
    position: fixed; bottom: 0; left: 0; right: 0; height: 22px; z-index: 1000;
    background: ${C.panel}; border-top: 1px solid ${C.rule};
    display: flex; align-items: center; padding: 0 16px; gap: 16px;
    font-size: 10px; color: ${C.text3}; white-space: nowrap;
  }
  .footer .attr { margin-left: auto; text-transform: none; letter-spacing: 0.02em; }
</style>
<script>${js}</script>
</head>
<body>
<div id="map"></div>
</body>
</html>`;
}

// ── Page-side render function (serialised & sent to Puppeteer) ───────────────
// NOTE: no outer-scope references allowed — everything must come through `payload`.

// Exported only so mapPage.test.js can run it against a stand-in page: in
// production it is serialised into Chromium by page.evaluate, and neither the
// unit tests nor CI start a browser.
export async function _renderOnPage(payload) {
  const {
    ukraine, oblasts, raions,
    threats, alertedOblastKeys, alertedRaionKeys, alertLevels, raionsOverAlert, areaChips,
    typeMeta, iconDataUrls, markerColors = {}, cities, clock, focusView, colors, tiles,
    offFrame = [], helpers = {}, classNames = {}, courseMinutes = 4,
    nationwide = [], alertsUnknown = false, localAlerts = false, credit = '',
  } = payload;
  const C = colors;

  // Helpers from neptun/mapScene.js, shipped as source text so the code that
  // runs here is the code the unit tests ran. A helper that fails to build is
  // simply absent: every use below checks for it and keeps the old behaviour.
  const H = {};
  Object.keys(helpers || {}).forEach((name) => {
    try { H[name] = (0, eval)('(' + helpers[name] + ')'); } catch (e) { /* feature off */ }
  });

  // Text is measured below (label placement), so the web fonts must be in
  // before anything is laid out. A font that fails to load just falls back.
  try {
    await Promise.all([
      '500 13px "Exo 2"', '700 18px "Exo 2"', '500 11px "IBM Plex Mono"', '600 13px "IBM Plex Mono"',
    ].map((f) => document.fonts.load(f, 'ЗАГРОЗИ Київ 0')));
  } catch (e) { /* system fallback */ }

  // Icons come with whatever margin their artist gave them: a missile drawn in
  // the middle of a 512 px square is a speck at map size. Crop each one to its
  // shape (alpha bounding box) so every silhouette fills its marker. Square
  // and centred, so a nose-up icon stays nose-up. Any failure keeps the icon.
  const cropIcon = (url) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const N = 256;
        const c = document.createElement('canvas');
        c.width = N; c.height = N;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0, N, N);
        const d = g.getImageData(0, 0, N, N).data;
        let x0 = N; let y0 = N; let x1 = -1; let y1 = -1;
        for (let y = 0; y < N; y++) {
          for (let x = 0; x < N; x++) {
            if (d[(y * N + x) * 4 + 3] > 24) {
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
        }
        if (x1 < 0) { resolve(url); return; }
        const side = Math.max(x1 - x0 + 1, y1 - y0 + 1);
        const cx = (x0 + x1 + 1) / 2;
        const cy = (y0 + y1 + 1) / 2;
        // Drawn once: the drawing's shading is in its alpha, and drawing it
        // over itself fills the shading in.
        const o = document.createElement('canvas');
        o.width = N; o.height = N;
        o.getContext('2d').drawImage(c, cx - side / 2, cy - side / 2, side, side, 4, 4, N - 8, N - 8);
        resolve(o.toDataURL('image/png'));
      } catch (e) {
        resolve(url);
      }
    };
    img.onerror = () => resolve(url);
    img.src = url;
  });
  const icons = {};
  await Promise.all(Object.keys(iconDataUrls || {}).map(async (k) => { icons[k] = await cropIcon(iconDataUrls[k]); }));

  // Mirrors normalizeAlertKey() on the Node side (keep in sync).
  const norm = (v) => String(v ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+(область|обл\.?|район|р-н)\s*$/u, '')
    .trim();
  const featKey = (f) => {
    const p = (f && f.properties) || {};
    return norm(p.key ?? p.region ?? p.rayon ?? p.name);
  };
  const esc = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const oblastSet = new Set(alertedOblastKeys);
  const raionSet = new Set(alertedRaionKeys);
  // A key with no level is red — see entryAlertLevel() on the Node side.
  const oblastLevel = (k) => (alertLevels && alertLevels.oblast && alertLevels.oblast[k]) || 'red';
  const raionLevel = (k) => (alertLevels && alertLevels.raion && alertLevels.raion[k]) || 'red';
  const overAlert = new Set(raionsOverAlert || []);
  const fillOf = (level) => (level === 'yellow' ? C.yellowAlertFill : C.redAlertFill);
  const borderOf = (level) => (level === 'yellow' ? C.yellowAlertBorder : C.redAlertBorder);

  // Street tiles (city view only). When present they are the basemap, so the
  // opaque land fill is dropped and the alert fills are softened to let the
  // streets — the whole reason for tiles — show through.
  const hasTiles = !!(tiles && tiles.url);
  const alphaOf = (level) => (level === 'yellow' ? C.yellowAlertAlpha : C.redAlertAlpha) * (hasTiles ? 0.8 : 1);

  /* eslint-disable no-undef */
  const map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    zoomSnap: 0, // fractional zoom → fitBounds can zoom in as close as possible
    dragging: false,
    touchZoom: false,
    scrollWheelZoom: false,
    doubleClickZoom: false,
    boxZoom: false,
    keyboard: false,
  });

  let baseTiles = null;
  if (hasTiles) {
    // `detectRetina` must stay off. At RENDER_SCALE 2 it asks one zoom deeper
    // and draws that at half size: street names shrink to half, and three times
    // the tiles must load within the deadline. `{r}` in the URL alone gives
    // sharp tiles at the right zoom.
    baseTiles = L.tileLayer(tiles.url, {
      maxZoom: tiles.maxZoom || 19,
      crossOrigin: true,
      keepBuffer: 0,
    }).addTo(map);
  }

  // 1. Land, then whole-oblast alerts in their level's colour on top of it —
  //    translucent, so the land and the targets read through. (Layers added
  //    before the view is set are drawn in the order they were added.)
  if (!hasTiles) {
    L.geoJSON(oblasts, {
      style: () => ({ stroke: false, fillColor: C.oblastFill, fillOpacity: 0.96 }),
    }).addTo(map);
  }
  L.geoJSON(oblasts, {
    filter: (f) => oblastSet.has(featKey(f)),
    style: (f) => ({ stroke: false, fillColor: fillOf(oblastLevel(featKey(f))), fillOpacity: alphaOf(oblastLevel(featKey(f))) }),
  }).addTo(map);

  // 2. Raion grid — faint lines for texture. Skipped over tiles.
  if (!hasTiles) {
    L.geoJSON(raions, {
      style: () => ({ color: C.raionGrid, weight: 0.6, opacity: 1, fill: false }),
    }).addTo(map);
  }

  // 3. Alerted raions — same level colours as a whole oblast. A raion only
  //    survives on top of an alerted oblast when it is more severe (red inside
  //    yellow); painted straight over the yellow it mixes to orange, a third
  //    colour that means nothing. So the oblast fill is knocked out under it.
  if (overAlert.size && !hasTiles) {
    L.geoJSON(raions, {
      filter: (f) => overAlert.has(featKey(f)),
      style: () => ({ stroke: false, fillColor: C.oblastFill, fillOpacity: 1 }),
    }).addTo(map);
  }
  L.geoJSON(raions, {
    filter: (f) => raionSet.has(featKey(f)),
    style: (f) => {
      const level = raionLevel(featKey(f));
      return { color: borderOf(level), weight: 1, opacity: 0.9, fillColor: fillOf(level), fillOpacity: alphaOf(level) };
    },
  }).addTo(map);

  // 4. Oblast borders above the fills: thin and pale, an alerted one in its
  //    level's colour.
  L.geoJSON(oblasts, {
    style: (f) => (oblastSet.has(featKey(f))
      ? { color: borderOf(oblastLevel(featKey(f))), weight: 1.6, opacity: 1, fill: false }
      : { color: C.oblastBorder, weight: 0.9, opacity: 1, fill: false }),
  }).addTo(map);

  // 5. Country outline — the brightest, thickest line on the map.
  L.geoJSON(ukraine, {
    style: () => ({ color: C.countryOutline, weight: 2.2, opacity: 1, fill: false }),
  }).addTo(map);

  // Fit the frame between the top bar (44 px) and the footer (22 px): whole
  // country, a single oblast, or a city with its surroundings.
  // The legend panel sits on the right, under the top bar: the map is framed
  // in what is left, so the panel never covers a target.
  const TOP = 44;
  const BOTTOM = 22;
  const LEGEND = 246;
  const pad = (side, vert) => ({ paddingTopLeft: [side, TOP + vert], paddingBottomRight: [side + LEGEND, BOTTOM + vert], animate: false });
  let focusFeature = null;
  if (focusView && focusView.kind === 'oblast') {
    focusFeature = ((oblasts && oblasts.features) || []).find((f) => featKey(f) === focusView.key) || null;
  }
  if (focusFeature) {
    map.fitBounds(L.geoJSON(focusFeature).getBounds(), pad(64, 40));
    L.geoJSON(focusFeature, {
      style: () => ({ color: C.focusOutline, weight: 2.2, opacity: 0.9, fill: false, dashArray: '6 4' }),
    }).addTo(map);
  } else if (focusView && focusView.kind === 'city') {
    // frameKm is the adaptive half-extent (tight around the city + its
    // threats); radiusKm is only the classification zone, not the frame.
    const halfKm = focusView.frameKm || focusView.radiusKm;
    const dLat = halfKm / 110.574;
    const dLon = halfKm / (111.32 * Math.cos((focusView.lat * Math.PI) / 180));
    map.fitBounds(
      [[focusView.lat - dLat, focusView.lon - dLon], [focusView.lat + dLat, focusView.lon + dLon]],
      pad(56, 36)
    );
    L.circleMarker([focusView.lat, focusView.lon], {
      radius: 11, color: C.focusCityRing, weight: 1.6, opacity: 0.9, fill: false, dashArray: '2 3',
    }).addTo(map);
  } else {
    map.fitBounds(L.geoJSON(ukraine).getBounds(), pad(20, 12));
  }

  // 6. City labels (below threat markers)
  const cityMarker = (name, z) => L.marker(name.at, {
    interactive: false,
    keyboard: false,
    zIndexOffset: z,
    icon: L.divIcon({
      className: 'city-marker',
      iconSize: [0, 0],
      iconAnchor: [4, 4],
      html: '<div class="city-dot"></div><div class="city-name">' + esc(name.text) + '</div>',
    }),
  }).addTo(map);
  cities.forEach((c) => cityMarker({ at: [c.lat, c.lon], text: c.name }, -1000));
  // Focused city label, if the city is not in the standard label list
  if (focusView && focusView.kind === 'city' && !cities.some((c) => c.name === focusView.name)) {
    cityMarker({ at: [focusView.lat, focusView.lon], text: focusView.name }, -900);
  }

  // Shrunk slightly so a marker right on the edge — whose label would be
  // sliced by the canvas — counts as outside.
  const viewBounds = map.getBounds().pad(-0.03);
  const inView = (t) => viewBounds.contains([t.lat, t.lon]);
  const visible = threats.filter((t) => typeof t.lat === 'number' && typeof t.lon === 'number' && inView(t));

  const size = focusView ? 30 : 26;
  const courseLen = !focusView ? 46 : focusView.kind === 'city' ? 84 : 66;
  // Types whose icon has no nose (a quadcopter, a question mark): course is
  // shown by the dashed line alone, the icon is not turned.
  const NO_NOSE = { fpv: 1, unknown: 1 };
  const colorOf = (t) => markerColors[t.cls] || (typeMeta[t.cls] && typeMeta[t.cls].color) || '#9aa3a0';

  // 6c. Where it has been and where it is likely going. The trail is a solid
  //     line in the class colour on a dark casing (so it holds over a yellow
  //     fill); the probable course is a white dashed line drawn a fixed number
  //     of pixels long, so it reads the same at every zoom.
  let drewTrail = false;
  let drewStub = false;
  let drewAhead = false;
  let drewUncertainty = false;
  // 6b. How sure the place is. The feed's own margin as a dashed circle, when it
  //     is wider than the icon — a sharp icon for a position good to ±15 km
  //     reads as a measurement it isn't.
  try {
    visible.forEach((t) => {
      if (!(t.unc > 0) || t.dest) return;
      const p = map.latLngToContainerPoint([t.lat, t.lon]);
      const edge = map.latLngToContainerPoint([t.lat + t.unc / 110.574, t.lon]);
      if (Math.abs(p.y - edge.y) < size / 2 + 5) return;
      L.circle([t.lat, t.lon], {
        radius: t.unc * 1000, color: colorOf(t), weight: 1.2, opacity: t.stale ? 0.4 : 0.75,
        dashArray: '3 5', fillColor: colorOf(t), fillOpacity: 0.07, interactive: false,
      }).addTo(map);
      drewUncertainty = true;
    });
  } catch (e) { /* circles are an extra: the targets below still draw */ }
  visible.forEach((t) => {
    const color = colorOf(t);
    const op = t.stale ? 0.55 : 1;
    if (Array.isArray(t.trail) && t.trail.length) {
      const line = t.trail.concat([[t.lat, t.lon]]);
      L.polyline(line, { color: C.halo, weight: 4.5, opacity: 0.75 * op, interactive: false, lineJoin: 'round' }).addTo(map);
      L.polyline(line, { color, weight: 2, opacity: 0.95 * op, interactive: false, lineJoin: 'round' }).addTo(map);
      drewTrail = true;
    }
    if (typeof t.heading === 'number') {
      const rad = (t.heading * Math.PI) / 180;
      const dx = Math.sin(rad);
      const dy = -Math.cos(rad);
      const p = map.latLngToContainerPoint([t.lat, t.lon]);
      const from = map.containerPointToLatLng([p.x + dx * (size / 2 + 3), p.y + dy * (size / 2 + 3)]);
      // Two different lines, drawn so they cannot be confused. Where the
      // target would be in a few minutes at the usual speed of its type
      // (t.to, from mapScene.courseAhead) is known and clears the icon: the
      // line runs to that point and ends in a dot, so "will it reach me" can
      // be read off the map. Otherwise (no such point, or a drone on the
      // national map whose few kilometres hide under its own icon) it is a
      // fixed-length stub with no dot, which shows direction and nothing
      // about distance. The legend names each kind that is on the picture.
      let to = map.containerPointToLatLng([p.x + dx * courseLen, p.y + dy * courseLen]);
      let ahead = false;
      try {
        if (Array.isArray(t.to) && typeof t.to[0] === 'number' && typeof t.to[1] === 'number') {
          const q = map.latLngToContainerPoint(t.to);
          if (Math.hypot(q.x - p.x, q.y - p.y) >= size / 2 + 12) {
            to = L.latLng(t.to[0], t.to[1]);
            ahead = true;
          }
        }
      } catch (e) { ahead = false; /* keep the stub */ }
      L.polyline([from, to], { color: C.halo, weight: 3.6, opacity: 0.6 * op, interactive: false }).addTo(map);
      L.polyline([from, to], { color: C.course, weight: 1.6, opacity: 0.95 * op, dashArray: '5 4', interactive: false }).addTo(map);
      if (ahead) {
        try {
          L.circleMarker(to, { radius: 2.8, color: C.halo, weight: 1.2, opacity: 0.9 * op, fillColor: C.course, fillOpacity: op, interactive: false }).addTo(map);
          drewAhead = true;
        } catch (e) { drewStub = true; /* no dot drawn, so the legend must not promise one */ }
      } else {
        drewStub = true;
      }
    }
  });

  // 7. Targets. Fast, dangerous classes on top: a ballistic missile must never
  //    sit under a cluster of drones.
  const SEVERITY = { ballistic: 5, missile: 4, jet: 4, kab: 3, mig31k: 3, uav: 2, fpv: 2, recon: 1 };
  const silOf = (kind) => icons[kind] || icons.unknown || '';
  const silStyle = (url, deg) => (deg ? 'transform:rotate(' + deg + 'deg);' : '')
    + (url ? '-webkit-mask-image:url(' + url + ');mask-image:url(' + url + ')' : '');
  let drewGroup = false;
  let drewApprox = false;
  let drewDest = false;
  let drewNoCourse = false;
  visible.forEach((t) => {
    const color = colorOf(t);
    const kind = t.kind || t.cls;
    const hasOwnIcon = !!icons[kind];
    const deg = typeof t.heading === 'number' && hasOwnIcon && !NO_NOSE[t.cls] ? Math.round(t.heading) : 0;
    const count = t.count > 1 ? '<div class="tgt-n">×' + t.count + '</div>' : '';
    if (count) drewGroup = true;
    // "≈" only when the place is approximate and no margin was drawn for it.
    const approxMark = t.approx && !t.dest && !(t.unc > 0) ? '<div class="tgt-q">≈</div>' : '';
    if (approxMark) drewApprox = true;
    if (t.dest) drewDest = true;
    // A silhouette with a nose, left upright, says "flying north". With no
    // course it is a disc in the class colour instead — except in the dashed
    // ring of a destination, which already claims no course: guided bombs and
    // ballistics only ever come that way, and must keep their shape. The «?»
    // of a type with no icon has no nose to begin with.
    const noNose = t.noCourse && !t.dest && hasOwnIcon && !NO_NOSE[t.cls];
    if (noNose) drewNoCourse = true;
    const shape = noNose
      ? '<div class="tgt-nocourse"></div>'
      : '<div class="tgt-sil" style="' + silStyle(silOf(kind), deg) + '"></div>';
    const body = '<div class="tgt">' + shape + count + approxMark + '</div>';
    const sev = (SEVERITY[t.cls] || 0) * 10 - (t.stale ? 100 : 0);
    const label = t.labelName
      ? '<div class="tgt-label" data-sev="' + sev + '"><b>' + t.labelName + '</b>' + (t.labelMeta ? ' · ' + t.labelMeta : '') + '</div>'
      : '';
    const html = '<div class="tgt-wrap' + (t.stale ? ' tgt-stale' : '') + (t.dest ? ' tgt-dest' : '')
      + '" style="--c:' + color + ';--s:' + size + 'px">' + body + label + '</div>';
    const icon = label
      ? L.divIcon({ className: '', iconSize: [260, size + 26], iconAnchor: [130, size / 2], html })
      : L.divIcon({ className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2], html });
    const z = 1000 + (SEVERITY[t.cls] || 0) * 10 - (t.stale ? 100 : 0);
    L.marker([t.lat, t.lon], { interactive: false, keyboard: false, zIndexOffset: z, icon }).addTo(map);
  });

  // 7b. Area-only tracks — one chip per oblast at its middle, which is all the
  //     feed's lat/lon means for them. Above the markers: the middle of an
  //     oblast is often under a cluster of them during a raid.
  const chipsDrawn = [];
  (areaChips || []).forEach((chip) => {
    if (typeof chip.lat !== 'number' || typeof chip.lon !== 'number' || !inView(chip)) return;
    chipsDrawn.push(chip);
    L.marker([chip.lat, chip.lon], {
      interactive: false,
      keyboard: false,
      zIndexOffset: 1100,
      icon: L.divIcon({ className: '', iconSize: [0, 0], html: '<div class="area-chip">' + chip.label + '</div>' }),
    }).addTo(map);
  });

  // 7c. Beyond the frame. A city frame is tight on purpose, and a missile
  //     sixty kilometres out is not in it: the picture looked calm. Each such
  //     target gets a chip on the edge, in its direction, with the distance.
  //     Arrows that would overlap become one (nearest distance, every object
  //     counted, the most dangerous kind shown) — nothing is dropped.
  let edgeObjects = 0;
  let edgeHtml = '';
  try {
    if (focusView && focusView.kind === 'city' && H.edgePoint && H.mergeEdgeArrows && offFrame.length) {
      const origin = map.latLngToContainerPoint([focusView.lat, focusView.lon]);
      // Arrows along the top stay below the missing-data note.
      const top = TOP + (clock && clock.missing ? 50 : 20);
      const rect = { left: 78, top, right: window.innerWidth - LEGEND - 78, bottom: window.innerHeight - BOTTOM - 20 };
      const items = offFrame
        .filter((t) => typeof t.lat === 'number' && typeof t.lon === 'number' && !inView(t))
        .map((t) => {
          const at = H.edgePoint(origin.x, origin.y, t.bearing, rect);
          return { x: at.x, y: at.y, km: t.km, count: t.count || 1, cls: t.cls, label: t.label, sev: t.sev || 0, bearing: t.bearing, aimed: t.aimed, to: t.to };
        });
      H.mergeEdgeArrows(items, 96, 10).forEach((a) => {
        edgeObjects += a.count;
        // `label` is escaped on the Node side.
        const text = H.edgeArrowText ? H.edgeArrowText(a) : a.label + (a.count > 1 ? ' · цілей: ' + a.count : '') + ' · ' + a.km + ' км';
        edgeHtml += '<div class="edge-arrow" style="left:' + Math.round(a.x) + 'px;top:' + Math.round(a.y) + 'px;--c:'
          + colorOf(a) + ';--r:' + Math.round(a.bearing) + 'deg"><div class="ar"></div><span>' + text + '</span></div>';
      });
    }
  } catch (e) { edgeObjects = 0; edgeHtml = ''; }
  /* eslint-enable no-undef */

  // ── Legend ──
  // It counts what is on the picture: drawn targets and area chips
  // (mapScene.tallyDrawn). It used to count the region's lists, and said
  // "Загрози 3" over a frame that showed one. Without the helper it falls back
  // to those lists.
  // Display names for unknown types come from the feed's `title`, i.e.
  // untrusted input: escaped.
  let tally = null;
  // A nationwide warning has no place to be drawn at, and is counted all the same.
  try { tally = H.tallyDrawn ? H.tallyDrawn(visible, chipsDrawn.concat([{ items: nationwide }])) : null; } catch (e) { tally = null; }
  const classes = tally ? Object.keys(tally.byCls) : Object.keys(typeMeta);
  const countOf = (cls) => (tally ? tally.byCls[cls] : typeMeta[cls].count);
  const nameOf = (cls) => (typeMeta[cls] && typeMeta[cls].name) || classNames[cls] || cls;
  const total = classes.reduce((s, k) => s + countOf(k), 0);
  const legendItems = classes.map((cls) =>
    '<div class="legend-item"><div class="legend-sil" style="--c:' + colorOf({ cls }) + '">'
      + '<div class="tgt-sil" style="' + silStyle(silOf(cls), 0) + '"></div></div>'
      + '<span>' + esc(nameOf(cls)) + '</span><span class="n">' + countOf(cls) + '</span></div>'
  ).join('')
    // With target data missing, an empty legend must not read as an empty sky.
    || '<div class="legend-key">' + (clock && clock.missing
      ? esc(clock.missing)
      : edgeObjects ? 'У кадрі цілей немає' : 'Активних цілей не видно') + '</div>';
  const beyondRow = edgeObjects
    ? '<div class="legend-item"><div class="legend-sil"><div class="key-edge"></div></div><span>За межами кадру</span><span class="n">' + edgeObjects + '</span></div>'
    : '';

  // One row per level on the map. With no level in the feed at all there is
  // one plain "Тривога" row — the legend doesn't claim a colour it wasn't told.
  const levelsShown = new Set([
    ...alertedOblastKeys.map(oblastLevel),
    ...alertedRaionKeys.map(raionLevel),
  ]);
  const alertRow = (level, text) =>
    '<div class="legend-key"><div class="swatch swatch-' + level + '"></div><span>' + text + '</span></div>';
  const alertRows = !levelsShown.size
    ? ''
    : !(alertLevels && alertLevels.known)
      ? alertRow('red', 'Тривога')
      : (levelsShown.has('red') ? alertRow('red', 'Червоний рівень') : '')
        + (levelsShown.has('yellow') ? alertRow('yellow', 'Жовтий рівень') : '');

  // The conventions key lists only what this map actually draws.
  const keyRow = (mark, text) => '<div class="legend-key"><div class="key-mark">' + mark + '</div><span>' + text + '</span></div>';
  const keyRows = (drewTrail ? keyRow('<div class="key-trail"></div>', 'Пройдений шлях') : '')
    + (drewAhead ? keyRow('<div class="key-course ahead"></div>', 'Де буде за ~' + courseMinutes + ' хв') : '')
    + (drewStub ? keyRow('<div class="key-course"></div>', 'Напрямок руху') : '')
    + (drewUncertainty ? keyRow('<div class="key-unc"></div>', 'Можлива похибка місця') : '')
    + (drewApprox ? keyRow('<div class="key-q">≈</div>', 'Місце приблизне') : '')
    + (drewDest ? keyRow('<div class="key-ring"></div>', 'Куди прямує, не де є') : '')
    + (drewNoCourse ? keyRow('<div class="key-disc"></div>', 'Напрямок невідомий') : '')
    + (drewGroup ? keyRow('<div class="key-n">×3</div>', 'Кілька цілей') : '')
    + (visible.some((t) => t.stale) ? keyRow('<div class="key-dim"></div>', 'Давно без оновлень') : '');

  const section = (title, rows) => (rows ? '<div class="legend-sec"><div class="legend-sec-title mono">' + title + '</div>' + rows + '</div>' : '');
  const legendHtml = '<div class="legend"><div class="legend-head mono"><span>Загрози</span><span>' + total + '</span></div>'
    + '<div class="legend-sec">' + legendItems + beyondRow + '</div>'
    + section('Тривога', alertRows)
    + section('Позначення', keyRows)
    + '</div>';

  // ── Top bar ──
  const nOblasts = alertedOblastKeys.length;
  const nRaions = alertedRaionKeys.length;
  const anyAlert = nOblasts + nRaions > 0;
  // Always the whole country's count — a region view says so, so it isn't
  // read as the count for the region.
  // Unknown is its own state: no green light and no "none".
  const alertText = alertsUnknown ? 'Стан тривоги невідомий' : (focusView ? 'По Україні · ' : '') + (!anyAlert
    ? (localAlerts ? 'Тривога лише в окремих громадах' : 'Тривог немає')
    : 'Тривога: ' + [nOblasts ? nOblasts + ' обл.' : '', nRaions ? nRaions + ' р-н' + (nRaions === 1 ? '' : 'ів') : ''].filter(Boolean).join(' · '));
  // One counter per colour: drones, FPVs and recon planes are one amber class.
  const byColor = {};
  classes.forEach((cls) => { const color = colorOf({ cls }); byColor[color] = (byColor[color] || 0) + countOf(cls); });
  const counters = Object.keys(byColor).map((color) =>
    '<div class="counter"><div class="sq" style="--c:' + color + '"></div>' + byColor[color] + '</div>').join('');
  // The clock is the time of the data. Late data and missing targets are said
  // next to it, in the warning colour — a picture that looks current or
  // complete when it is neither is the thing this guards against.
  const ck = typeof clock === 'string' ? { time: clock } : (clock || {});
  const missingHtml = ck.missing ? '<div class="data-badge data-missing">' + esc(ck.missing) + '</div>' : '';
  const clockHtml = (ck.lag ? '<div class="data-badge mono">' + esc(ck.lag) + '</div>' : '')
    + '<div class="clock">' + (ck.known ? '<span class="clock-pre mono">Дані на</span>' : '')
    + esc(ck.time || '') + '<span class="clock-tz mono">Київ</span></div>';
  const topHtml = '<div class="topbar">'
    + '<div class="brand">Карта загроз</div>'
    + '<div class="brand-sub mono">' + esc(focusView && focusView.name ? focusView.name : 'Україна') + '</div>'
    + '<div class="topbar-sep"></div>'
    + '<div class="led" style="--led:' + (alertsUnknown ? C.warn : anyAlert || localAlerts ? C.bad : C.ok) + '"></div>'
    + '<div class="brand-sub mono" style="color:' + C.text2 + '">' + alertText + '</div>'
    + '<div class="topbar-spacer"></div>'
    + (counters ? '<div class="counters">' + counters + '</div><div class="topbar-sep"></div>' : '')
    + clockHtml
    + '</div>';

  // Tile attribution is a licence requirement, not decoration — always shown
  // when tiles are on. Operator-set config, but escaped anyway.
  const footerHtml = '<div class="footer mono"><span>' + esc(credit) + ' · мапа не замінює офіційних сповіщень</span>'
    + (hasTiles ? '<span class="attr">' + esc(tiles.attribution || '© OpenStreetMap') + '</span>' : '')
    + '</div>';

  document.body.insertAdjacentHTML('beforeend', legendHtml + topHtml + missingHtml + footerHtml + edgeHtml);

  // Keep city names readable. Leaflet has no label collision, so a name parked
  // to the right of its dot lands under whatever marker or panel happens to be
  // there — "Київ" rendered as "в". So the names move, trying positions around
  // the dot until one is clear. Runs after the panels are inserted — they must
  // be in the DOM to be measured as obstacles.
  const rectsOverlap = (a, b) =>
    !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
  const grow = (r, p) => ({ left: r.left - p, top: r.top - p, right: r.right + p, bottom: r.bottom + p });

  // Edge chips before anything is placed around them: each is moved until the
  // whole of it can be read, and its arrow still shows the bearing.
  try {
    if (H.keepInside) {
      const GAP = 6;
      const area = { left: GAP, top: TOP + GAP, right: window.innerWidth - GAP, bottom: window.innerHeight - BOTTOM - GAP };
      const taken = [];
      document.querySelectorAll('.legend, .data-missing').forEach((el) => taken.push(grow(el.getBoundingClientRect(), GAP)));
      document.querySelectorAll('.edge-arrow').forEach((el) => {
        const move = H.keepInside(el.getBoundingClientRect(), area, taken);
        if (move.dx) el.style.left = (parseFloat(el.style.left) + move.dx) + 'px';
        if (move.dy) el.style.top = (parseFloat(el.style.top) + move.dy) + 'px';
        taken.push(grow(el.getBoundingClientRect(), 2));
      });
    }
  } catch (e) { /* chips stay on their spots */ }

  // Target labels first: in a raid a dozen of them land on each other and on
  // neighbouring icons. Each moves down a line or two, or above its icon, to
  // the first clear spot (mapScene.nudgeLabels) — the most dangerous kinds
  // choose first, and a label with no clear spot stays where it was. It is
  // never hidden.
  try {
    if (H.nudgeLabels) {
      const labelEls = Array.prototype.slice.call(document.querySelectorAll('.tgt-label'))
        .sort((a, b) => Number(b.getAttribute('data-sev')) - Number(a.getAttribute('data-sev')));
      if (labelEls.length > 1) {
        const plain = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        const fixed = [];
        document.querySelectorAll('.tgt, .area-chip, .edge-arrow, .legend, .topbar, .data-missing, .footer').forEach((el) => {
          fixed.push(plain(el.getBoundingClientRect()));
        });
        const h = labelEls[0].offsetHeight || 20;
        const offsets = [0, h + 2, 2 * (h + 2), -(size + h + 6), -(size + 2 * h + 8)];
        H.nudgeLabels(labelEls.map((el) => plain(el.getBoundingClientRect())), fixed, offsets).forEach((dy, k) => {
          if (dy) labelEls[k].style.transform = 'translateY(' + dy + 'px)';
        });
      }
    }
  } catch (e) { /* labels stay where Leaflet put them */ }

  const obstacles = [];
  document.querySelectorAll('.tgt, .tgt-n, .tgt-label, .area-chip, .edge-arrow, .legend, .topbar, .data-missing, .footer').forEach((el) => {
    obstacles.push(grow(el.getBoundingClientRect(), 3));
  });

  const placedLabels = [];
  document.querySelectorAll('.city-name').forEach((label) => {
    const w = label.offsetWidth;
    const h = label.offsetHeight;
    const positions = [
      { left: 12, top: -9 },               // default: right of the dot
      { left: -(w + 10), top: -9 },        // left
      { left: -(w / 2), top: -(h + 10) },  // above
      { left: -(w / 2), top: 14 },         // below
      { left: 12, top: -(h + 12) },        // upper right
      { left: 12, top: 14 },               // lower right
      { left: -(w + 10), top: -(h + 12) }, // upper left
      { left: -(w + 10), top: 14 },        // lower left
      // Farther out: when a target sits directly on the city, every close
      // position still lands on it. These clear it.
      { left: 30, top: -9 },
      { left: -(w + 28), top: -9 },
      { left: -(w / 2), top: -(h + 28) },
      { left: -(w / 2), top: 32 },
    ];

    let placed = false;
    for (const pos of positions) {
      label.style.left = pos.left + 'px';
      label.style.top = pos.top + 'px';
      const box = grow(label.getBoundingClientRect(), 2);
      const clashes =
        obstacles.some((o) => rectsOverlap(box, o)) ||
        placedLabels.some((o) => rectsOverlap(box, o));
      if (!clashes) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      // Nowhere clean — keep the conventional position rather than inventing one.
      label.style.left = '12px';
      label.style.top = '-9px';
    }
    placedLabels.push(grow(label.getBoundingClientRect(), 2));
  });

  // Without tiles the map is drawn synchronously and is ready now.
  //
  // With tiles it's timing-sensitive: Leaflet loads tiles in waves, and its
  // 'load' event fires at the end of each wave — screenshotting on the first
  // one caught a later wave still arriving. So wait until the grid has been
  // quiet for a beat, and cap the whole wait so a slow or unreachable source
  // degrades to a gappy map rather than hanging the render.
  if (baseTiles) {
    const SETTLE_MS = 500;
    let settle = null;
    const arm = () => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => { window.__mapReady = true; }, SETTLE_MS);
    };
    baseTiles.on('load', arm);   // fires per wave, incl. all-errored (fast-fails)
    setTimeout(() => { window.__mapReady = true; }, 8000); // hard upper bound
  } else {
    window.__mapReady = true;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Everything the page needs to draw one map, and what the caption needs to
 * describe it. Apart from reading the icons folder it touches nothing outside
 * its arguments — no browser — so a test can hand the result straight to the
 * page function (mapPage.test.js) and check the picture that the real inputs
 * produce.
 *
 * @returns {Promise<{ payload: object, typeMeta: object, focusStatus: object|null, dataTime: object, tiles: object|null }>}
 */
export async function buildMapPayload({
  threats = [], alerts = {}, geo: geoData, focus = null, dataAt, dataAgeMs, missing = [], facts = [], now = new Date(),
} = {}) {
  const { ukraine, oblasts, raions } = geoData;

  const { oblastKeys, raionKeys } = computeAlertKeySets(alerts);
  const { oblastLevels, raionLevels, levelsKnown } = computeAlertLevels(alerts);
  // Raions still drawn inside an alerted oblast — only the more severe ones
  // survive computeAlertKeySets — are painted over the oblast fill.
  const oblastKeySet = new Set(oblastKeys);
  const raionKeySet = new Set(raionKeys);
  const raionsOverAlert = (alerts.raions ?? [])
    .filter((e) => e && typeof e === 'object' && oblastKeySet.has(normalizeAlertKey(e.oblast)))
    .map((e) => normalizeAlertKey(e))
    .filter((k) => raionKeySet.has(k));

  // Focused (region-detail) mode: the legend and caption cover only threats in
  // or near the region.
  const focusStatus = focus
    ? buildRegionStatus({ region: focus, threats, alerts, geo: geoData })
    : null;

  // City view: compute the frame up front so the legend counts exactly what the
  // tight frame shows. Counting far "поблизу" threats the frame excludes gave a
  // legend of "Загрози (1)" over a map with no marker (and vice-versa).
  const cityFrameKm = focus && focus.kind === 'city' && focusStatus
    ? computeCityFrameKm({ threatsIn: focusStatus.threatsIn, threatsNear: focusStatus.threatsNear })
    : null;

  let metaSource;
  if (!focusStatus) {
    metaSource = threats;
  } else if (cityFrameKm != null) {
    metaSource = [...focusStatus.threatsIn, ...focusStatus.threatsNear]
      .filter((t) => t.distanceKm <= cityFrameKm);
  } else {
    // Oblast view: its area-only tracks are on the map as a chip at the
    // oblast's middle, so they count. The city frame above leaves them out —
    // that chip is almost never inside a city frame.
    metaSource = [...focusStatus.threatsIn, ...focusStatus.threatsNear, ...(focusStatus.threatsArea ?? [])];
  }

  // Per-kind metadata for markers, legend and caption.
  const typeMeta = computeTypeMeta(metaSource);

  // Street tiles only for the city view — pointless at oblast/national zoom, and
  // it keeps tile traffic to the one view that benefits. null unless configured.
  const tiles = focus && focus.kind === 'city' ? resolveCityTiles() : null;

  // Marker silhouettes. Only the shape of an icon is used — the map fills it
  // with the threat class colour. The operator's file in icons/ replaces the
  // built-in drawing of its name; of two such files the .svg wins.
  // Re-read every render, so icons can be swapped live without a restart.
  // Ship only what is on the map (plus `unknown`) to keep the payload lean.
  const [builtIn, own] = await Promise.all([
    loadThreatIcons(BUILT_IN_ICONS_DIR),
    loadThreatIcons(undefined, { preferExt: '.svg' }),
  ]);
  const allIcons = { ...builtIn, ...own };
  const iconDataUrls = {};
  // Every kind on the map gets its icon and colour, also tracks just outside
  // the focus area that the legend doesn't count.
  const markerColors = {};
  // …and its name: the legend counts what is drawn, which can include a kind
  // the focus lists (typeMeta) don't.
  const classNames = {};
  for (const t of threats) {
    const cls = threatClass(t);
    const kind = threatKind(t);
    const color = THREAT_COLORS[cls] ?? THREAT_COLORS.unknown;
    // Under the class too: edge arrows know a target by its class alone.
    markerColors[cls] = color;
    markerColors[kind] = color;
    classNames[kind] ??= threatKindName(kind) ?? (t?.title || t?.name || kind);
  }
  for (const kind of new Set([...Object.keys(typeMeta), ...Object.keys(markerColors), 'unknown'])) {
    if (allIcons[kind]) iconDataUrls[kind] = allIcons[kind];
  }

  // The clock shows when the data was true, not when the picture was drawn
  // (the render clock over minute-old data read as "now"). Without a data
  // time — a caller that has none — it is the render time, as before.
  const dataTime = describeDataTime({ dataAt, dataAgeMs, missing, facts, now: now.getTime() });
  const clock = {
    time: dataTime.known ? dataTime.clock : dataTime.time,
    known: dataTime.known,
    lag: dataTime.lag,
    missing: dataTime.missing,
  };

  // Slim the payload (mapScene.js). Course, group size and the trail on
  // every view: the national map is where the user asks "what is where, and
  // where to". In focused mode every target also gets a text label.
  // One marker for a salvo on one city (salvo.js).
  const shown = joinSalvos(threats);
  const slimThreats = shown
    .filter((t) => !isAreaOnly(t) && !isNationwide(t))
    .map((t) => slimTarget(t, { focus: Boolean(focus), now: now.getTime() }));

  // Area-only tracks: one chip per oblast at the centroid the feed gives.
  const areaChips = buildAreaChips(threats);

  let focusView = null;
  if (focus && focus.kind === 'oblast') {
    focusView = { kind: 'oblast', key: focus.geoKey, name: focus.name };
  } else if (focus) {
    focusView = {
      kind: 'city', name: focus.name, lat: focus.lat, lon: focus.lon,
      radiusKm: focus.radiusKm ?? 60, frameKm: cityFrameKm ?? computeCityFrameKm({}),
    };
  }

  // City view: what the tight frame leaves out, for arrows on its edge.
  const offFrame = focusView && focusView.kind === 'city'
    ? offFrameTargets({ centre: focusView, frameKm: focusView.frameKm, threats: shown })
    : [];

  const payload = {
    ukraine, oblasts, raions,
    threats: slimThreats,
    alertedOblastKeys: oblastKeys,
    alertedRaionKeys: raionKeys,
    alertLevels: { oblast: oblastLevels, raion: raionLevels, known: levelsKnown },
    raionsOverAlert,
    areaChips,
    offFrame,
    // Counted in the national legend as in its caption; a region view counts
    // only what is on the picture.
    nationwide: focus ? [] : threats.filter(isNationwide).map((t) => ({ cls: threatClass(t), count: groupSize(t) })),
    alertsUnknown: alerts.unknown === true,
    localAlerts: (alerts.cities ?? []).length > 0,
    credit: DATA_CREDIT,
    typeMeta, iconDataUrls, markerColors, classNames,
    cities: CITY_LABELS,
    clock,
    courseMinutes: COURSE_AHEAD_MIN,
    helpers: PAGE_HELPERS,
    focusView,
    colors: MAP_COLORS,
    tiles,
  };
  return { payload, typeMeta, focusStatus, dataTime, tiles };
}

/**
 * @param {object} opts
 * @param {Array}  opts.threats  the snapshot's threats
 * @param {object} opts.alerts   { raions, oblasts, cities?, unknown? } — entries are
 *                               objects ({ key, name, oblast, … }) or strings
 * @param {object} [opts.geo]    Pre-loaded geo data (skips disk read when provided)
 * @param {object} [opts.focus]  Region descriptor from resolveRegion() — renders a
 *                               zoomed oblast/city view with per-threat labels
 * @param {number} [opts.dataAt]     When the data was true (ms), from the snapshot;
 *                               the clock on the map and in the caption shows this
 * @param {number} [opts.dataAgeMs]  How old the data was when fetched
 * @param {string[]} [opts.missing]  endpoints that did not answer; said on the map
 *                               and in the caption
 * @param {object[]} [opts.facts]    drone launches and ballistic alerts that are on,
 *                               said in the caption
 * @returns {Promise<{ buffer: Buffer, caption: string }>}
 */
export async function renderNeptunMap({
  threats = [], alerts = {}, geo, focus = null, captionExtra = '', dataAt, dataAgeMs, missing = [], facts = [],
} = {}) {
  const geoData = geo ?? (await getGeoData());
  const now = new Date();
  const { payload, typeMeta, focusStatus, dataTime, tiles } = await buildMapPayload({
    threats, alerts, geo: geoData, focus, dataAt, dataAgeMs, missing, facts, now,
  });

  const [browser, leaflet, fonts] = await Promise.all([getOrLaunchBrowser(), getLeafletAssets(), getMapFontCss()]);

  await acquireRenderSlot();
  let page;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: PAGE_W, height: PAGE_H, deviceScaleFactor: RENDER_SCALE });
    await page.setContent(buildSkeletonHtml({ ...leaflet, fonts }), { waitUntil: 'load', timeout: 20_000 });

    await page.evaluate(_renderOnPage, payload);

    // Tiles load over the network in headless Chromium, so allow more time; the
    // page caps its own wait, so this is only an upper bound.
    await page.waitForFunction(() => window.__mapReady === true, { timeout: tiles ? 12_000 : 5_000 });

    const buffer = await page.screenshot({ type: 'png', fullPage: false });
    const caption = focusStatus
      ? buildFocusCaption(focusStatus, now, { extra: captionExtra, data: dataTime })
      : buildCaption(computeTypeMeta(listedInCaption(threats, dataTime)), alerts, now, dataTime);

    return { buffer, caption };
  } finally {
    if (page) await page.close().catch(() => {});
    releaseRenderSlot();
  }
}

function buildCaption(typeMeta, alerts, date, data = null, maxActive = 3) {
  // Blocks joined by a blank line — one comma-joined blob of threat types was
  // the hard-to-scan part. One type per line reads at a glance.
  // Telegram HTML: the caption is only ever read there. `meta.name` can be a
  // title straight from the feed, so it is escaped.
  const blocks = [`🗺 ${b('Карта загроз України')}`];
  if (data?.missing) blocks.push(`⚠️ ${b(data.missing)}`);

  const types = Object.keys(typeMeta);
  if (types.length > 0) {
    const lines = [`⚠️ ${b('Загрози в небі')}`];
    for (const type of types) {
      const meta = typeMeta[type];
      lines.push(`• ${meta.emoji} ${esc(meta.name)} ×${meta.count}`);
    }
    blocks.push(lines.join('\n'));
  } else if (!data?.missing) {
    blocks.push(data?.active?.launches.length || ballisticsOpen(data?.active)
      ? 'Цілей у повітрі в даних зараз немає'
      : `✅ ${b('Активних загроз не виявлено')}`);
  }

  const active = activeLines(data?.active, { esc, b, i }, { max: maxActive });
  if (active.length) blocks.push(active.join('\n'));

  // One line per level, red first. Without any level in the feed it stays
  // the single "Тривога" line — no colour the feed didn't state.
  const { levelsKnown } = computeAlertLevels(alerts);
  const alertLines = [];
  for (const level of levelsKnown ? ['red', 'yellow'] : [null]) {
    const matches = (e) => level == null || entryAlertLevel(e).level === level;
    const oblastCount = (alerts.oblasts ?? []).filter(matches).length;
    const raionCount = (alerts.raions ?? []).filter(matches).length;
    if (!oblastCount && !raionCount) continue;
    const parts = [];
    if (oblastCount > 0) parts.push(`областей: ${oblastCount}`);
    if (raionCount > 0) parts.push(`районів: ${raionCount}`);
    const title = level ? `Тривога, ${ALERT_LEVEL_WORDS[level]}` : 'Тривога';
    alertLines.push(`${ALERT_LEVEL_EMOJI[level ?? 'red']} ${b(title)} — ${parts.join(', ')}`);
  }
  if (alerts.unknown === true) alertLines.push(`⚪ ${b('Стан тривоги невідомий')}`);
  if (alertLines.length) blocks.push(alertLines.join('\n'));

  blocks.push(footerLine(date, { esc, b, i }, data));

  const caption = blocks.join('\n\n');
  // Telegram refuses a photo caption over 1024 characters.
  return caption.length > 1000 && maxActive > 1 ? buildCaption(typeMeta, alerts, date, data, 1) : caption;
}
