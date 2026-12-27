/**
 * Renders preview PNGs without Telegram — for local verification of the map.
 *
 * Usage:
 *   node scripts/render-preview.js mock [out.png] [регіон]   — synthetic scenario
 *   node scripts/render-preview.js live [out.png] [регіон]   — current Kontur and alerts.in.ua data
 *                                 (needs KONTUR_API_KEY and ALERTS_IN_UA_TOKEN)
 *
 * Examples:
 *   node scripts/render-preview.js mock /tmp/kyiv.png "київ"
 *   node scripts/render-preview.js live /tmp/kharkiv.png "харківська область"
 *
 * To see the map's warnings about its own data (mock mode):
 *   PREVIEW_DATA_AGE_S=200 node scripts/render-preview.js mock /tmp/late.png
 *   PREVIEW_MISSING=ballistic-missiles PREVIEW_ALERTS=unknown node scripts/render-preview.js mock /tmp/missing.png
 */

import fs from 'fs/promises';
import { renderNeptunMap } from '../neptun/mapRenderer.js';
import { getGeoData } from '../neptun/fetchGeo.js';
import { createLiveSnapshot } from '../sources/liveSnapshot.js';
import { resolveRegion } from '../neptun/regionResolver.js';

const mode = process.argv[2] ?? 'mock';
const out = process.argv[3] ?? `/tmp/preview-${mode}.png`;
const regionArg = process.argv[4] ?? null;

const RED = { level: 'red', reasons: ['Ракетна загроза (червоний рівень)'] };
const YELLOW = { level: 'yellow', reasons: ['Дронова загроза (жовтий рівень)'] };

const MOCK = {
  threats: [
    { id: 'm1', type: 'uav',      title: 'Група БпЛА (5+)', count: 5, lat: 50.62, lon: 29.25, locality: 'Малин', region: 'Житомирська область', heading: 120 },
    { id: 'm2', type: 'uav',      title: 'БпЛА',           lat: 51.05, lon: 31.90, locality: 'Ніжин',    region: 'Чернігівська область', heading: 200 },
    { id: 'm3', type: 'fpv',      title: 'FPV-дрон',       lat: 49.95, lon: 36.45, locality: 'Чугуїв',   region: 'Харківська область' },
    { id: 'm4', type: 'missile',  title: 'Крилата ракета', lat: 48.55, lon: 31.95, locality: 'Новоукраїнка', region: 'Кіровоградська область', heading: 315 },
    { id: 'm5', type: 'ballistic', title: 'Балістика',     lat: 49.25, lon: 34.10, locality: 'Кобеляки', region: 'Полтавська область', heading: 290 },
    { id: 'm6', type: 'kab',      title: 'КАБ',            lat: 49.70, lon: 37.60, locality: 'Ізюм',     region: 'Харківська область', destination: true },
    { id: 'm7', type: 'recon',    title: 'Розвідник',      lat: 51.30, lon: 33.40, locality: 'Конотоп',  region: 'Сумська область' },
    { id: 'm8', type: 'mig31k',   title: 'МіГ-31К',        lat: 46.10, lon: 33.60 },
    { id: 'm9', type: 'shahed-x', title: 'Новий тип',      lat: 47.60, lon: 34.30 },
    // A jet drone: drawn as its own class (red), apart from Shaheds.
    { id: 'j1', type: 'uav', title: 'Реактивний БпЛА', lat: 50.70, lon: 33.20, locality: 'Ромни', region: 'Сумська область', heading: 235,
      trail: [{ lat: 51.15, lon: 34.10 }, { lat: 50.98, lon: 33.75 }, { lat: 50.84, lon: 33.47 }] },
    // One of each kind with a silhouette of its own.
    { id: 'v1', type: 'uav', subtype: 'molniya', title: 'БпЛА', lat: 47.55, lon: 35.90, locality: 'Оріхів', region: 'Запорізька область', heading: 20 },
    { id: 'v2', type: 'uav', subtype: 'lancet', title: 'Ланцет', lat: 46.75, lon: 33.10, locality: 'Берислав', region: 'Херсонська область', heading: 310 },
    { id: 'v3', type: 'uav', subtype: 'geran5', title: 'Реактивний БпЛА', lat: 49.55, lon: 25.60, locality: 'Тернопіль', region: 'Тернопільська область', heading: 275 },
    { id: 'v4', type: 'missile', subtype: 'banderol', title: 'Ракета', lat: 47.10, lon: 30.60, locality: 'Березівка', region: 'Одеська область', heading: 250 },
    { id: 'v5', type: 'missile', subtype: 'kh22', title: 'Ракета', lat: 50.95, lon: 26.00, locality: 'Сарни', region: 'Рівненська область', heading: 225 },
    // Quiet for a while (threatFreshness.js flags it): drawn faded, with its age.
    { id: 's1', type: 'missile',  title: 'Крилата ракета', lat: 50.20, lon: 27.20, locality: 'Шепетівка', region: 'Хмельницька область', heading: 60,
      stale: true, updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() },
    // Area-only: the sources named an oblast, nothing more — lat/lon is its
    // centroid. Must render as a "по області" chip, never as a marker.
    { id: 'a1', type: 'uav', title: 'БпЛА — по області', region: 'Дніпропетровська область', locality: 'Дніпропетровська область',
      lat: 48.27085836179639, lon: 34.78592104996836, heading: null, uncertaintyKm: 70, positionQuality: 'approx', areaOnly: true },
    { id: 'a2', type: 'missile', title: 'Ракета — по області', region: 'Дніпропетровська область', locality: 'Дніпропетровська область',
      lat: 48.27085836179639, lon: 34.78592104996836, heading: null, uncertaintyKm: 70, positionQuality: 'approx', areaOnly: true },
    // Where it is known only to within tens of kilometres: drawn with a
    // dashed circle of that radius around the icon.
    { id: 'u1', type: 'missile', title: 'Крилата ракета', lat: 48.95, lon: 29.40, locality: 'Гайсин', region: 'Вінницька область', heading: 350,
      uncertaintyKm: 35, positionQuality: 'approx' },
    // Approximate, with no margin given: the icon carries "≈".
    { id: 'q1', type: 'uav', title: 'БпЛА', lat: 46.95, lon: 31.99, locality: 'Миколаїв', region: 'Миколаївська область', positionQuality: 'approx' },
    // "Курсом на Вінницю": the point is where it is heading, not where it is —
    // a faint icon in a dashed ring, no course line.
    { id: 'd1', type: 'uav', title: 'БпЛА', lat: 49.23, lon: 28.47, locality: 'Вінниця', region: 'Вінницька область', destination: true },
    // Beyond a Kyiv city frame, to the north and to the east: arrows on its edge.
    { id: 'f1', type: 'uav', title: 'Група БпЛА', count: 3, lat: 51.12, lon: 30.65, locality: 'Славутич', region: 'Київська область', heading: 185 },
    { id: 'f2', type: 'missile', title: 'Крилата ракета', lat: 50.59, lon: 32.39, locality: 'Прилуки', region: 'Чернігівська область', heading: 265 },
    // A jet drone that has all but reached the place it was aimed at: no course.
    { id: 'j2', type: 'uav', title: 'Реактивний БпЛА', lat: 50.4615, lon: 29.8092, region: 'Київська область', heading: null,
      courseTo: { name: 'Макарів', lat: 50.4597, lon: 29.8092 }, trail: [{ lat: 50.4615, lon: 29.8092 }] },
    // One with the next place named.
    { id: 'j3', type: 'uav', title: 'БпЛА', lat: 49.95, lon: 36.05, region: 'Харківська область', heading: 250,
      courseTo: { name: 'Валки', lat: 49.84, lon: 35.62 } },
    // Kyiv-area scenario for region previews (with trails, as in the live feed):
    {
      id: 'k1', type: 'uav', title: 'БпЛА', lat: 50.5111, lon: 30.7909,
      locality: 'Бровари', region: 'Київська область', heading: 262,
      trail: [
        { lat: 50.545, lon: 31.05, t: '2026-07-18T18:20:00Z' },
        { lat: 50.532, lon: 30.95, t: '2026-07-18T18:24:00Z' },
        { lat: 50.520, lon: 30.87, t: '2026-07-18T18:28:00Z' },
      ],
    },
    {
      id: 'k2', type: 'missile', title: 'Крилата ракета', lat: 49.80, lon: 30.12,
      locality: 'Біла Церква', region: 'Київська область', heading: 20,
      trail: [
        { lat: 49.62, lon: 30.02, t: '2026-07-18T18:26:00Z' },
        { lat: 49.71, lon: 30.07, t: '2026-07-18T18:28:00Z' },
      ],
    },
  ],
  alerts: {
    // Sirens of single towns and hromadas: listed, never painted.
    cities: [
      { key: 'липецька', name: 'Липецька територіальна громада', oblast: 'Харківська область', since: '2026-07-18T14:01:00Z', place: 'hromada', ...RED },
    ],
    // Levels as alerts.in.ua sends them: red — missile / massive drone threat,
    // yellow — drone threat.
    oblasts: [
      { key: 'харківська', name: 'Харківська область', since: '2026-07-18T17:20:00Z', ...RED },
      { key: 'луганська',  name: 'Луганська область',  since: '2022-04-04T16:45:00Z', level: 'red' },
      { key: 'автономна республіка крим', name: 'АР Крим', since: '2022-12-10T22:22:00Z', level: 'red' },
      { key: 'м. київ',    name: 'м. Київ',            since: '2026-07-18T18:05:00Z', ...YELLOW },
      // A yellow oblast with a red district inside it (дніпровський, below):
      { key: 'дніпропетровська', name: 'Дніпропетровська область', since: '2026-07-18T18:02:00Z', ...YELLOW },
    ],
    raions: [
      { key: 'кременчуцький', name: 'Кременчуцький район', oblast: 'Полтавська область', since: '2026-07-18T18:10:00Z', ...RED },
      { key: 'одеський',      name: 'Одеський район',      oblast: 'Одеська область',    since: '2026-07-18T18:12:00Z', ...YELLOW },
      { key: 'сумський',      name: 'Сумський район',      oblast: 'Сумська область',    since: '2026-07-18T18:14:00Z', ...YELLOW },
      { key: 'дніпровський',  name: 'Дніпровський район',  oblast: 'Дніпропетровська область', since: '2026-07-18T18:16:00Z', ...RED },
      { key: 'львівський',    name: 'Львівський район',    oblast: 'Львівська область',  since: '2026-07-18T18:18:00Z', ...YELLOW },
      { key: 'чернігівський', name: 'Чернігівський район', oblast: 'Чернігівська область', since: '2026-07-18T18:20:00Z', ...YELLOW },
      // Kyiv oblast raions (for the region previews):
      { key: 'бориспільський', name: 'Бориспільський район', oblast: 'Київська область', since: '2026-07-18T18:06:00Z', ...YELLOW },
      { key: 'броварський',    name: 'Броварський район',    oblast: 'Київська область', since: '2026-07-18T18:07:00Z', ...RED },
      // In a fully-alerted oblast at the same level — must be suppressed:
      { key: 'харківський',   name: 'Харківський район',   oblast: 'Харківська область', since: '2026-07-18T17:20:00Z', ...RED },
    ],
  },
};

const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
const FACTS = [
  { id: 'l1', kind: 'uav_launch', at: minutesAgo(7), place: 'Орел', count: 3 },
  { id: 'l2', kind: 'uav_launch', at: minutesAgo(4), place: 'Брянськ', count: 1 },
  { id: 'b1', kind: 'ballistic_threat', at: minutesAgo(2), place: 'Крим', count: null },
  // The fact of the MiG-31K among the threats above.
  { id: 'm8', kind: 'mig31k_takeoff', at: minutesAgo(9), place: '', count: null },
].map((fact) => ({ since: fact.at, ...fact }));
const FACT_ENDPOINTS = { uav_launch: 'drone-launches', ballistic_threat: 'ballistic-alerts', mig31k_takeoff: 'ballistic-alerts' };

const ENDPOINT_TYPES = {
  drones: ['uav', 'fpv', 'recon'],
  'cruise-missiles': ['missile'],
  'guided-bombs': ['kab'],
  'ballistic-missiles': ['ballistic'],
};

const focus = regionArg ? resolveRegion(regionArg) : null;
if (regionArg && (!focus || focus.kind === 'country')) {
  console.error(`Не вдалося розпізнати регіон: "${regionArg}"`);
  process.exit(1);
}

/** One reading of each source. */
async function readLive() {
  const unset = ['KONTUR_API_KEY', 'ALERTS_IN_UA_TOKEN'].filter((name) => !process.env[name]?.trim());
  if (unset.length) {
    console.error(`Не задано: ${unset.join(', ')}`);
    process.exit(1);
  }
  const live = createLiveSnapshot({
    konturKey: process.env.KONTUR_API_KEY,
    alertsToken: process.env.ALERTS_IN_UA_TOKEN,
    getGeo: getGeoData,
  });
  live.start();
  try {
    return await live.get();
  } finally {
    live.stop();
  }
}

// The clock on the map is the time of the data. Live: the oldest answer in use.
// Mock: a few seconds ago, unless told otherwise.
let data;
if (mode === 'live') {
  data = await readLive();
} else {
  const ageMs = (Number(process.env.PREVIEW_DATA_AGE_S) || 8) * 1000;
  // PREVIEW_MISSING takes its targets off the picture, as the snapshot would.
  const missing = (process.env.PREVIEW_MISSING ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const gone = new Set(missing.flatMap((endpoint) => ENDPOINT_TYPES[endpoint] ?? []));
  data = {
    threats: MOCK.threats.filter((t) => !gone.has(t.type)),
    alerts: process.env.PREVIEW_ALERTS === 'unknown' ? { oblasts: [], raions: [], cities: [], unknown: true } : MOCK.alerts,
    facts: FACTS.filter((fact) => !missing.includes(FACT_ENDPOINTS[fact.kind])),
    missing,
    dataAt: Date.now() - ageMs,
    dataAgeMs: ageMs,
  };
}
const { buffer, caption } = await renderNeptunMap({ ...data, focus });
await fs.writeFile(out, buffer);
console.log('WROTE', out, `(${buffer.length} bytes)`);
if (focus) console.log('FOCUS', JSON.stringify(focus));
console.log('--- CAPTION ---');
console.log(caption);
process.exit(0); // the shared browser singleton would otherwise keep the process alive
