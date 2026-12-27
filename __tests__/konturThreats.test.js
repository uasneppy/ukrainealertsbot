/**
 * Kontur's entries turned into the threats every reader already understands.
 * A field read wrongly here is a wrong time, a wrong course or a lost warning
 * everywhere downstream.
 */
import { describe, it, expect, beforeAll } from 'vitest';

import { createKonturMapper } from '../sources/konturThreats.js';
import { getGeoData } from '../neptun/fetchGeo.js';
import { threatClass, threatNature, groupSize, isAreaOnly } from '../neptun/threatMeta.js';
import { identifyWeapon, isFastMissile } from '../neptun/weapons.js';
import { haversineKm, bearingDeg, buildRegionStatus } from '../neptun/regionContext.js';

const T0 = Date.parse('2026-12-27T13:55:00Z');
const ISO = '2026-12-27T13:54:50.2184224Z';
const KULYKIVKA = { lat: 51.3735623, lon: 31.6455818 };

let geo;
beforeAll(async () => {
  geo = await getGeoData();
});

/** `drones` and `cruise-missiles`: a position and where it is going. */
const flying = (id, type, { from = { lat: 51.6, lon: 31.6 }, to = KULYKIVKA, name = 'Куликівка', at = ISO, ...rest } = {}) => ({
  threat_id: id,
  threat_type: type,
  timestamp: at,
  current_position: from,
  target_position: to,
  target_position_name: name,
  ...rest,
});

/** `guided-bombs` and `ballistic-missiles`: only the target. */
const aimed = (id, type, { name = 'Куликівка', pos = KULYKIVKA, count = 1, at = ISO } = {}) => ({
  threat_id: id,
  threat_type: type,
  timestamp: at,
  target_position: pos === null ? null : { name, ...pos },
  count,
});

/** One answer in, everything the snapshot would see out. */
const mapOne = (endpoint, entries, options = {}) => {
  const mapper = createKonturMapper({ now: () => T0 });
  mapper.observe(endpoint, entries, T0);
  return mapper.view({ geo, ...options });
};
const only = (endpoint, entry) => mapOne(endpoint, [entry]).threats[0];

describe('types', () => {
  it.each([
    ['Drone', 'uav', undefined, 'uav'],
    ['StrikeUav', 'uav', 'molniya', 'uav'],
    ['JetUav', 'uav', undefined, 'jet'],
    ['Geran5', 'uav', 'geran5', 'jet'],
    ['ReconUav', 'recon', undefined, 'recon'],
    ['Lancet', 'uav', 'lancet', 'uav'],
    ['Fpv', 'fpv', undefined, 'fpv'],
    ['Banderol', 'missile', 'banderol', 'missile'],
    ['Missile', 'missile', undefined, 'missile'],
    ['Kh22', 'missile', 'kh22', 'missile'],
  ])('maps a flying %s', (kontur, type, subtype, cls) => {
    const t = only('drones', flying('a', kontur));
    expect(t.type).toBe(type);
    expect(t.subtype).toBe(subtype);
    expect(threatClass(t)).toBe(cls);
    expect(threatNature(t)).toBe('tracked');
    expect(t.title).toBeTruthy();
    expect(t).toMatchObject({ id: 'a', endpoint: 'drones', updatedAt: ISO, positionEstimated: true, locality: '' });
    expect(t.destination).toBeUndefined();
    expect([t.lat, t.lon]).toEqual([51.6, 31.6]);
  });

  it('keeps the words that tell a jet drone and a Lancet apart', () => {
    expect(only('drones', flying('a', 'Geran5')).title).toBe('Реактивний БпЛА');
    expect(only('drones', flying('a', 'Lancet')).title).toBe('Ланцет');
  });

  it('times a Х-22 like a ballistic missile', () => {
    expect(isFastMissile(only('cruise-missiles', flying('a', 'Kh22')))).toBe(true);
    expect(isFastMissile(only('cruise-missiles', flying('a', 'Missile')))).toBe(false);
  });

  it.each([
    ['KAB', 'guided-bombs', 'kab', undefined, null],
    ['Ballistic', 'ballistic-missiles', 'ballistic', undefined, null],
    ['Oniks', 'ballistic-missiles', 'ballistic', 'oniks', '«Онікс»'],
    ['Zircon', 'ballistic-missiles', 'ballistic', 'zircon', '«Циркон»'],
    ['Kinzhal', 'ballistic-missiles', 'ballistic', 'kinzhal', '«Кинджал»'],
    ['Oreshnik', 'ballistic-missiles', 'ballistic', 'oreshnik', '«Орєшнік»'],
  ])('maps a %s aimed at a place', (kontur, endpoint, type, subtype, weapon) => {
    const t = only(endpoint, aimed('a', kontur));
    expect(t).toMatchObject({ type, destination: true, locality: 'Куликівка', lat: KULYKIVKA.lat, lon: KULYKIVKA.lon });
    expect(t.subtype).toBe(subtype);
    expect(identifyWeapon(t)?.name ?? null).toBe(weapon);
    expect(t.positionEstimated).toBeUndefined();
    expect(t.heading).toBeNull();
    expect(t.trail).toEqual([]);
  });

  it.each([
    ['drones', flying('a', 'Hoverboard'), 'uav'],
    ['cruise-missiles', flying('a', 'Hoverboard'), 'missile'],
    ['guided-bombs', aimed('a', 'Hoverboard'), 'kab'],
    ['ballistic-missiles', aimed('a', undefined), 'ballistic'],
    ['drones', flying('a', 'constructor'), 'uav'],
  ])('shows an unknown type on %s as its usual one', (endpoint, entry, type) => {
    expect(only(endpoint, entry).type).toBe(type);
  });
});

describe('broken entries', () => {
  it('drops only the broken one', () => {
    const { threats } = mapOne('drones', [
      null,
      flying('nopos', 'Drone', { from: null }),
      flying('nulls', 'Drone', { from: { lat: null, lon: null } }),
      flying(undefined, 'Drone'),
      flying('good', 'Drone'),
    ]);
    expect(threats.map((t) => t.id)).toEqual(['good']);
  });

  it('drops a bomb without coordinates and keeps the next', () => {
    const { threats } = mapOne('guided-bombs', [
      aimed('none', 'KAB', { pos: null }),
      aimed('nan', 'KAB', { pos: { lat: 'x', lon: 31 } }),
      aimed('good', 'KAB'),
    ]);
    expect(threats.map((t) => t.id)).toEqual(['good']);
  });

  it('leaves out a time it cannot read rather than pass it on', () => {
    expect(only('drones', flying('a', 'Drone', { at: 'soon' })).updatedAt).toBeUndefined();
  });

  it('survives boundaries that have not loaded', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [flying('a', 'Drone')], T0);
    expect(mapper.view({ geo: null }).threats[0].region).toBeNull();
  });
});

describe('count', () => {
  it('reaches groupSize only when it is a group', () => {
    const { threats } = mapOne('guided-bombs', [3, 1, null, 'many', -2, 0].map((count, k) => aimed(`b${k}`, 'KAB', { count })));
    expect(threats.map(groupSize)).toEqual([3, 1, 1, 1, 1, 1]);
    expect(threats.map((t) => t.count)).toEqual([3, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('course', () => {
  const north = (km) => ({ lat: KULYKIVKA.lat + km / 111.2, lon: KULYKIVKA.lon + 0.001 });

  it('points from the position to the target and says where it is going', () => {
    const from = { lat: 51.6, lon: 31.9 };
    const t = only('drones', flying('a', 'Drone', { from }));
    expect(t.heading).toBeCloseTo(bearingDeg(from.lat, from.lon, KULYKIVKA.lat, KULYKIVKA.lon), 6);
    expect(t.courseTo).toEqual({ name: 'Куликівка', ...KULYKIVKA });
  });

  it('keeps the last heading once the target is within a kilometre', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [flying('a', 'Drone', { from: north(3) })], T0);
    const before = mapper.view({ geo }).threats[0].heading;
    mapper.observe('drones', [flying('a', 'Drone', { from: north(0.2) })], T0 + 5_000);
    expect(mapper.view({ geo }).threats[0].heading).toBe(before);
  });

  it('has no heading for a target first seen at its destination', () => {
    expect(only('drones', flying('a', 'Drone', { from: north(0.2) })).heading).toBeNull();
  });

  it('has no course without a target', () => {
    const t = only('drones', flying('a', 'Drone', { to: null, name: null }));
    expect(t.heading).toBeNull();
    expect(t.courseTo).toBeUndefined();
    expect(t.lat).toBe(51.6);
  });
});

describe('trail', () => {
  const at = (km) => ({ lat: 50 + km / 111.195, lon: 30 });
  const feed = (steps) => {
    const mapper = createKonturMapper();
    steps.forEach(([km, report], k) => {
      mapper.observe('drones', [flying('a', 'Drone', { from: at(km), at: report ?? ISO })], T0 + k * 5_000);
    });
    return mapper.view({ geo }).threats[0].trail;
  };

  it('keeps points at least a kilometre apart, with their times', () => {
    const trail = feed([[0], [0.5], [1.2], [1.9], [2.5]]);
    expect(trail.map((p) => p.t)).toEqual([T0, T0 + 10_000, T0 + 20_000]);
    expect(trail[0]).toMatchObject(at(0));
  });

  it('keeps the last twelve', () => {
    const trail = feed(Array.from({ length: 20 }, (_, k) => [k * 2]));
    expect(trail).toHaveLength(12);
    expect(trail.at(-1)).toMatchObject(at(38));
    expect(trail[0]).toMatchObject(at(16));
  });

  it('starts again when a new report moves the target five kilometres or more', () => {
    const later = '2026-12-27T13:56:00Z';
    expect(feed([[0], [2], [8, later]])).toEqual([{ ...at(8), t: T0 + 10_000 }]);
  });

  it('goes on through a short correction, and through a jump nobody reported', () => {
    const later = '2026-12-27T13:56:00Z';
    expect(feed([[0], [2], [5, later]])).toHaveLength(3);
    expect(feed([[0], [2], [9]])).toHaveLength(3);
  });

  it('cannot be changed by a reader', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [flying('a', 'Drone')], T0);
    mapper.view({ geo }).threats[0].trail.push({});
    mapper.view({ geo }).threats[0].courseTo.name = 'x';
    expect(mapper.view({ geo }).threats[0].trail).toHaveLength(1);
    expect(mapper.view({ geo }).threats[0].courseTo.name).toBe('Куликівка');
  });
});

describe('names', () => {
  it('reads «В районі: Корюківка» as Корюківка, approximate', () => {
    const bomb = only('guided-bombs', aimed('a', 'KAB', { name: 'В районі: Корюківка' }));
    expect(bomb).toMatchObject({ locality: 'Корюківка', positionQuality: 'approx' });
    const drone = only('drones', flying('a', 'Drone', { name: 'В районі: Корюківка' }));
    expect(drone.courseTo.name).toBe('Корюківка');
    expect(drone.positionQuality).toBe('approx');
    expect(only('guided-bombs', aimed('a', 'KAB')).positionQuality).toBeUndefined();
  });

  it.each(['Сумська область', 'Сумщина'])('makes a bomb on «%s» area-only', (name) => {
    const t = only('guided-bombs', aimed('a', 'KAB', { name }));
    expect(isAreaOnly(t)).toBe(true);
    expect(t.region).toBe('Сумська область');
  });

  it('names Крим as the boundaries do, even before they load', () => {
    const mapper = createKonturMapper();
    mapper.observe('ballistic-missiles', [aimed('a', 'Ballistic', { name: 'Крим' })], T0);
    expect(mapper.view({ geo: null }).threats[0]).toMatchObject({ areaOnly: true, region: 'Автономна Республіка Крим' });
  });

  it.each(['Куликівка', 'Київ', 'Слов’янськ', 'Сумське', 'Харківське шосе', 'Сумський район'])(
    'leaves «%s» a place', (name) => {
      expect(only('guided-bombs', aimed('a', 'KAB', { name })).areaOnly).toBeUndefined();
    },
  );

  it('keeps the position of a drone going to «Сумщина», without a course', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [flying('a', 'Drone')], T0);
    mapper.observe('drones', [flying('a', 'Drone', { name: 'Сумщина' })], T0 + 5_000);
    const [t] = mapper.view({ geo }).threats;
    expect([t.lat, t.lon]).toEqual([51.6, 31.6]);
    expect(t.areaOnly).toBeUndefined();
    expect(t.heading).toBeNull();
    expect(t.courseTo).toBeUndefined();
  });
});

describe('region', () => {
  it.each([
    [{ lat: 51.6, lon: 31.6 }, 'Чернігівська область'],
    [{ lat: 50.4501, lon: 30.5234 }, 'м. Київ'],
    [{ lat: 49.8, lon: 30.1 }, 'Київська область'],
    [{ lat: 43.0, lon: 33.0 }, null],
  ])('names the oblast %o is in', (from, region) => {
    expect(only('drones', flying('a', 'Drone', { from })).region).toBe(region);
  });
});

describe('region inside a region', () => {
  const square = (region, size) => ({
    properties: { region },
    geometry: { type: 'Polygon', coordinates: [[[30 - size, 50 - size], [30 + size, 50 - size], [30 + size, 50 + size], [30 - size, 50 + size], [30 - size, 50 - size]]] },
  });

  it.each([
    [[square('Місто', 0.2), square('Область', 2)]],
    [[square('Область', 2), square('Місто', 0.2)]],
  ])('is the smaller one, in whichever order they are listed', (features) => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [flying('a', 'Drone', { from: { lat: 50, lon: 30 } })], T0);
    expect(mapper.view({ geo: { oblasts: { features } } }).threats[0].region).toBe('Місто');
  });
});

describe('facts', () => {
  const launch = {
    threat_id: 'l1', threat_type: 'Launch', timestamp: ISO, count: 8,
    launch_site: { name: 'Приморськ-Ахтарськ', lat: 46.0, lon: 38.2 },
  };
  const alert = {
    threat_id: 'b1', threat_type: 'BallisticAlert', timestamp: ISO,
    location: { name: 'Крим', lat: 45.0, lon: 34.0 },
  };

  it('keeps launches and ballistic alerts out of the targets', () => {
    const mapper = createKonturMapper();
    mapper.observe('drone-launches', [launch, { ...launch, threat_id: 'l2', threat_type: 'Drone', count: 'x' }], T0);
    mapper.observe('ballistic-alerts', [alert, { ...alert, threat_id: 'b2', location: null }, {}], T0);
    const { threats, facts } = mapper.view({ geo });
    expect(threats).toEqual([]);
    const at = new Date(ISO).toISOString();
    expect(facts).toEqual([
      { id: 'l1', kind: 'uav_launch', at, since: at, place: 'Приморськ-Ахтарськ', count: 8 },
      { id: 'l2', kind: 'uav_launch', at, since: at, place: 'Приморськ-Ахтарськ', count: null },
      { id: 'b1', kind: 'ballistic_threat', at, since: at, place: 'Крим', count: null },
      { id: 'b2', kind: 'ballistic_threat', at, since: at, place: '', count: null },
    ]);
  });

  it('knows them by their type on any endpoint', () => {
    const { threats, facts } = mapOne('ballistic-missiles', [alert]);
    expect(threats).toEqual([]);
    expect(facts.map((f) => f.kind)).toEqual(['ballistic_threat']);
  });

  it('dates an undated fact from when it was first listed', () => {
    const mapper = createKonturMapper();
    mapper.observe('ballistic-alerts', [{ ...alert, timestamp: null }], T0);
    mapper.observe('ballistic-alerts', [{ ...alert, timestamp: null }], T0 + 60_000);
    expect(mapper.view({ geo }).facts[0].at).toBe(new Date(T0).toISOString());
  });

  it.each([['drone-launches', 'Launch'], ['ballistic-alerts', 'BallisticAlert']])(
    'takes a count of 1 on %s as not stated', (endpoint, type) => {
      const entry = { threat_id: 'n', threat_type: type, timestamp: ISO };
      const countOf = (count) => mapOne(endpoint, [{ ...entry, count }]).facts[0].count;
      expect([countOf(1), countOf(2)]).toEqual([null, 2]);
    });

  it('keeps the earliest report time of an alert whose timestamp moves on', () => {
    const mapper = createKonturMapper();
    const first = '2026-12-27T18:14:00.000Z';
    const later = '2026-12-27T18:30:00.000Z';
    mapper.observe('ballistic-alerts', [{ ...alert, timestamp: first }], Date.parse(first));
    mapper.observe('ballistic-alerts', [{ ...alert, timestamp: later }], Date.parse(later));
    expect(mapper.view({ geo }).facts[0]).toMatchObject({ at: later, since: first });
  });
});

describe('MiG-31K take-off', () => {
  // As Kontur's description gives it: on the ballistic alerts, with the
  // carrier's air base in Russia for a location and a fixed label for a name.
  const mig = {
    threat_id: 'c1a2b3c4-5678-4b7a-9c2e-2b6a5f7c9d1a',
    threat_type: 'Mig31K',
    timestamp: '2026-08-25T07:02:11Z',
    location: { name: 'Міг-31К', lat: 53.136237, lon: 37.71694 },
  };
  const alert = {
    threat_id: 'b6f2b6b0-8e2a-4b7a-9c2e-2b6a5f7c9d1a',
    threat_type: 'BallisticAlert',
    timestamp: '2026-08-01T09:14:03Z',
    location: { name: 'Крим', lat: 45.3453, lon: 34.4996 },
  };
  const advisory = (t) => {
    expect(t).toMatchObject({ type: 'mig31k', advisory: true, title: 'МіГ-31К', locality: '', heading: null, trail: [] });
    for (const key of ['destination', 'courseTo', 'positionEstimated', 'areaOnly']) expect(t[key]).toBeUndefined();
    expect(threatNature(t)).toBe('advisory');
  };

  it('is a warning from the air base, beside a ballistic alert that stays a fact', () => {
    const { threats, facts } = mapOne('ballistic-alerts', [alert, mig]);
    expect(threats).toHaveLength(1);
    advisory(threats[0]);
    expect(threats[0]).toMatchObject({
      id: mig.threat_id, endpoint: 'ballistic-alerts', updatedAt: mig.timestamp,
      lat: 53.136237, lon: 37.71694, region: null,
    });
    expect(facts.map((f) => [f.id, f.kind, f.place])).toEqual([
      [alert.threat_id, 'ballistic_threat', 'Крим'],
      // The carrier is a fact too, with no place: its base is not one.
      [mig.threat_id, 'mig31k_takeoff', ''],
    ]);
  });

  it('gives a fact whose time does not creep, with no place and no count', () => {
    const mapper = createKonturMapper();
    const first = '2026-12-27T18:14:00.000Z';
    const later = '2026-12-27T18:30:00.000Z';
    mapper.observe('ballistic-alerts', [{ ...mig, timestamp: first, count: 2 }], Date.parse(first));
    mapper.observe('ballistic-alerts', [{ ...mig, timestamp: later, count: 2 }], Date.parse(later));
    expect(mapper.view({ geo }).facts).toEqual([
      { id: mig.threat_id, kind: 'mig31k_takeoff', at: later, since: first, place: '', count: null },
    ]);
  });

  it('keeps a type nobody has seen there as a ballistic threat', () => {
    const { threats, facts } = mapOne('ballistic-alerts', [{ ...alert, threat_type: 'Tu160' }]);
    expect(threats).toEqual([]);
    expect(facts.map((f) => f.kind)).toEqual(['ballistic_threat']);
  });

  it.each([
    ['no location', undefined],
    ['a null location', null],
    ['null coordinates', { name: 'Міг-31К', lat: null, lon: null }],
    ['half a point', { name: 'Міг-31К', lat: 53.1, lon: null }],
  ])('is kept with %s, and the unknown place stays unknown', (_, location) => {
    const { threats } = mapOne('ballistic-alerts', [{ ...mig, location }]);
    expect(threats).toHaveLength(1);
    advisory(threats[0]);
    expect([threats[0].lat, threats[0].lon, threats[0].region]).toEqual([null, null, null]);

    const status = buildRegionStatus({
      region: { kind: 'city', name: 'Київ', lat: 50.45, lon: 30.523, radiusKm: 100_000 },
      threats, geo,
    });
    expect([...status.threatsIn, ...status.threatsNear, ...status.threatsFar, ...status.threatsArea]).toEqual([]);
  });

  it.each([
    ['cruise-missiles', flying('m', 'Mig31K'), [51.6, 31.6]],
    ['drones', flying('m', 'Mig31K', { from: null }), [null, null]],
    ['guided-bombs', aimed('m', 'Mig31K'), [null, null]],
  ])('is the same warning on %s, never placed on a target', (endpoint, entry, position) => {
    const t = only(endpoint, entry);
    advisory(t);
    expect([t.lat, t.lon]).toEqual(position);
  });
});

describe('missing endpoints and memory', () => {
  const at = (km) => ({ lat: 50 + km / 111.195, lon: 30 });
  const drone = (km) => flying('a', 'Drone', { from: at(km) });

  it('leaves them out, and brings their targets back with the trail', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [drone(0)], T0);
    mapper.observe('drones', [drone(2)], T0 + 5_000);
    mapper.observe('guided-bombs', [aimed('k', 'KAB')], T0 + 5_000);
    expect(mapper.view({ geo, missing: ['drones'] }).threats.map((t) => t.id)).toEqual(['k']);
    mapper.observe('drones', [drone(4)], T0 + 120_000);
    const back = mapper.view({ geo, missing: [] }).threats.find((t) => t.id === 'a');
    expect(back.trail).toHaveLength(3);
  });

  it('drops what the latest answer no longer lists', () => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [drone(0)], T0);
    mapper.observe('drones', [], T0 + 5_000);
    expect(mapper.view({ geo }).threats).toEqual([]);
  });

  it.each([
    [19, 2],
    [21, 1],
  ])('after %i minutes unlisted the trail has %i points', (minutes, points) => {
    const mapper = createKonturMapper();
    mapper.observe('drones', [drone(0)], T0);
    mapper.observe('drones', [], T0 + 5_000);
    mapper.observe('drones', [drone(2)], T0 + minutes * 60_000);
    expect(mapper.view({ geo }).threats[0].trail).toHaveLength(points);
  });
});
