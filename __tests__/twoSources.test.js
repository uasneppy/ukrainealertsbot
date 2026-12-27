/**
 * Targets and sirens come from two sources that fail on their own. What a chat
 * is told has to say which of them the bot can still see, and an empty list
 * from a missing one is never news.
 */
import { describe, it, expect, vi } from 'vitest';

import {
  createAlertWatcher,
  formatAlertNotification,
  formatThreatNotification,
  formatDroneNotification,
  formatDataNotification,
  DEFAULT_LIVE_ALERT_TYPES,
} from '../neptun/alertWatcher.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { buildRegionStatus } from '../neptun/regionContext.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const KYIV = resolveRegion('київ');
const KYIV_OBLAST = resolveRegion('київська область');
const GEO = {
  oblasts: { type: 'FeatureCollection', features: [{
    type: 'Feature',
    properties: { key: 'київська' },
    geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
  }] },
  raions: { type: 'FeatureCollection', features: [] },
};
const T0 = Date.parse('2026-12-27T20:00:00Z');
const MIN = 60_000;

const QUIET = { oblasts: [], raions: [], unknown: false };
const ON = { oblasts: [{ key: 'м. київ', name: 'м. Київ', level: 'red', since: '2026-12-27T19:50:00Z' }], raions: [], unknown: false };
const UNKNOWN = { oblasts: [], raions: [], unknown: true };

const missile = (id, extra = {}) => ({ id, type: 'missile', title: 'Ракета', endpoint: 'cruise-missiles', lat: 50.45, lon: 30.523, ...extra });
const kab = (id, extra = {}) => ({ id, type: 'kab', title: 'КАБ', endpoint: 'guided-bombs', lat: 50.4, lon: 30.6, destination: true, locality: 'Бориспіль', ...extra });
const drone = (id, extra = {}) => ({ id, type: 'uav', title: 'БпЛА', endpoint: 'drones', lat: 50.5, lon: 30.523, ...extra });
const ballistic = (id, extra = {}) => ({ id, type: 'ballistic', title: 'Балістика', endpoint: 'ballistic-missiles', lat: 50.45, lon: 30.523, destination: true, locality: 'Київ', ...extra });

function make({ region = KYIV, ...options } = {}) {
  const notify = vi.fn();
  const live = vi.fn();
  const record = vi.fn();
  let clock = T0;
  const box = { snapshot: null, regions: [{ region, chatIds: ['1'] }] };
  const watcher = createAlertWatcher({
    getSnapshot: () => box.snapshot,
    getGeo: async () => GEO,
    notify,
    onLive: live,
    onStateChange: record,
    listRegions: () => box.regions,
    confirmOffMs: 30_000,
    now: () => clock,
    ...options,
  });
  const set = (threats = [], { alerts = QUIET, missing = [] } = {}) => { box.snapshot = { threats, alerts, missing, source: 'live' }; };
  set();
  const advance = (ms) => { clock += ms; };
  /** Moves the clock and ticks; returns what was announced, of one kind if asked. */
  const after = async (ms, kind = null) => {
    advance(ms);
    const { announced } = await watcher.tick();
    return kind ? announced.filter((a) => a.kind === kind) : announced;
  };
  return { watcher, notify, live, record, box, set, advance, after };
}

describe('unknown sirens change nothing', () => {
  it('keeps the alert through an outage and confirms the відбій only from known reads', async () => {
    const w = make();
    w.set([], { alerts: ON });
    await w.after(0);
    w.record.mockClear();

    w.set([], { alerts: UNKNOWN });
    expect(await w.after(MIN, 'alert')).toEqual([]);
    expect(await w.after(4 * MIN, 'alert')).toEqual([]);
    expect(w.record).not.toHaveBeenCalled();

    w.set([], { alerts: ON });
    expect(await w.after(8_000, 'alert')).toEqual([]);

    w.set([]);
    expect(await w.after(8_000, 'alert')).toEqual([]);
    const off = await w.after(31_000, 'alert');
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ active: false });
  });

  it.each([
    ['unknown sirens', (w) => w.set([], { alerts: UNKNOWN })],
    ['no snapshot at all', (w) => { w.box.snapshot = null; }],
  ])('starts a running hold over after %s', async (_name, goBlind) => {
    const w = make();
    w.set([], { alerts: ON });
    await w.after(0);
    w.set([]);
    await w.after(8_000); // the hold begins

    goBlind(w);
    await w.after(5 * MIN);
    w.set([]);
    // Two reads five minutes apart are not five minutes of quiet.
    expect(await w.after(8_000, 'alert')).toEqual([]);
    expect(await w.after(31_000, 'alert')).toHaveLength(1);
  });
});

describe('the first known siren state is compared with what was last told', () => {
  const initialStates = { [KYIV.cacheKey]: { confirmed: false, at: T0 - MIN } };

  it('announces an alert found once the sirens are known', async () => {
    const w = make({ initialStates, lastAliveAt: T0 - MIN });
    w.set([], { alerts: UNKNOWN });
    expect(await w.after(0, 'alert')).toEqual([]);
    expect(w.record).not.toHaveBeenCalled();

    w.set([], { alerts: ON });
    const on = await w.after(MIN, 'alert');
    expect(on).toHaveLength(1);
    expect(on[0]).toMatchObject({ active: true, missedWhileDown: true });
    expect(await w.after(8_000, 'alert')).toEqual([]);
  });

  it('seeds a region subscribed later silently', async () => {
    const w = make({ initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: T0 - MIN } }, lastAliveAt: T0 - MIN });
    await w.after(0);
    w.box.regions = [...w.box.regions, { region: KYIV_OBLAST, chatIds: ['2'] }];
    // Its sirens are known at once, so the reply to /subscribe showed this.
    w.set([], { alerts: { ...QUIET, oblasts: [{ key: 'київська', level: 'red' }] } });
    expect(await w.after(8_000, 'alert')).toEqual([]);
  });
});

describe('an endpoint first heard late is taken as it stands', () => {
  it('does not announce what it already carried, and announces what comes after', async () => {
    const w = make({ region: KYIV_OBLAST });
    w.set([], { missing: ['guided-bombs'] });
    await w.after(0);

    w.set([kab('k1')]);
    expect(await w.after(8_000, 'threat')).toEqual([]);

    w.set([kab('k1'), kab('k2')]);
    const events = await w.after(11 * MIN, 'threat');
    expect(events[0].events.map((e) => e.threat.id)).toEqual(['k2']);
  });

  it('does the same for drones', async () => {
    const w = make();
    w.set([], { missing: ['drones'] });
    await w.after(0);
    w.set([drone('d1')]);
    expect(await w.after(8_000, 'drones')).toEqual([]);
    w.set([drone('d1'), drone('d2')]);
    const events = await w.after(8_000, 'drones');
    expect(events[0].events.map((e) => e.threat.id)).toEqual(['d2']);
  });

  it('announces a new target after a gap in an endpoint already heard', async () => {
    const w = make();
    await w.after(0);
    w.set([], { missing: ['cruise-missiles'] });
    await w.after(8_000);
    w.set([missile('m1')]);
    expect(await w.after(8_000, 'threat')).toHaveLength(1);
  });
});

describe('a target of a missing endpoint is not forgotten', () => {
  it.each([
    ['a missile', 'threat', 'cruise-missiles', missile('x1')],
    ['a drone', 'drones', 'drones', drone('x1')],
  ])('says %s once across a long gap', async (_name, kind, endpoint, target) => {
    const w = make();
    await w.after(0);
    w.set([target]);
    expect(await w.after(8_000, kind)).toHaveLength(1);

    w.set([], { missing: [endpoint] });
    await w.after(MIN);
    await w.after(10 * MIN);
    // Back, and the first answer happens not to list it.
    w.set([]);
    await w.after(8_000);
    w.set([target]);
    expect(await w.after(8_000, kind)).toEqual([]);
  });

  it('does not call it gone on a live message, and says the data is missing', async () => {
    const w = make();
    await w.after(0);
    w.set([missile('m1', { lat: 49.546, heading: 0 })]);
    await w.after(8_000);

    w.set([], { missing: ['cruise-missiles'] });
    await w.after(5 * MIN);
    expect(w.live.mock.calls.at(-1)[0].targets[0]).toMatchObject({ state: 'active', unseen: true });

    w.set([]);
    await w.after(8_000);
    expect(w.live.mock.calls.at(-1)[0].targets[0]).toMatchObject({ state: 'active', unseen: false });
    await w.after(MIN);
    expect(w.live.mock.calls.at(-1)[0].targets[0].state).toBe('gone');
  });

  it('does not link it to a new target while its endpoint is missing', async () => {
    const w = make({ trackLinking: true });
    await w.after(0);
    w.set([missile('m1', { lat: 49.546, heading: 0 })]);
    await w.after(8_000);
    w.set([missile('m2', { lat: 49.58, heading: 0, endpoint: 'drones' })], { missing: ['cruise-missiles'] });
    expect(await w.after(16_000, 'threat')).toHaveLength(1);
  });

  it('keeps a held drone for when its endpoint is back', async () => {
    const w = make({ droneQuietMs: 3 * MIN });
    await w.after(0);
    w.set([drone('d1')]);
    expect(await w.after(8_000, 'drones')).toHaveLength(1);
    w.set([drone('d1'), drone('d2')]);
    await w.after(8_000); // held by the quiet window
    w.set([], { missing: ['drones'] });
    expect(await w.after(4 * MIN, 'drones')).toEqual([]);
    w.set([drone('d1'), drone('d2')]);
    const events = await w.after(8_000, 'drones');
    expect(events[0].events.map((e) => e.threat.id)).toEqual(['d2']);
  });
});

describe('a missile aimed at another city is not approaching', () => {
  const south = { lat: 49.91, lon: 30.523, destination: true, heading: 0, locality: 'Васильків' }; // ~60 km

  it('is no event at any stage', async () => {
    const w = make({ region: { ...KYIV, radiusKm: 30 } });
    await w.after(0);
    w.set([missile('m1', south)]);
    expect(await w.after(8_000)).toEqual([]);
  });

  it('is none for a KAB outside the oblast either', async () => {
    const w = make({ region: KYIV_OBLAST });
    await w.after(0);
    w.set([kab('k1', { lat: 49.2, lon: 30.6, heading: 0 })]);
    expect(await w.after(8_000)).toEqual([]);
  });

  it('does not hold the all-clear of a neighbour', async () => {
    const w = make({ region: { ...KYIV, radiusKm: 30 }, confirmOffThreatMs: 90_000 });
    w.set([missile('m1', south)], { alerts: ON });
    await w.after(0);
    w.set([missile('m1', south)]);
    await w.after(8_000);
    const off = await w.after(31_000, 'alert');
    expect(off).toHaveLength(1);
    expect(off[0].remaining).toBeUndefined();
  });

  it('is shown as passed on a live message once it is aimed elsewhere', async () => {
    const w = make({ region: { ...KYIV, radiusKm: 30 } });
    await w.after(0);
    w.set([missile('m1', { destination: true })]);
    await w.after(8_000);
    w.set([missile('m1', south)]);
    await w.after(8_000);
    expect(w.live.mock.calls.at(-1)[0].targets[0].state).toBe('passed');
  });
});

describe('where a target is going', () => {
  const region = { name: 'Київ' };
  const threat = (extra = {}) => ({ emoji: '🚀', name: 'Ракета', distanceKm: 40, direction: 'північ', headingWord: 'південний', locality: '', courseTo: 'Обухів', ...extra });
  const text = (stage, extra) => stripHtml(formatThreatNotification({ region, events: [{ stage, threat: threat(extra) }] }));

  it('takes the place of the compass course', () => {
    for (const stage of ['near', 'far']) {
      expect(text(stage)).toContain('~40 км на північ, курсом на Обухів');
      expect(text(stage)).not.toContain('курс південний');
    }
  });

  it('is said of a target inside the region', () => {
    expect(text('in')).toContain('у регіоні, курсом на Обухів');
  });

  it('leaves «над» for a target already there', () => {
    expect(text('in', { courseTo: '', locality: 'Обухів' })).toContain('над Обухів');
  });

  it('reaches the drone message, escaped once', () => {
    const out = formatDroneNotification({ region: KYIV, events: [{ stage: 'near', threat: threat({ courseTo: 'А<Б' }) }] });
    expect(out).toContain('курсом на А&lt;Б');
  });
});

describe('a message about a target says whether the siren is on', () => {
  const lineFor = {
    on: '🔴 Офіційна тривога: Київ, з 21:50',
    off: 'Офіційна тривога у ваших регіонах не оголошена.',
    unknown: 'Дані про офіційну тривогу недоступні.',
  };
  const status = (alerts) => buildRegionStatus({ region: KYIV, alerts, geo: GEO });
  const item = (extra) => ({ stage: 'in', threat: { emoji: '💣', name: 'КАБ', distanceKm: 10, locality: '', ...extra } });

  it.each([['on', ON], ['off', QUIET], ['unknown', UNKNOWN]])('siren %s', (name, alerts) => {
    const messages = [
      formatThreatNotification({ region: KYIV, events: [item()], status: status(alerts) }),
      formatThreatNotification({ region: KYIV, events: [item(), item()], status: status(alerts) }),
      formatThreatNotification({ region: KYIV, events: [], heldKab: 2, status: status(alerts) }),
      formatDroneNotification({ region: KYIV, events: [item()], status: status(alerts) }),
      formatDroneNotification({ region: KYIV, events: [item(), item()], status: status(alerts) }),
    ];
    for (const message of messages) {
      expect(stripHtml(message)).toContain(`\n${lineFor[name]}\n\n🗺 Мапа`);
    }
  });
});

describe('ballistics do not come from here', () => {
  const advisory = ballistic('a1', { title: 'Балістична загроза', advisory: true, destination: false });

  it('are not among the live alert types', () => {
    expect(DEFAULT_LIVE_ALERT_TYPES).toEqual(['missile', 'kab']);
  });

  it.each([[undefined], [['missile', 'ballistic', 'kab']]])('whatever the option says (%j)', async (liveAlertTypes) => {
    const w = make(liveAlertTypes ? { liveAlertTypes } : {});
    await w.after(0);
    w.set([ballistic('b1'), advisory]);
    expect(await w.after(8_000)).toEqual([]);
  });
});

describe('each source reports its own outage once', () => {
  const data = (w, ms) => w.after(ms, 'data');
  const textOf = (event) => stripHtml(formatDataNotification({ ...event, regions: event.regions.map((r) => r.region ?? r) }));
  const alerted = async (w, missing = []) => {
    w.set([], { alerts: ON, missing });
    await w.after(0);
  };

  it('names the kind of target that is gone, once, and says when it is back', async () => {
    const w = make();
    await alerted(w);
    w.set([], { alerts: ON, missing: ['ballistic-missiles'] });
    expect(await data(w, 8_000)).toEqual([]);
    const lost = await data(w, 46_000);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ source: 'targets', state: 'lost', missing: ['ballistic-missiles'] });
    expect(textOf(lost[0])).toBe(
      `⚠️ Дані про балістику недоступні — ${KYIV.name}\nБот може не попередити про нові цілі цього виду. Орієнтуйтесь на офіційну тривогу; відсутність повідомлень не означає, що небезпека минула.`,
    );

    w.set([], { alerts: ON, missing: ['ballistic-missiles', 'drones'] });
    expect(await data(w, 5 * MIN)).toEqual([]);
    w.set([], { alerts: ON, missing: ['drones'] });
    expect(await data(w, 8_000)).toEqual([]);

    // The launch feed is no list of targets: without it nothing is absent.
    w.set([], { alerts: ON, missing: ['drone-launches'] });
    const back = await data(w, 8_000);
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ source: 'targets', state: 'restored' });
    expect(textOf(back[0])).toContain('Дані про цілі відновились');
  });

  it('keeps the old words when all targets are gone', () => {
    const text = textOf({ source: 'targets', state: 'lost', missing: ['drones', 'ballistic-missiles'], regions: [KYIV] });
    expect(text).toContain('Дані про цілі недоступні');
    expect(text).toContain('Бот зараз не бачить цілей і може не попередити про нові.');
  });

  it('tells of lost sirens in their own words, and of their return', async () => {
    const w = make();
    await alerted(w);
    w.set([], { alerts: UNKNOWN });
    await data(w, 8_000);
    const lost = await data(w, 46_000);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ source: 'alerts', state: 'lost', missing: [] });
    expect(textOf(lost[0])).toBe(
      `⚠️ Дані про офіційну тривогу недоступні — ${KYIV.name}\nБот зараз не бачить тривог і може не повідомити про тривогу чи відбій. Орієнтуйтесь на сирени та офіційний застосунок.`,
    );
    expect(await data(w, 8_000)).toEqual([]);

    w.set([], { alerts: ON });
    const back = await data(w, 8_000);
    expect(back).toHaveLength(1);
    expect(textOf(back[0])).toBe(`✅ Дані про офіційну тривогу відновились — ${KYIV.name}\nСповіщення про тривогу й відбій знову працюють.`);
  });

  it('counts both from the moment there is no snapshot at all', async () => {
    const w = make();
    await alerted(w);
    w.box.snapshot = null;
    await data(w, 8_000);
    const lost = await data(w, 46_000);
    expect(lost.map((e) => [e.source, e.state])).toEqual([['targets', 'lost'], ['alerts', 'lost']]);
    w.set([], { alerts: ON });
    expect((await data(w, 8_000)).map((e) => [e.source, e.state])).toEqual([['targets', 'restored'], ['alerts', 'restored']]);
  });

  it.each([
    ['its kind', 'cruise-missiles', 1],
    ['another kind', 'guided-bombs', 0],
  ])('tells a quiet region with a target of %s', async (_name, endpoint, count) => {
    const w = make();
    await w.after(0);
    w.set([missile('m1')]);
    await w.after(8_000);
    w.set([], { missing: [endpoint] });
    await data(w, 8_000);
    expect(await data(w, 46_000)).toHaveLength(count);
  });

  it('counts a ballistic target, though it is announced elsewhere', async () => {
    const w = make();
    await w.after(0);
    w.set([ballistic('b1')]);
    await w.after(8_000);
    w.set([], { missing: ['ballistic-missiles'] });
    await data(w, 8_000);
    expect(await data(w, 46_000)).toHaveLength(1);
  });

  it('tells of lost sirens where a target was just before, not where one comes later', async () => {
    const w = make();
    await w.after(0);
    w.set([], { alerts: UNKNOWN });
    await w.after(8_000);
    w.set([missile('m1')], { alerts: UNKNOWN });
    expect(await data(w, 2 * MIN)).toEqual([]);

    const b = make();
    await b.after(0);
    b.set([missile('m1')]);
    await b.after(8_000);
    b.set([missile('m1')], { alerts: UNKNOWN });
    await data(b, 8_000);
    expect(await data(b, 46_000)).toHaveLength(1);
  });
});

describe('what the live picture carries', () => {
  it('says the siren as it is at this tick', async () => {
    const w = make();
    await w.after(0);
    w.set([missile('m1')]);
    await w.after(8_000);
    expect(w.live.mock.calls.at(-1)[0].siren).toBe('Офіційна тривога у ваших регіонах не оголошена.');
    w.set([missile('m1')], { alerts: UNKNOWN });
    await w.after(8_000);
    expect(w.live.mock.calls.at(-1)[0].siren).toBe('Дані про офіційну тривогу недоступні.');
  });
});

describe('alert text is untouched', () => {
  it('has no siren line of its own', () => {
    expect(formatAlertNotification({ region: KYIV, active: false, status: {} })).not.toContain('Офіційна');
  });
});

// With Kontur every KAB and ballistic missile is a destination, so one aimed
// into the region is the usual thing still coming at it.
describe('a target aimed into the region holds its all-clear', () => {
  const aimedKab = (extra = {}) => kab('k1', { lat: 50.2, lon: 30.9, ...extra });

  it.each([
    ['a KAB aimed into the oblast', KYIV_OBLAST, aimedKab()],
    ['a ballistic missile aimed at the city', KYIV, ballistic('b1')],
  ])('%s', async (_name, region, target) => {
    const alerts = region === KYIV ? ON : { ...QUIET, oblasts: [{ key: 'київська', level: 'red' }] };
    const w = make({ region, confirmOffThreatMs: 90_000 });
    w.set([target], { alerts });
    await w.after(0);
    w.set([target]);
    await w.after(8_000);
    expect(await w.after(60_000, 'alert')).toEqual([]);

    const off = await w.after(31_000, 'alert');
    expect(off).toHaveLength(1);
    expect(off[0].remaining).toEqual({ inRegion: 0, aimed: 1, near: 0 });
    expect(stripHtml(formatAlertNotification(off[0]))).toContain('⚠️ За даними моніторингу курсом на регіон ще 1 ціль.');
  });

  it('but not a stale one', async () => {
    const w = make({ region: KYIV_OBLAST, confirmOffThreatMs: 90_000 });
    const target = aimedKab({ stale: true });
    w.set([target], { alerts: { ...QUIET, oblasts: [{ key: 'київська', level: 'red' }] } });
    await w.after(0);
    w.set([target]);
    await w.after(8_000);
    const off = await w.after(31_000, 'alert');
    expect(off).toHaveLength(1);
    expect(off[0].remaining).toBeUndefined();
  });

  it('is named between what is in the region and what is near it', () => {
    const text = stripHtml(formatAlertNotification({ region: KYIV, active: false, remaining: { inRegion: 1, aimed: 2, near: 3 } }));
    expect(text).toContain('⚠️ За даними моніторингу у регіоні ще 1 ціль, курсом на регіон ще 2 цілі, поблизу ще 3 цілі.');
  });
});

describe('an alert lists what is aimed at the region apart from what is in it', () => {
  const located = { name: 'БпЛА', count: 2 };
  const aimed = { name: 'Балістика', count: 1, destination: true, nature: 'tracked' };
  const text = (threatsIn) => stripHtml(formatAlertNotification({ region: KYIV, active: true, level: 'red', status: { threatsIn } }));

  it('only aimed', () => {
    expect(text([aimed])).toContain('\n\n⚠️ Курсом на регіон:\n  • Балістика ×1\n\n');
    expect(text([aimed])).not.toContain('У регіоні');
  });

  it('only located', () => {
    expect(text([located])).toContain('\n\n⚠️ У регіоні:\n  • БпЛА ×2\n\n');
    expect(text([located])).not.toContain('Курсом на регіон');
  });

  it('leaves a warning out of the aimed list', () => {
    const warning = { name: 'Загроза ракетного удару', count: 1, destination: true, nature: 'advisory' };
    expect(text([warning])).not.toContain('Курсом на регіон');
  });

  it('both', () => {
    expect(text([aimed, located])).toContain('\n\n⚠️ У регіоні:\n  • БпЛА ×2\n⚠️ Курсом на регіон:\n  • Балістика ×1\n\n');
  });
});

/**
 * Subscribed while the sirens could not be read, a person was told the state is
 * unknown. Nothing else has shown it to them when the sirens return.
 */
describe('a region first seen with unknown sirens', () => {
  it('is told of the alert that is on when they return, once', async () => {
    const w = make();
    w.set([], { alerts: UNKNOWN });
    await w.after(0);
    w.set([], { alerts: ON });
    expect(await w.after(5 * MIN, 'alert')).toEqual([
      expect.objectContaining({ active: true, level: 'red', previousLevel: null }),
    ]);
    expect(w.record).toHaveBeenLastCalledWith(KYIV.cacheKey, true, expect.any(Number), 'red');
    expect(await w.after(MIN, 'alert')).toEqual([]);
  });

  it('is told too when the whole read was missing', async () => {
    const w = make();
    w.box.snapshot = null;
    await w.after(0);
    w.set([], { alerts: ON });
    expect(await w.after(MIN, 'alert')).toHaveLength(1);
  });

  it('records silently that there is none', async () => {
    const w = make();
    w.set([], { alerts: UNKNOWN });
    await w.after(0);
    w.set([], { alerts: QUIET });
    expect(await w.after(MIN, 'alert')).toEqual([]);
    expect(w.record).toHaveBeenLastCalledWith(KYIV.cacheKey, false, expect.any(Number), null);
  });

  it('forgets that once nobody follows it', async () => {
    const w = make();
    w.set([], { alerts: UNKNOWN });
    await w.after(0);
    const followed = w.box.regions;
    // Unsubscribed while still blind, subscribed again once the reply could show the alert.
    w.box.snapshot = null;
    w.box.regions = [{ region: KYIV_OBLAST, chatIds: ['2'] }];
    await w.after(MIN);
    w.box.regions = followed;
    w.set([], { alerts: ON });
    expect((await w.after(MIN, 'alert')).filter((a) => a.region === KYIV)).toEqual([]);
  });

  it('after a long downtime is told when the first read was unknown, not when it was known', async () => {
    const initialStates = { [KYIV.cacheKey]: { confirmed: false, at: T0 - 24 * 60 * MIN } };
    const blind = make({ initialStates, staleStateMs: 60 * MIN });
    blind.set([], { alerts: UNKNOWN });
    await blind.after(0);
    blind.set([], { alerts: ON });
    expect(await blind.after(MIN, 'alert')).toHaveLength(1);

    const known = make({ initialStates, staleStateMs: 60 * MIN });
    known.set([], { alerts: ON });
    expect(await known.after(0, 'alert')).toEqual([]);
  });

  it('with a usable remembered state is judged against it, not announced again', async () => {
    const w = make({ initialStates: { [KYIV.cacheKey]: { confirmed: true, level: 'red', at: T0 - MIN } } });
    w.set([], { alerts: UNKNOWN });
    await w.after(0);
    w.set([], { alerts: ON });
    expect(await w.after(MIN, 'alert')).toEqual([]);
  });
});
