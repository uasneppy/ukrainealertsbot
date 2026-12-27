// The map, from the bot's inputs to what lands on the page.
//
// buildMapPayload turns threats/alerts/region into the page payload, and
// _renderOnPage draws it — in Chromium, which no test starts. Here the page
// function runs against a stand-in page (support/fakeMapPage.js), so every
// line of it executes and what it drew can be read back. See that file for
// what this does and does not prove.
import { describe, expect, it } from 'vitest';

import { buildMapPayload, _renderOnPage } from '../neptun/mapRenderer.js';
import { courseAhead, PAGE_HELPERS } from '../neptun/mapScene.js';
import { runMapPage } from './support/fakeMapPage.js';

const square = (key, w, s, e, n) => ({
  type: 'Feature',
  properties: { key },
  geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
});
const collection = (...features) => ({ type: 'FeatureCollection', features });
const geo = {
  ukraine: collection(square('україна', 22.1, 44.3, 40.2, 52.4)),
  oblasts: collection(
    square('київська', 29.3, 49.2, 32.2, 51.6),
    square('харківська', 34.9, 48.5, 38.1, 50.5),
    square('черкаська', 29.6, 48.4, 32.9, 49.2),
  ),
  raions: collection(square('ізюмський', 36.6, 48.8, 37.7, 49.5)),
};
const alerts = {
  oblasts: [{ key: 'харківська', name: 'Харківська область', oblast: 'Харківська область', level: 'red' }],
  raions: [],
};

const NOW = new Date('2026-12-18T00:14:17Z'); // 02:14:17 in Kyiv
const KYIV = { kind: 'city', name: 'Київ', lat: 50.45, lon: 30.52, radiusKm: 60 };

async function draw({ threats, focus = null, dataAt = NOW.getTime() - 6_000, tweak = null }) {
  const built = await buildMapPayload({
    threats, alerts, geo, focus, dataAt, dataAgeMs: NOW.getTime() - dataAt, now: NOW,
  });
  if (tweak) tweak(built.payload);
  const page = await runMapPage(_renderOnPage, built.payload);
  return { ...built, page };
}

const courseEnds = (page) => page.layers
  .filter((l) => l.kind === 'polyline' && l.args[1].dashArray === '5 4')
  .map((l) => l.args[0][1])
  .map((p) => [p.lat, p.lng ?? p.lon]);
const endDots = (page) => page.layers
  .filter((l) => l.kind === 'circleMarker' && l.args[1].radius < 5)
  .map((l) => [l.args[0].lat, l.args[0].lng]);
const sameSpot = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
const legendRow = (page, name) => (new RegExp(`<span>${name}</span><span class="n">(\\d+)</span>`).exec(page.html) || [])[1];
const legendTotal = (page) => (/<span>Загрози<\/span><span>(\d+)<\/span>/.exec(page.html) || [])[1];

describe('national map', () => {
  it('explains the group badge without claiming the targets are near each other', async () => {
    const { page } = await draw({ threats: [{ id: 'g', type: 'uav', title: 'БпЛА', lat: 50.6, lon: 31.2, count: 5 }] });
    expect(page.html).toMatch(/<span>Кілька цілей<\/span>/);
  });

  const threats = [
    { id: 'a', type: 'uav', title: 'БпЛА', lat: 50.6, lon: 31.2, heading: 250, count: 5, trail: [{ lat: 50.7, lon: 31.6 }] },
    { id: 'b', type: 'missile', title: 'Крилата ракета', lat: 49.0, lon: 33.0, heading: 300, uncertaintyKm: 40 },
    { id: 'c', type: 'uav', title: 'БпЛА', lat: 48.5, lon: 35.0, destination: true, locality: 'Дніпро' },
    { id: 'd', type: 'uav', title: 'БпЛА', lat: 47.9, lon: 33.4, positionQuality: 'approx' },
    { id: 'e', type: 'uav', title: 'БпЛА', areaOnly: true, lat: 48.8, lon: 31.2, region: 'Черкаська область', count: 2 },
    { id: 'f', type: 'kab', title: 'КАБ', lat: 60.0, lon: 30.0 }, // far outside the picture
  ];

  it('draws to the end and reports ready', async () => {
    const { page } = await draw({ threats });
    expect(page.ready).toBe(true);
    expect(page.all('tgt')).toHaveLength(4);
    expect(page.all('legend')).toHaveLength(1);
    expect(page.all('topbar')).toHaveLength(1);
  });

  it('paints the alerted oblast and no other', async () => {
    const { page } = await draw({ threats });
    const fills = page.layers.filter((l) => l.kind === 'geojson' && l.args[1]?.filter && l.features.length);
    expect(fills.flatMap((l) => l.features.map((f) => f.properties.key))).toEqual(['харківська']);
  });

  it('legend counts what is on the picture, not what is in the feed (D7)', async () => {
    const { page } = await draw({ threats });
    // 5 + 1 + 1 + 1 located and the 2 behind the area chip; the bomb far to
    // the north is not on the picture and is not in the legend.
    expect(legendTotal(page)).toBe('10');
    expect(legendRow(page, 'КАБ')).toBeUndefined();
    expect(page.html).not.toMatch(/КАБ/);
  });

  it('clock is the time of the data, and fresh data from the main source carries no warning (D1)', async () => {
    const { page } = await draw({ threats });
    expect(page.html).toMatch(/Дані на<\/span>02:14:11/);
    expect(page.html).not.toMatch(/data-badge/);
  });

  it('late data is said next to the clock (D1, D2)', async () => {
    const { page } = await draw({ threats, dataAt: NOW.getTime() - 200_000 });
    expect(page.html).toMatch(/Дані на<\/span>02:10:57/);
    expect(page.html).toMatch(/data-badge mono">затримка 3 хв/);
  });

  it('a course line to the 4-minute point ends in a dot; a direction stub has none (A14)', async () => {
    const { page } = await draw({ threats });
    const ends = courseEnds(page);
    expect(ends).toHaveLength(2);
    const missileTo = courseAhead(threats[1]);
    const droneTo = courseAhead(threats[0]);
    expect(ends.some((e) => sameSpot(e, missileTo))).toBe(true);
    // The drone's few kilometres hide under its own icon at this scale.
    expect(ends.some((e) => sameSpot(e, droneTo))).toBe(false);
    const dots = endDots(page);
    expect(dots).toHaveLength(1);
    expect(sameSpot(dots[0], missileTo)).toBe(true);
    expect(page.html).toMatch(/key-course ahead"><\/div><\/div><span>Де буде за ~4 хв/);
    expect(page.html).toMatch(/key-course"><\/div><\/div><span>Напрямок руху/);
  });

  it('draws the margin of error, the approximate mark and the destination ring, and explains each (D4, A8)', async () => {
    const { page } = await draw({ threats });
    expect(page.layers.filter((l) => l.kind === 'circle').map((l) => l.args[1].radius)).toEqual([40_000]);
    expect(page.html).toMatch(/Можлива похибка місця/);
    expect(page.html).toMatch(/tgt-q">≈/);
    expect(page.html).toMatch(/Місце приблизне/);
    expect(page.html).toMatch(/tgt-wrap tgt-dest/);
    expect(page.html).toMatch(/Куди прямує, не де є/);
  });

  it('explains nothing that is not on the picture', async () => {
    // A quadcopter has no nose to begin with, so an unknown course needs no key.
    const { page } = await draw({ threats: [{ id: 'x', type: 'fpv', title: 'FPV-дрон', lat: 50, lon: 31 }] });
    expect(page.html).not.toMatch(/Позначення/);
    expect(page.html).not.toMatch(/edge-arrow/);
  });

  it('an empty sky still draws', async () => {
    const { page } = await draw({ threats: [] });
    expect(page.ready).toBe(true);
    expect(legendTotal(page)).toBe('0');
    expect(page.html).toMatch(/Активних цілей не видно/);
  });
});

describe('kinds with a shape of their own', () => {
  const drone = { id: 'a', type: 'uav', title: 'БпЛА', lat: 50.6, lon: 31.2, heading: 250 };
  const lancet = { id: 'b', type: 'uav', subtype: 'lancet', title: 'Ланцет', lat: 48.9, lon: 33.0, heading: 300 };
  const masks = (page) => page.layers
    .filter((l) => l.kind === 'marker' && /tgt-sil/.test(l.args[1].icon.html))
    .map((l) => /;mask-image:url\(([^)]+)\)/.exec(l.args[1].icon.html)[1]);

  it('gets its own legend row and its own silhouette, turned along its course', async () => {
    const { page } = await draw({ threats: [drone, lancet] });
    expect(legendRow(page, 'БпЛА')).toBe('1');
    expect(legendRow(page, 'Ланцет')).toBe('1');
    expect(new Set(masks(page)).size).toBe(2);
    expect(page.html).toMatch(/rotate\(300deg\)/);
  });

  it('keeps its class colour on an edge arrow, with nothing else of that class in the frame', async () => {
    const { page } = await draw({ threats: [{ ...lancet, lat: 51.0, lon: 30.55 }], focus: KYIV });
    expect(page.html).toMatch(/class="edge-arrow" style="[^"]*--c:#ffb224/);
  });
});

describe('city frame', () => {
  const threats = [
    { id: 'a', type: 'uav', title: 'БпЛА', lat: 50.50, lon: 30.60, heading: 200, locality: 'Троєщина' },
    { id: 'b', type: 'uav', title: 'БпЛА', lat: 50.51, lon: 30.61, heading: 210, locality: 'Бровари' },
    // Just south of the two drones: its own label spot (under the icon) is
    // clear, theirs are not.
    { id: 'c', type: 'ballistic', title: 'Балістика', lat: 50.495, lon: 30.605, locality: 'Київ' },
    { id: 'far1', type: 'missile', title: 'Крилата ракета', lat: 51.0, lon: 30.55, heading: 180 }, // ~61 km north
    { id: 'far2', type: 'uav', title: 'БпЛА', lat: 51.05, lon: 30.60, count: 3 },                   // just behind it
    { id: 'far3', type: 'uav', title: 'БпЛА', lat: 49.9, lon: 30.5 },                               // ~61 km south
    { id: 'gone', type: 'uav', title: 'БпЛА', lat: 46.5, lon: 30.7 },                               // Odesa: not this city's business
  ];

  it('a target beyond the tight frame gets an arrow on the edge with the distance (D3)', async () => {
    const { page } = await draw({ threats, focus: KYIV });
    const arrows = page.all('edge-arrow').map((el) => el.text);
    // The missile and the three drones behind it share a direction: one
    // arrow, named for the missile, every object counted.
    expect(arrows.sort()).toEqual(['БпЛА · 61 км', 'Ракета та ще 3 · 61 км']);
    expect(legendRow(page, 'За межами кадру')).toBe('5');
  });

  it('arrows sit on the side their targets are on', async () => {
    const { page } = await draw({ threats, focus: KYIV });
    const centre = page.pointOf(KYIV.lat, KYIV.lon);
    const yOf = (label) => page.all('edge-arrow').find((el) => el.text.startsWith(label)).getBoundingClientRect().top;
    expect(yOf('Ракета')).toBeLessThan(centre.y - 100);   // north is up
    expect(yOf('БпЛА')).toBeGreaterThan(centre.y + 100);
  });

  it('legend counts the frame, and says how many are beyond it (D7)', async () => {
    const { page } = await draw({ threats, focus: KYIV });
    expect(legendTotal(page)).toBe('3');
    expect(page.all('tgt')).toHaveLength(3);
  });

  it('labels of targets drawn on top of each other are moved apart, the most dangerous one stays put (D5)', async () => {
    const { page } = await draw({ threats, focus: KYIV });
    const labels = page.all('tgt-label');
    expect(labels).toHaveLength(3);
    const boxes = labels.map((el) => el.getBoundingClientRect());
    const overlap = (p, q) => p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i], boxes[j])).toBe(false);
    }
    // …and none of them lies over a target's icon.
    for (const icon of page.all('tgt').map((el) => el.getBoundingClientRect())) {
      for (const box of boxes) expect(overlap(icon, box)).toBe(false);
    }
    const ballistic = labels.find((el) => /Балісти/.test(el.text));
    expect(ballistic.style.transform ?? '').toBe('');
  });

  it('without the moving-apart step the same labels do collide — the check above is not vacuous', async () => {
    const { page } = await draw({ threats, focus: KYIV, tweak: (p) => { const { nudgeLabels, ...rest } = p.helpers; p.helpers = rest; } });
    const boxes = page.all('tgt-label').map((el) => el.getBoundingClientRect());
    const overlap = (p, q) => p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
    expect(overlap(boxes[0], boxes[1]) || overlap(boxes[0], boxes[2]) || overlap(boxes[1], boxes[2])).toBe(true);
  });

  it('in a city frame a drone\'s line also runs to its 4-minute point', async () => {
    const { page } = await draw({ threats, focus: KYIV });
    const ends = courseEnds(page);
    expect(ends.some((e) => sameSpot(e, courseAhead(threats[0])))).toBe(true);
    expect(endDots(page)).toHaveLength(2);
    expect(page.html).not.toMatch(/Напрямок руху/);
  });
});

describe('oblast view', () => {
  const focus = { kind: 'oblast', geoKey: 'черкаська', name: 'Черкаська область' };
  const threats = [
    { id: 'a', type: 'uav', title: 'БпЛА', lat: 48.9, lon: 31.0, heading: 270, locality: 'Сміла' },
    { id: 'e', type: 'uav', title: 'БпЛА', areaOnly: true, lat: 48.8, lon: 31.2, region: 'Черкаська область', count: 4 },
  ];

  it('frames the oblast and counts its area-only targets with the chip that shows them (W2)', async () => {
    const { page } = await draw({ threats, focus });
    expect(page.ready).toBe(true);
    const chips = page.all('area-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0].text).toMatch(/×4/);
    expect(legendTotal(page)).toBe('5');
    expect(page.html).not.toMatch(/edge-arrow/);
  });
});

describe('the extras never cost the map', () => {
  const threats = [
    { id: 'a', type: 'uav', title: 'БпЛА', lat: 50.50, lon: 30.60, heading: 200, locality: 'Троєщина', uncertaintyKm: 15 },
    { id: 'b', type: 'uav', title: 'БпЛА', lat: 50.51, lon: 30.61, locality: 'Бровари' },
    { id: 'far', type: 'missile', title: 'Крилата ракета', lat: 51.0, lon: 30.55 },
  ];

  it('helpers that throw: targets, legend and clock are still drawn', async () => {
    const broken = 'function () { throw new Error("boom"); }';
    const { page } = await draw({
      threats, focus: KYIV,
      tweak: (p) => { p.helpers = Object.fromEntries(Object.keys(PAGE_HELPERS).map((k) => [k, broken])); },
    });
    expect(page.ready).toBe(true);
    expect(page.all('tgt')).toHaveLength(2);
    expect(legendTotal(page)).toBe('2'); // falls back to the region's lists
    expect(page.html).toMatch(/Дані на/);
    expect(page.html).not.toMatch(/edge-arrow/);
  });

  it('helpers that are not even code: same', async () => {
    const { page } = await draw({
      threats, focus: KYIV,
      tweak: (p) => { p.helpers = Object.fromEntries(Object.keys(PAGE_HELPERS).map((k) => [k, 'not javascript ('])); },
    });
    expect(page.ready).toBe(true);
    expect(page.all('tgt')).toHaveLength(2);
  });

  it('a payload from before these fields existed still draws', async () => {
    const { page } = await draw({
      threats, focus: KYIV,
      tweak: (p) => { delete p.helpers; delete p.offFrame; delete p.classNames; delete p.courseMinutes; p.clock = '02:14'; },
    });
    expect(page.ready).toBe(true);
    expect(page.html).toMatch(/<div class="clock">02:14/);
    expect(page.all('tgt')).toHaveLength(2);
  });
});

describe('edge chips stay whole inside the picture', () => {
  // A long name on the west edge, where the chip is centred 78 px in, with
  // others on the remaining sides and the missing-data note up.
  const threats = [
    { id: 'w', type: 'uav', title: 'Реактивний БпЛА', lat: 50.45, lon: 29.8, heading: 90 },
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ id: `w${n}`, type: 'uav', title: 'БпЛА', lat: 50.45, lon: 29.8 - n / 1000, heading: 90 })),
    { id: 'e', type: 'uav', title: 'Реактивний БпЛА', lat: 50.55, lon: 31.3, heading: 270 },
    { id: 'n', type: 'missile', title: 'Крилата ракета', lat: 51.3, lon: 30.9, heading: 180 },
    { id: 's', type: 'missile', title: 'Крилата ракета', lat: 49.4, lon: 30.52, heading: 0 },
  ];
  const overlap = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

  it('clear of the legend, the bars and the missing note, whatever the text', async () => {
    const built = await buildMapPayload({
      threats, alerts, geo, focus: KYIV, dataAt: NOW.getTime(), dataAgeMs: 0, missing: ['ballistic-missiles'], now: NOW,
    });
    const page = await runMapPage(_renderOnPage, built.payload);
    const chips = page.all('edge-arrow');
    expect(chips.map((c) => c.text).join(' | ')).toContain('та ще 6');
    const blocks = ['legend', 'topbar', 'footer', 'data-missing'].map((cls) => page.all(cls)[0].getBoundingClientRect());
    for (const chip of chips) {
      const box = chip.getBoundingClientRect();
      expect(box.left, chip.text).toBeGreaterThanOrEqual(0);
      expect(box.right, chip.text).toBeLessThanOrEqual(1280);
      for (const block of blocks) expect(overlap(box, block), chip.text).toBe(false);
    }
    // Moving a chip does not turn its arrow.
    expect(page.html).toMatch(/--r:27\ddeg/);
  });
});

// Kontur lists every missile of a salvo apart, all on the one point they are
// aimed at: seven markers, one on another, and five labels stacked under them.
describe('a salvo on one city', () => {
  const salvo = Array.from({ length: 8 }, (_, n) => ({
    id: `m${n}`, type: 'ballistic', title: 'Балістика', destination: true, heading: null,
    ...(n === 5 ? { lat: 49.7968, lon: 30.1311, locality: 'Біла Церква' } : { lat: 50.4501, lon: 30.5234, locality: 'Київ' }),
    updatedAt: new Date(NOW.getTime() - n * 5_000).toISOString(),
  }));

  it('is one marker with «×7» on the national map, and the legend still says eight', async () => {
    const { page } = await draw({ threats: salvo });

    expect(page.all('tgt')).toHaveLength(2);
    expect(page.all('tgt-n').map((el) => el.text)).toEqual(['×7']);
    expect(legendTotal(page)).toBe('8');
    expect(legendRow(page, 'Балістика')).toBe('8');
  });

  it('is one label in the city view, and the arrow at the edge claims no kilometres', async () => {
    const { page } = await draw({ threats: salvo, focus: KYIV });

    expect(page.all('tgt')).toHaveLength(1);
    expect(page.all('tgt-label').map((el) => el.text)).toEqual(['Балістика ×7 · курсом на Київ']);
    expect(page.all('edge-arrow').map((el) => el.text)).toEqual(['Балістика · курсом на Біла Церква']);
    expect(legendTotal(page)).toBe('7');
    expect(legendRow(page, 'За межами кадру')).toBe('1');
  });

  it('an arrow shared with a target that has a position gives that target\'s distance only', async () => {
    // The drone is farther out than the point the missile is aimed at.
    const drone = { id: 'd', type: 'uav', title: 'БпЛА', lat: 49.55, lon: 30.05 };
    const { page } = await draw({ threats: [salvo[5], drone], focus: KYIV });

    expect(page.all('edge-arrow').map((el) => el.text)).toEqual(['Балістика · курсом на Біла Церква, та ще 1']);
  });

  it('an arrow named for a target with a position gives a distance, though an aimed one is nearer', async () => {
    const bomb = { ...salvo[5], id: 'k', type: 'kab', title: 'КАБ' };
    const missile = { id: 'r', type: 'missile', title: 'Крилата ракета', lat: 49.55, lon: 30.05 };
    const { page } = await draw({ threats: [bomb, missile], focus: KYIV });

    expect(page.all('edge-arrow').map((el) => el.text)).toEqual(['Ракета та ще 1 · 106 км']);
  });
});

describe('street tiles', () => {
  // With detectRetina, Leaflet asks a zoom deeper at RENDER_SCALE 2 and draws
  // it at half size; `{r}` in the URL is what makes them sharp.
  it('are asked for at the map’s own zoom', async () => {
    const { page } = await draw({
      threats: [], focus: KYIV,
      tweak: (payload) => { payload.tiles = { url: 'https://tiles.example/{z}/{x}/{y}{r}.png', maxZoom: 19 }; },
    });
    const [layer] = page.layers.filter((l) => l.kind === 'tile');
    expect(layer.args[0]).toContain('{r}');
    expect(layer.args[1]).not.toHaveProperty('detectRetina');
  });
});

describe('launches and alerts on the way to the caption', () => {
  it('are in the data time the payload is built with', async () => {
    const facts = [{ id: 'b1', kind: 'ballistic_threat', at: NOW.toISOString(), since: NOW.toISOString(), place: 'Крим', count: null }];
    const { dataTime } = await buildMapPayload({ threats: [], alerts, geo, dataAt: NOW.getTime(), dataAgeMs: 0, facts, now: NOW });
    expect(dataTime.active.alerts).toEqual([{ place: 'Крим', time: '02:14' }]);
  });
});
