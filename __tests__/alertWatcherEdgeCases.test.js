/**
 * The edge cases from the December 2026 review of the warning logic. Each
 * test is one way a person under attack was left without a warning, or with a
 * misleading one.
 */
import { describe, it, expect, vi } from 'vitest';

import {
  createAlertWatcher,
  formatAlertNotification,
  formatThreatNotification,
  formatDroneNotification,
  formatDataNotification,
} from '../neptun/alertWatcher.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const KYIV = resolveRegion('київ');
const KYIV_OBLAST = resolveRegion('київська область');
const NO_ALERTS = { oblasts: [], raions: [] };
// A square standing in for Київська область.
const GEO = {
  oblasts: { type: 'FeatureCollection', features: [{
    type: 'Feature',
    properties: { key: 'київська' },
    geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
  }] },
  raions: { type: 'FeatureCollection', features: [] },
};

const T0 = Date.parse('2026-12-17T20:00:00Z');
const missile = (id, lat, lon, extra = {}) => ({ id, type: 'missile', title: 'Ракета', lat, lon, ...extra });
const drone = (id, lat, lon, extra = {}) => ({ id, type: 'uav', title: 'БпЛА', lat, lon, ...extra });
const kab = (id, extra = {}) => ({
  id, type: 'kab', title: 'КАБ — по області', region: 'Київська область', locality: 'Київська область',
  lat: 50.4, lon: 30.5, heading: null, count: 1, areaOnly: true, ...extra,
});

function make({ region = KYIV, ...options } = {}) {
  const notify = vi.fn();
  const live = vi.fn();
  let clock = T0;
  const box = { snapshot: { threats: [], alerts: NO_ALERTS }, regions: [{ region, chatIds: ['1'] }] };
  const watcher = createAlertWatcher({
    getSnapshot: () => box.snapshot,
    getGeo: async () => GEO,
    notify,
    onLive: live,
    listRegions: () => box.regions,
    confirmOffMs: 30_000,
    now: () => clock,
    ...options,
  });
  const set = (threats, alerts = NO_ALERTS) => { box.snapshot = { threats, alerts }; };
  return { watcher, notify, live, box, set, advance: (ms) => { clock += ms; }, now: () => clock };
}
const kinds = (result, kind) => result.announced.filter((a) => a.kind === kind);
const iso = (ms) => new Date(ms).toISOString();

describe('A4 — targets that used to slip through the tracking', () => {
  it('announces a target first seen stale once a source updates it again (W5)', async () => {
    const { watcher, set, advance } = make();
    await watcher.tick();

    set([missile('m1', 50.45, 30.523, { stale: true })]);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);

    advance(8_000);
    set([missile('m1', 50.45, 30.523)]); // live again: it was never announced
    const events = kinds(await watcher.tick(), 'threat');
    expect(events).toHaveLength(1);
    expect(events[0].events[0].stage).toBe('in');

    advance(8_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);
  });

  it('tells about the KABs it held back when the quiet window ends, without waiting for another one (W6)', async () => {
    const { watcher, set, advance } = make({ region: KYIV_OBLAST });
    await watcher.tick();

    set([kab('k1')]);
    advance(5_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);

    set([kab('k1'), kab('k2')]);
    advance(60_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0); // held

    // The series ends here: no third bomb ever comes.
    set([]);
    advance(10 * 60_000);
    const flushed = kinds(await watcher.tick(), 'threat');
    expect(flushed).toHaveLength(1);
    expect(flushed[0].events).toHaveLength(0);
    expect(flushed[0].heldKab).toBe(1);
    expect(stripHtml(formatThreatNotification(flushed[0]))).toContain('1 КАБ');

    advance(8_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0); // said once
  });

  it('never holds back a new KAB that is already located over the oblast (W6)', async () => {
    const { watcher, set, advance } = make({ region: KYIV_OBLAST });
    await watcher.tick();

    set([kab('k1')]);
    advance(5_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);

    set([kab('k1'), kab('k2', { areaOnly: false, locality: 'Обухів' })]);
    advance(60_000);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events).toHaveLength(1);
    expect(events[0].events.map((e) => e.threat.id)).toEqual(['k2']);
    expect(events[0].events[0].stage).toBe('in');
  });
});

describe('A8 — "heading for" is not "overhead"', () => {
  it('announces a destination point as its own stage, and the arrival as another (W2)', async () => {
    const { watcher, set, advance } = make();
    await watcher.tick();

    set([missile('m1', 50.2, 30.6, { destination: true, locality: 'Обухів', heading: 0 })]);
    const first = kinds(await watcher.tick(), 'threat');
    expect(first[0].events[0].stage).toBe('dest');
    const text = stripHtml(formatThreatNotification(first[0]));
    expect(text).toContain('курсом на Обухів');
    expect(text).not.toContain('🚨'); // inbound, not overhead

    advance(8_000);
    set([missile('m1', 50.2, 30.6, { locality: 'Обухів', heading: 0 })]); // now a real position
    const second = kinds(await watcher.tick(), 'threat');
    expect(second[0].events[0].stage).toBe('in');
    expect(stripHtml(formatThreatNotification(second[0]))).toContain('над Обухів');
  });
});

describe('A1 — time to arrival, not kilometres', () => {
  it('warns about a cruise missile on course while it is still beyond the distance threshold (W3)', async () => {
    const { watcher, set } = make();
    await watcher.tick();

    // ~190 km south, heading for the city: ~125 km to the "in" circle (~9 min,
    // which is why it is warned about now) and ~14 min to the city itself,
    // which is what people are told.
    set([missile('m1', 48.74, 30.523, { heading: 0 })]);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events).toHaveLength(1);
    expect(events[0].events[0]).toMatchObject({ stage: 'near', tier: 'standard' });
    expect(events[0].events[0].etaMin).toBeGreaterThan(13);
    expect(events[0].events[0].etaMin).toBeLessThan(16);
    expect(stripHtml(formatThreatNotification(events[0]))).toMatch(/≈ \d+ хв/u);
  });

  it('does not warn about a far missile whose course passes the city by', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([missile('m1', 48.74, 30.523, { heading: 90 })]);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);
  });

  it('offers a longer lead only to chats that asked for the maximum', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    // ~290 km south on course: ~17 min out — past the standard 12, inside twice that.
    set([missile('m1', 47.84, 30.523, { heading: 0 })]);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events[0].events[0]).toMatchObject({ stage: 'far', tier: 'max' });
  });

  it('announces a ballistic missile on a course for the city in a much wider radius', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    // ~300 km east, flying west: at its speed that is about three minutes.
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', lat: 50.45, lon: 34.75, heading: 270 }]);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events[0].events[0]).toMatchObject({ stage: 'near', tier: 'calm' });
  });

  // 18 December 2026: «Балістика — Київ, наближається: ~395 км на південний
  // схід · Високопілля». The marker had no course at all. A missile over
  // Херсонщина with nothing saying where it is going is not a threat to Київ,
  // and telling the city it «наближається» was simply untrue.
  it('does not announce a ballistic marker with no course 395 km away', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', locality: 'Високопілля', lat: 47.5, lon: 33.5 }]);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);
  });

  it('still announces a ballistic marker with no course when it is close enough to matter', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    // ~150 km north-east: a minute of flight, and nothing rules the city out.
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', lat: 51.4, lon: 32.0 }]);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events[0].events[0]).toMatchObject({ stage: 'near', tier: 'calm' });
  });

  it('does not say «наближається» about a target whose course nobody knows', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', lat: 51.4, lon: 32.0 }]);
    const [event] = kinds(await watcher.tick(), 'threat');
    const text = stripHtml(formatThreatNotification(event));
    expect(text).not.toContain('наближається');
    expect(text).toContain('курс невідомий');
  });

  it('keeps «наближається» for a target that is known to be coming', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', lat: 50.45, lon: 34.75, heading: 270 }]);
    const [event] = kinds(await watcher.tick(), 'threat');
    expect(stripHtml(formatThreatNotification(event))).toContain('наближається');
  });

  // The new wording is for ballistics, whose radius is wide enough for the
  // claim to be false. A cruise missile or a KAB is only announced close by,
  // and its messages stay exactly as they were.
  it('leaves the wording of other targets alone', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    // Чернігівщина, about 100 km out, no course in the feed.
    set([{ id: 'm1', type: 'missile', title: 'Ракета', lat: 51.2, lon: 31.5 }]);
    const [event] = kinds(await watcher.tick(), 'threat');
    const text = stripHtml(formatThreatNotification(event));
    expect(text).toContain('наближається');
    expect(text).not.toContain('курс невідомий');
  });

  it('lets the operator widen or narrow the no-course radius', async () => {
    const far = { id: 'b1', type: 'ballistic', title: 'Балістика', lat: 47.5, lon: 33.5 };
    const wide = make({ ballisticNoCourseKm: 400 });
    await wide.watcher.tick();
    wide.set([far]);
    expect(kinds(await wide.watcher.tick(), 'threat')).toHaveLength(1);

    // ~191 km north-east: inside the default 200, outside a radius of 185.
    const near = { id: 'b2', type: 'ballistic', title: 'Балістика', lat: 51.85, lon: 32.1 };
    const usual = make();
    await usual.watcher.tick();
    usual.set([near]);
    expect(kinds(await usual.watcher.tick(), 'threat')).toHaveLength(1);
    const narrow = make({ ballisticNoCourseKm: 185 });
    await narrow.watcher.tick();
    narrow.set([near]);
    expect(kinds(await narrow.watcher.tick(), 'threat')).toHaveLength(0);
  });

  it('does not announce a ballistic missile flying away', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([{ id: 'b1', type: 'ballistic', title: 'Балістика', lat: 50.45, lon: 34.75, heading: 90 }]);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);
  });

  it('sees a missile 110 km from an oblast border — the nearby list used to stop at 90 (W3)', async () => {
    const { watcher, set } = make({ region: KYIV_OBLAST });
    await watcher.tick();
    // 110 km south of the square's southern edge, heading north.
    set([missile('m1', 48.51, 30.75, { heading: 0 })]);
    const events = kinds(await watcher.tick(), 'threat');
    expect(events).toHaveLength(1);
    expect(events[0].events[0].stage).toBe('near');
  });

  // «по області» is in the region by definition — only where is unknown.
  it('marks a KAB over the oblast with no position as calm: it is in the region', async () => {
    const { watcher, set } = make({ region: KYIV_OBLAST });
    await watcher.tick();
    set([kab('k1')]);
    expect(kinds(await watcher.tick(), 'threat')[0].events[0]).toMatchObject({ stage: 'area', tier: 'calm' });
  });

  it('marks the tier of what is already in the region as calm', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([missile('m1', 50.45, 30.523)]);
    expect(kinds(await watcher.tick(), 'threat')[0].events[0]).toMatchObject({ stage: 'in', tier: 'calm' });
  });
});

describe('A10 — where the target probably is by now', () => {
  it('warns earlier when the last report is old enough for the target to have closed in', async () => {
    const { watcher, set, now } = make();
    await watcher.tick();
    // ~245 km south on course: ~13.5 min by the report — just past the threshold.
    const at = (ageMs) => missile('m1', 48.25, 30.523, { heading: 0, updatedAt: iso(now() - ageMs) });

    set([at(5_000)]);
    expect(kinds(await watcher.tick(), 'threat').flatMap((e) => e.events).filter((e) => e.stage === 'near')).toHaveLength(0);
  });

  it('…and says the time is an estimate', async () => {
    const { watcher, set, now } = make();
    await watcher.tick();
    // The same report, now 100 s old: ~22 km closer by now.
    set([missile('m1', 48.25, 30.523, { heading: 0, updatedAt: iso(now() - 100_000) })]);
    const near = kinds(await watcher.tick(), 'threat').flatMap((e) => e.events).filter((e) => e.stage === 'near');
    expect(near).toHaveLength(1);
    expect(near[0].estimated).toBe(true);
    expect(stripHtml(formatThreatNotification({ region: KYIV, events: near }))).toContain('оцінка');
  });
});

describe('A2 — drone warnings for chats that asked for them', () => {
  it('reports a drone close to the city as its own kind of event (W1)', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([drone('d1', 50.55, 30.523, { heading: 180, locality: 'Вишгород' })]); // ~11 km north
    const result = await watcher.tick();
    expect(kinds(result, 'threat')).toHaveLength(0);
    const drones = kinds(result, 'drones');
    expect(drones).toHaveLength(1);
    expect(drones[0].events[0].stage).toBe('in');
    expect(stripHtml(formatDroneNotification(drones[0]))).toContain('БпЛА');
  });

  it('reports a drone minutes away on course, and ignores a distant one', async () => {
    const { watcher, set } = make();
    await watcher.tick();
    set([
      drone('close', 50.045, 30.523, { heading: 0 }), // ~45 km south: ~7 min to the 25 km ring
      drone('far', 49.55, 30.523, { heading: 0 }),    // ~100 km south: ~26 min
      drone('away', 50.1, 30.523, { heading: 180 }),  // ~39 km south, leaving
    ]);
    const drones = kinds(await watcher.tick(), 'drones');
    expect(drones).toHaveLength(1);
    expect(drones[0].events.map((e) => e.threat.id)).toEqual(['close']);
    expect(drones[0].events[0].stage).toBe('near');
  });

  it('batches drones into one message per quiet window and flushes the rest on a timer', async () => {
    const { watcher, set, advance } = make({ droneQuietMs: 180_000 });
    await watcher.tick();
    set([drone('d1', 50.55, 30.523)]);
    expect(kinds(await watcher.tick(), 'drones')).toHaveLength(1);

    advance(30_000);
    set([drone('d1', 50.55, 30.523), drone('d2', 50.5, 30.6), drone('d3', 50.4, 30.4)]);
    expect(kinds(await watcher.tick(), 'drones')).toHaveLength(0); // held

    advance(160_000);
    const flushed = kinds(await watcher.tick(), 'drones');
    expect(flushed).toHaveLength(1);
    expect(flushed[0].events.map((e) => e.threat.id).sort()).toEqual(['d2', 'd3']);

    advance(8_000);
    expect(kinds(await watcher.tick(), 'drones')).toHaveLength(0);
  });

  it('seeds silently and ignores stale drones', async () => {
    const { watcher, set, advance } = make();
    set([drone('d1', 50.55, 30.523)]);
    expect(kinds(await watcher.tick(), 'drones')).toHaveLength(0);
    advance(8_000);
    set([drone('d1', 50.55, 30.523), drone('d2', 50.5, 30.6, { stale: true })]);
    expect(kinds(await watcher.tick(), 'drones')).toHaveLength(0);
  });

  it('reports a drone inside an oblast', async () => {
    const { watcher, set } = make({ region: KYIV_OBLAST });
    await watcher.tick();
    set([drone('d1', 50.2, 30.8)]);
    expect(kinds(await watcher.tick(), 'drones')[0].events[0].stage).toBe('in');
  });
});

describe('A7 — silence is not calm', () => {
  const alerted = { oblasts: [{ key: 'м. київ', name: 'м. Київ', since: iso(T0 - 600_000), level: 'red' }], raions: [] };

  it('says so once when the data has been gone for a while during an alert, and again when it is back (W13)', async () => {
    const { watcher, box, set, advance } = make({ dataLostMs: 45_000 });
    set([], alerted);
    await watcher.tick(); // seed: alert running

    box.snapshot = null;
    advance(8_000);
    expect((await watcher.tick()).announced).toHaveLength(0); // a short gap is not news
    advance(50_000);
    const lost = kinds(await watcher.tick(), 'data');
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ state: 'lost' });
    expect(lost[0].regions.map((r) => r.region.cacheKey)).toEqual([KYIV.cacheKey]);
    expect(stripHtml(formatDataNotification({ state: 'lost', regions: [KYIV] }))).toContain('офіційн');

    advance(8_000);
    expect((await watcher.tick()).announced).toHaveLength(0); // once

    set([], alerted);
    advance(8_000);
    const back = kinds(await watcher.tick(), 'data');
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ state: 'restored' });

    advance(8_000);
    expect((await watcher.tick()).announced).toHaveLength(0);
  });

  it('stays quiet when nothing was going on in the region', async () => {
    const { watcher, box, advance } = make({ dataLostMs: 45_000 });
    await watcher.tick();
    box.snapshot = null;
    advance(8_000);
    await watcher.tick();
    advance(120_000);
    expect((await watcher.tick()).announced).toHaveLength(0);
  });

  it('speaks up for a region with a tracked target and no alert', async () => {
    const { watcher, box, set, advance } = make({ dataLostMs: 45_000 });
    await watcher.tick();
    set([missile('m1', 50.45, 30.523)]);
    advance(8_000);
    await watcher.tick();
    box.snapshot = null;
    advance(8_000);
    await watcher.tick();
    advance(50_000);
    expect(kinds(await watcher.tick(), 'data')).toHaveLength(1);
  });
});

describe('A11 — an all-clear that knows what is still in the air', () => {
  const alerted = { oblasts: [{ key: 'м. київ', name: 'м. Київ', since: iso(T0 - 600_000), level: 'red' }], raions: [] };

  it('waits longer and names what is still around when targets remain (N7)', async () => {
    const { watcher, set, advance } = make({ confirmOffMs: 30_000, confirmOffThreatMs: 90_000 });
    set([missile('m1', 50.45, 30.523)], alerted);
    await watcher.tick();

    set([missile('m1', 50.45, 30.523)]); // alert lifted, the missile still listed
    advance(8_000);
    await watcher.tick();
    advance(35_000);
    expect(kinds(await watcher.tick(), 'alert')).toHaveLength(0); // past 30 s, but a target is overhead

    advance(60_000);
    const off = kinds(await watcher.tick(), 'alert');
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ active: false, remaining: { inRegion: 1, near: 0 } });
    const text = stripHtml(formatAlertNotification(off[0]));
    expect(text).toContain('Відбій тривоги');
    expect(text).toContain('ще 1 ціль');
  });

  it('keeps the usual hold and the single line when the sky is empty', async () => {
    const { watcher, set, advance } = make({ confirmOffMs: 30_000, confirmOffThreatMs: 90_000 });
    set([], alerted);
    await watcher.tick();
    set([]);
    advance(8_000);
    await watcher.tick();
    advance(31_000);
    const off = kinds(await watcher.tick(), 'alert');
    expect(off).toHaveLength(1);
    expect(stripHtml(formatAlertNotification(off[0]))).toBe('🟢 Відбій тривоги — Київ');
  });
});

describe('A9 — one target under two ids', () => {
  const run = async (options) => {
    const { watcher, set, advance } = make(options);
    await watcher.tick();
    set([missile('m1', 49.546, 30.523, { heading: 0 })]);
    const first = kinds(await watcher.tick(), 'threat');
    advance(16_000);
    // The feed re-issues the track under a new id, a few kilometres further on.
    set([missile('m2', 49.58, 30.523, { heading: 0 })]);
    const second = kinds(await watcher.tick(), 'threat');
    return { first, second };
  };

  it('is announced twice by default — a wrong merge could swallow a real second missile', async () => {
    const { first, second } = await run({});
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  });

  it('is recognised as the same target when linking is switched on', async () => {
    const { first, second } = await run({ trackLinking: true });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });
});

describe('A12 — the state of what was announced, for a message kept up to date', () => {
  it('reports each announced target as active, then gone from the data', async () => {
    const { watcher, live, set, advance } = make({ liveGoneMs: 45_000 });
    await watcher.tick();
    set([missile('m1', 49.546, 30.523, { heading: 0 })]);
    await watcher.tick();
    expect(live).toHaveBeenCalled();
    let board = live.mock.calls.at(-1)[0];
    expect(board.region.cacheKey).toBe(KYIV.cacheKey);
    expect(board.targets).toHaveLength(1);
    expect(board.targets[0]).toMatchObject({ id: 'm1', state: 'active', stage: 'near' });

    set([]);
    advance(20_000);
    await watcher.tick();
    board = live.mock.calls.at(-1)[0];
    expect(board.targets[0].state).toBe('active'); // one missed read is not "gone"

    advance(40_000);
    await watcher.tick();
    board = live.mock.calls.at(-1)[0];
    expect(board.targets[0].state).toBe('gone');
  });

  it('says a target has passed once it is outside and flying away', async () => {
    const { watcher, live, set, advance } = make();
    await watcher.tick();
    set([missile('m1', 49.546, 30.523, { heading: 0 })]);
    await watcher.tick();
    advance(8_000);
    set([missile('m1', 51.4, 30.523, { heading: 0 })]); // ~105 km north now, still heading north
    await watcher.tick();
    expect(live.mock.calls.at(-1)[0].targets[0].state).toBe('passed');
  });

  it('does not put targets nobody was told about on the board', async () => {
    const { watcher, live, set } = make();
    set([missile('m1', 49.546, 30.523, { heading: 0 })]);
    await watcher.tick(); // seeded silently
    expect(live).not.toHaveBeenCalled();
  });
});
