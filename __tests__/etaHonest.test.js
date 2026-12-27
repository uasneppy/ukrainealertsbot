/**
 * «Підліт ≈ N хв» has to mean one thing: minutes until the missile is at the
 * city. It used to be the time to the edge of a 65 km circle, so an Х-101 said
 * «≈ 12 хв» with 16.6 left and nothing at all for the last five — and at the
 * generic 800 km/h a «Циркон» three minutes out read «≈ 24 хв».
 */
import { describe, it, expect } from 'vitest';

import { identifyWeapon, isFastMissile } from '../neptun/weapons.js';
import { typicalSpeedKmh, etaToPoint, projectPoint } from '../neptun/kinematics.js';
import { createAlertWatcher, formatThreatNotification } from '../neptun/alertWatcher.js';
import { formatLiveBoard } from '../neptun/liveMessages.js';
import { threatUrgency, ttlForEvents } from '../neptun/notifyPolicy.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { bearingDeg } from '../neptun/regionContext.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const KYIV = resolveRegion('київ');
const missile = (extra = {}) => ({ type: 'missile', title: 'Крилата ракета', ...extra });

describe('which missile it is', () => {
  it('takes the feed\'s own field first, then the title, then the explanation', () => {
    expect(identifyWeapon(missile({ subtype: 'kh101' }))).toMatchObject({ key: 'kh101', name: 'Х-101' });
    expect(identifyWeapon(missile({ title: 'Циркон' }))).toMatchObject({ key: 'zircon' });
    expect(identifyWeapon(missile({ explanationShort: 'Х-22 курсом на Одесу' }))).toMatchObject({ key: 'kh22' });
    expect(identifyWeapon({ type: 'ballistic', title: 'Іскандер-М' })).toMatchObject({ key: 'iskander_m' });
    expect(identifyWeapon({ type: 'missile', title: 'Калібр' })).toMatchObject({ key: 'kalibr' });
  });

  it('reads the Latin X channels type instead of the Cyrillic one', () => {
    expect(identifyWeapon(missile({ title: 'X-101' }))).toMatchObject({ key: 'kh101' });
  });

  it('names nothing when the text names nothing, or more than one', () => {
    expect(identifyWeapon(missile())).toBeNull();
    expect(identifyWeapon(missile({ explanationShort: 'Х-101 або Калібр' }))).toBeNull();
    expect(identifyWeapon(missile({ subtype: 'something_new' }))).toBeNull();
    expect(identifyWeapon({ type: 'uav', title: 'БпЛА', explanationShort: 'разом із Х-101' })).toBeNull();
    expect(identifyWeapon(null)).toBeNull();
  });
});

describe('how fast it flies', () => {
  it('by its name, not by its type', () => {
    expect(typicalSpeedKmh(missile({ title: 'Х-101' }))).toBe(800);
    expect(typicalSpeedKmh(missile({ title: 'Циркон' }))).toBeGreaterThan(5000);
    expect(typicalSpeedKmh(missile({ title: 'Х-32' }))).toBe(4000);
    expect(typicalSpeedKmh(missile())).toBe(800);
  });

  it('a slow name never slows down what the feed calls ballistic', () => {
    expect(typicalSpeedKmh({ type: 'ballistic', title: 'Іскандер-К' })).toBe(6000);
  });

  it('uses a measured speed only when it is measured and believable', () => {
    const at = (motion) => typicalSpeedKmh(missile({ title: 'Х-101', motion }));
    expect(at({ speedKmh: 720, speedSource: 'measured' })).toBe(720);
    expect(at({ speedKmh: 720, speedSource: 'typical' })).toBe(800);
    expect(at({ speedKmh: 90, speedSource: 'measured' })).toBe(800);
    expect(at({ speedKmh: 9000, speedSource: 'measured' })).toBe(800);
  });

  it('knows which missiles are minutes away wherever they are', () => {
    expect(isFastMissile(missile({ title: 'Циркон' }))).toBe(true);
    expect(isFastMissile({ type: 'ballistic' })).toBe(true);
    expect(isFastMissile(missile({ title: 'Х-101' }))).toBe(false);
    expect(isFastMissile(missile())).toBe(false);
  });
});

describe('etaToPoint', () => {
  const from = (km, bearing = 180) => projectPoint(KYIV.lat, KYIV.lon, bearing, km);

  it('counts to the city, from outside and from inside its zone', () => {
    expect(etaToPoint({ ...from(200), heading: 0 }, KYIV, 65, 800).minutes).toBeCloseTo(15, 0);
    expect(etaToPoint({ ...from(40), heading: 0 }, KYIV, 65, 800).minutes).toBeCloseTo(3, 0);
  });

  it('gives nothing for a target flying away, past, or on no known course', () => {
    expect(etaToPoint({ ...from(40), heading: 180 }, KYIV, 65, 800)).toBeNull();
    expect(etaToPoint({ ...from(200), heading: 45 }, KYIV, 65, 800)).toBeNull();
    expect(etaToPoint({ ...from(200), heading: null }, KYIV, 65, 800)).toBeNull();
    expect(etaToPoint({ lat: null, lon: null, heading: 0 }, KYIV, 65, 800)).toBeNull();
  });
});

/** Flies one missile straight at the region and collects what is announced. */
async function fly({ threat, region = KYIV, geo = { oblasts: { features: [] }, raions: { features: [] } }, startKm, speed, bearing = 120, stepS = 10, target = region }) {
  let t = 1.8e12;
  let km = startKm + 1;
  let visible = false;
  const out = [];
  const watcher = createAlertWatcher({
    now: () => t,
    getGeo: async () => geo,
    listRegions: () => [{ region, chatIds: ['1'] }],
    getSnapshot: async () => {
      const p = projectPoint(target.lat, target.lon, bearing, km);
      return {
        alerts: { oblasts: [], raions: [] },
        threats: visible
          ? [{ id: 'x', ...threat, lat: p.lat, lon: p.lon, heading: bearingDeg(p.lat, p.lon, target.lat, target.lon) }]
          : [],
      };
    },
    notify: (event) => {
      if (event.kind !== 'threat') return;
      out.push({ real: (km / speed) * 60, event, item: event.events[0], text: stripHtml(formatThreatNotification(event)) });
    },
  });
  await watcher.tick();
  visible = true;
  for (km = startKm; km > 1; km -= (speed * stepS) / 3600, t += stepS * 1000) await watcher.tick();
  return out;
}

describe('what a chat is told', () => {
  it.each([
    ['Х-101', { type: 'missile', title: 'Х-101' }, 350, 800],
    ['Циркон', { type: 'missile', title: 'Циркон' }, 480, 7000],
    ['Х-32', { type: 'missile', title: 'Х-32' }, 390, 4000],
    ['Х-22', { type: 'missile', title: 'Х-22', subtype: 'kh22' }, 380, 4000],
  ])('%s: every time given is the real time to the city, to within a minute', async (_name, threat, startKm, speed) => {
    const said = await fly({ threat, startKm, speed, stepS: speed > 2000 ? 2 : 10 });
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const { item, real } of said) {
      expect(Number.isFinite(item.etaMin)).toBe(true);
      expect(Math.abs(item.etaMin - real)).toBeLessThan(1);
    }
    // And it still says so once the missile is over the city's surroundings.
    expect(said.at(-1).item.stage).toBe('in');
    expect(said.at(-1).text).toMatch(/підліт/u);
  });

  it('names the missile', async () => {
    const [first] = await fly({ threat: { type: 'missile', title: 'Х-101' }, startKm: 200, speed: 800 });
    expect(first.text).toContain('Ракета Х-101 — Київ');
  });

  it('for an oblast the time is to its border, and says so', async () => {
    const square = {
      type: 'Feature', properties: { key: 'київська' },
      geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
    };
    const [first] = await fly({
      region: resolveRegion('київщина'), target: { lat: 50.5, lon: 30.75 },
      geo: { oblasts: { features: [square] }, raions: { features: [] } },
      threat: { type: 'missile', title: 'Х-101' }, startKm: 260, speed: 800, bearing: 180,
    });
    expect(first.text).toMatch(/до межі області ≈ \d+ хв/u);
    expect(first.text).not.toContain('підліт');
    expect(formatLiveBoard({ targets: [{ name: 'Ракета', count: 1, state: 'active', stage: 'near', etaMin: 4, etaTo: 'border', distanceKm: 50 }], at: 0 }))
      .toContain('до межі області ≈ 4 хв');
  });

  it('no time for a missile in the city\'s zone that flies past it', async () => {
    const watcherEvents = [];
    let threats = [];
    const watcher = createAlertWatcher({
      now: () => 1.8e12,
      getGeo: async () => ({ oblasts: { features: [] }, raions: { features: [] } }),
      listRegions: () => [{ region: KYIV, chatIds: ['1'] }],
      getSnapshot: async () => ({ alerts: { oblasts: [], raions: [] }, threats }),
      notify: (e) => watcherEvents.push(e),
    });
    await watcher.tick();
    const p = projectPoint(KYIV.lat, KYIV.lon, 90, 55);
    threats = [{ id: 'x', type: 'missile', title: 'Х-101', lat: p.lat, lon: p.lon, heading: 0 }];
    await watcher.tick();
    expect(watcherEvents[0].events[0]).toMatchObject({ stage: 'in' });
    expect(watcherEvents[0].events[0].etaMin).toBeUndefined();
  });
});

describe('a «Циркон» is handled as what it is, not as a cruise missile', () => {
  const near = (title) => ({ stage: 'near', etaMin: 3, threat: missile({ title }) });

  it('goes first in the queue and does not wait there for three minutes', () => {
    expect(threatUrgency(near('Циркон'))).toBeLessThan(threatUrgency(near('Х-101')));
    expect(ttlForEvents([near('Циркон')])).toBe(60_000);
    expect(ttlForEvents([near('Х-101')])).toBe(180_000);
  });

  it('reaches the calm mode too, and is announced from as far as ballistics', async () => {
    const [first] = await fly({ threat: { type: 'missile', title: 'Циркон' }, startKm: 390, speed: 7000, stepS: 2 });
    expect(first.item).toMatchObject({ stage: 'near', tier: 'calm' });
  });
});

/** One look at one threat that has just appeared, `ageMin` after its last report. */
async function look(threat, { region = KYIV, ageMin = 0 } = {}) {
  const now = 1.8e12;
  let threats = [];
  const events = [];
  const watcher = createAlertWatcher({
    now: () => now,
    getGeo: async () => ({ oblasts: { features: [] }, raions: { features: [] } }),
    listRegions: () => [{ region, chatIds: ['1'] }],
    getSnapshot: async () => ({ alerts: { oblasts: [], raions: [] }, threats }),
    notify: (e) => events.push(...(e.events ?? [])),
  });
  await watcher.tick();
  threats = [{ id: 'x', updatedAt: new Date(now - ageMin * 60_000).toISOString(), ...threat }];
  await watcher.tick();
  return events;
}
const inbound = (km, extra = {}) => {
  const p = projectPoint(KYIV.lat, KYIV.lon, 90, km);
  return missile({ title: 'Х-101', lat: p.lat, lon: p.lon, heading: bearingDeg(p.lat, p.lon, KYIV.lat, KYIV.lon), ...extra });
};

describe('a report that is minutes old', () => {
  it('counts every minute since, as long as it counts as live', async () => {
    // 140 km at 800 km/h is 10.5 minutes; 6.9 of them are gone.
    const [item] = await look(inbound(140), { ageMin: 6.9 });
    expect(item.estimated).toBe(true);
    expect(item.etaMin).toBeCloseTo(3.6, 0);
  });
});

describe('no time where there is no place', () => {
  it.each([
    ['only where it is heading is known', { destination: true }],
    ['only the oblast is known', { areaOnly: true, region: 'Дніпропетровська область' }],
  ])('%s', async (_name, extra) => {
    // Kyiv is its own alert unit, so an oblast-only report is Dnipro's here.
    const events = extra.areaOnly
      ? await look({ ...missile({ title: 'Х-101', heading: 270, lat: 48.4, lon: 35.6 }), ...extra }, { region: resolveRegion('дніпро') })
      : await look(inbound(30, extra));
    expect(events.length).toBeGreaterThan(0);
    for (const item of events) {
      expect(item.etaMin).toBeUndefined();
      expect(item.etaTo).toBeUndefined();
    }
  });
});

describe('knowing that a missile is slow', () => {
  it.each([
    ['«Бандероль»', { title: 'Бандероль' }, 550],
    ['a slow measured speed', { title: 'Х-101', motion: { speedKmh: 500, speedSource: 'measured' } }, 500],
  ])('%s: changes the time that is said, not how early the warning comes', async (_name, extra, speed) => {
    const unnamed = await fly({ threat: { type: 'missile', title: 'Крилата ракета' }, startKm: 350, speed });
    const named = await fly({ threat: { type: 'missile', ...extra }, startKm: 350, speed });
    expect(named[0].real).toBeGreaterThanOrEqual(unnamed[0].real - 0.2);
    expect(Math.abs(named[0].item.etaMin - named[0].real)).toBeLessThan(1);
  });
});
