/**
 * What every reader is handed. A source that is silent must never read as an
 * empty sky or a quiet siren, and asking the bot must never cost a request.
 * The pollers and the mapper are the real ones; only the network is stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { KONTUR_ENDPOINTS } from '../sources/konturApi.js';
import { createKonturPoller } from '../sources/konturPoller.js';
import { createAlertsUaPoller } from '../sources/alertsUaPoller.js';
import { createLiveSnapshot } from '../sources/liveSnapshot.js';
import { SourceError } from '../sources/sourceError.js';
import { describeActive, activeLines } from '../neptun/activeFacts.js';

const quiet = { warn() {}, error: vi.fn() };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);
const down = () => { throw new SourceError('HTTP 500', { status: 500 }); };
const never = () => new Promise(() => {});

const SQUARE = {
  oblasts: {
    features: [{
      type: 'Feature',
      properties: { region: 'Полтавська область' },
      geometry: { type: 'Polygon', coordinates: [[[33, 49], [35, 49], [35, 50], [33, 50], [33, 49]]] },
    }],
  },
};

const drone = (over = {}) => ({
  threat_id: 'd1',
  threat_type: 'Drone',
  timestamp: new Date().toISOString(),
  current_position: { lat: 49.5, lon: 34.0 },
  ...over,
});

const siren = {
  alert_type: 'air_raid',
  location_type: 'oblast',
  location_title: 'Харківська область',
  location_oblast: 'Харківська область',
  started_at: '2026-12-27T10:00:00Z',
  alert_level: 'red',
};

let live;
let requests;

/**
 * `kontur(endpoint, n)` returns `{ threats, generatedAt }` or throws;
 * `alerts(n)` returns the alerts.in.ua list or throws.
 */
function create({
  kontur = () => ({ threats: [], generatedAt: Date.now() }),
  alerts = () => [siren],
  ...options
} = {}) {
  const counts = {};
  let alertRequests = 0;
  live = createLiveSnapshot({
    konturKey: 'key',
    alertsToken: 'token',
    getGeo: async () => SQUARE,
    log: quiet,
    konturPoller: (wiring) => createKonturPoller({
      ...wiring,
      fetchEndpoint: async (endpoint) => {
        requests += 1;
        counts[endpoint] = (counts[endpoint] ?? 0) + 1;
        return kontur(endpoint, counts[endpoint]);
      },
    }),
    alertsPoller: (wiring) => createAlertsUaPoller({
      ...wiring,
      fetchAlerts: async () => {
        requests += 1;
        alertRequests += 1;
        return { alerts: await alerts(alertRequests), lastModified: null };
      },
    }),
    ...options,
  });
  return live;
}

/** Answers `drones` with `threats`, every other endpoint with nothing. */
const drones = (threats, generatedAt = () => Date.now()) => (endpoint) => ({
  threats: endpoint === 'drones' ? threats() : [],
  generatedAt: generatedAt(),
});

async function started(options) {
  create(options).start();
  await tick(0);
  return live;
}

/** A promise's fate without waiting for it. */
function watch(promise) {
  const seen = { done: false };
  promise.then(
    (value) => Object.assign(seen, { done: true, value }),
    (error) => Object.assign(seen, { done: true, error })
  );
  return seen;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
  requests = 0;
  quiet.error.mockClear();
});
afterEach(() => {
  live?.stop();
  live = null;
  vi.useRealTimers();
});

describe('createLiveSnapshot reading', () => {
  it('never asks a source because someone asked the bot', async () => {
    await started();
    const before = requests;
    for (let i = 0; i < 50; i += 1) await live.get();
    expect(requests).toBe(before);
    expect(before).toBe(KONTUR_ENDPOINTS.length + 1);
  });

  it('gives targets, facts and sirens from the pollers memory', async () => {
    await started({
      kontur: (endpoint) => ({
        threats: endpoint === 'drones' ? [drone()]
          : endpoint === 'ballistic-alerts'
            ? [{ threat_id: 'b1', threat_type: 'BallisticAlert', timestamp: new Date().toISOString(), location: { name: 'Курськ' } }]
            : [],
        generatedAt: Date.now(),
      }),
    });
    const snapshot = await live.get();
    expect(snapshot).toMatchObject({ source: 'live', missing: [], skewMs: 0 });
    expect(snapshot.threats).toMatchObject([{ id: 'd1', type: 'uav', region: 'Полтавська область' }]);
    expect(snapshot.facts).toMatchObject([{ id: 'b1', kind: 'ballistic_threat' }]);
    expect(snapshot.alerts.unknown).toBe(false);
    expect(snapshot.alerts.oblasts.map((o) => o.name)).toEqual(['Харківська область']);
  });
});

describe('createLiveSnapshot start-up', () => {
  it('holds the first question until both sources have answered', async () => {
    create({
      kontur: async () => { await after(3 * SECOND); return { threats: [], generatedAt: null }; },
      alerts: async () => { await after(5 * SECOND); return []; },
    }).start();
    const first = watch(live.get());
    await tick(5 * SECOND - 1);
    expect(first.done).toBe(false);
    await tick(1);
    expect(first.value.missing).toEqual([]);
    expect(first.value.alerts.unknown).toBe(false);
  });

  it('waits 8 s at most, counted once from start', async () => {
    create({ kontur: never, alerts: () => [siren] }).start();
    await tick(2 * SECOND);
    const first = watch(live.get());
    await tick(6 * SECOND - 1);
    expect(first.done).toBe(false);
    await tick(1);
    expect(first.value.missing).toEqual(KONTUR_ENDPOINTS);

    // Kontur has still never answered; nobody waits for it a second time.
    const later = watch(live.get());
    await tick(0);
    expect(later.done).toBe(true);
  });

  it('does not take failed first requests for an answer', async () => {
    create({ kontur: down, alerts: down }).start();
    await expect(live.get()).rejects.toThrow(/Kontur.*alerts\.in\.ua/);
  });
});

describe('createLiveSnapshot with a source down', () => {
  it('keeps the targets when the sirens are down, and says the sirens are unknown', async () => {
    await started({ kontur: drones(() => [drone()]), alerts: down });
    const snapshot = await live.get();
    expect(snapshot.threats).toHaveLength(1);
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.alerts).toEqual({ oblasts: [], raions: [], cities: [], unknown: true });
  });

  it('keeps the sirens when Kontur is down, and names every endpoint as missing', async () => {
    await started({ kontur: down });
    const snapshot = await live.get();
    expect(snapshot.threats).toEqual([]);
    expect(snapshot.facts).toEqual([]);
    expect(snapshot.missing).toEqual(KONTUR_ENDPOINTS);
    expect(snapshot.alerts.unknown).toBe(false);
    expect(snapshot.alerts.oblasts).toHaveLength(1);
  });

  it('takes a missing endpoint\'s targets out, however recent they look', async () => {
    let dead = false;
    await started({
      kontur: (endpoint) => (endpoint !== 'drones'
        ? { threats: [], generatedAt: null }
        : dead ? down() : { threats: [drone()], generatedAt: null }),
    });
    expect((await live.get()).threats).toHaveLength(1);
    dead = true;
    await tick(61 * SECOND);
    const snapshot = await live.get();
    expect(snapshot.missing).toEqual(['drones']);
    expect(snapshot.threats).toEqual([]);
  });

  it('throws when both are missing, and getOrNull gives null', async () => {
    let dead = false;
    await started({
      kontur: () => (dead ? down() : { threats: [], generatedAt: null }),
      alerts: () => (dead ? down() : []),
    });
    expect(await live.getOrNull()).not.toBeNull();
    dead = true;
    await tick(2 * MINUTE);
    await expect(live.get()).rejects.toThrow(/Kontur.*alerts\.in\.ua/);
    expect(await live.getOrNull()).toBeNull();
    expect(live.stats().kontur.drones.missing).toBe(true);
    expect(live.stats().alerts.missing).toBe(true);
  });
});

describe('createLiveSnapshot getOrNull log', () => {
  it('says once that there is no data, and once that there is again', async () => {
    let dead = false;
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    await started({
      log,
      kontur: () => (dead ? down() : { threats: [], generatedAt: null }),
      alerts: () => (dead ? down() : []),
    });
    const said = (fn) => fn.mock.calls.filter(([line]) => /live state/i.test(line)).length;
    await live.getOrNull();
    expect([said(log.warn), said(log.info)]).toEqual([0, 0]);

    dead = true;
    await tick(2 * MINUTE);
    for (let n = 0; n < 3; n++) expect(await live.getOrNull()).toBeNull();
    expect([said(log.warn), said(log.info)]).toEqual([1, 0]);

    dead = false;
    await tick(5 * MINUTE);
    for (let n = 0; n < 3; n++) expect(await live.getOrNull()).not.toBeNull();
    expect([said(log.warn), said(log.info)]).toEqual([1, 1]);

    dead = true;
    await tick(2 * MINUTE);
    await live.getOrNull();
    expect(said(log.warn)).toBe(2);
  });
});

describe('createLiveSnapshot time', () => {
  it('dates itself by the oldest answer in use', async () => {
    const begun = Date.now();
    await started({
      alerts: (n) => (n === 1 ? [siren] : down()),
    });
    await tick(30 * SECOND);
    let snapshot = await live.get();
    expect(snapshot.dataAt).toBe(begun);
    expect(snapshot.dataAgeMs).toBe(30 * SECOND);
    // The sirens are gone after a minute, and no longer hold the date back.
    await tick(31 * SECOND);
    snapshot = await live.get();
    expect(snapshot.dataAt).toBe(begun + 60 * SECOND);
  });

  it('counts ages by Kontur\'s clock', async () => {
    // Kontur's clock is 20 min behind ours: by ours the report is long dead.
    const theirNow = () => Date.now() - 20 * MINUTE;
    await started({
      kontur: drones(() => [drone({ timestamp: new Date(theirNow()).toISOString() })], theirNow),
      alerts: () => [],
    });
    await tick(20 * SECOND);
    expect(live.skewMs()).toBe(20 * MINUTE);
    const snapshot = await live.get();
    expect(snapshot.skewMs).toBe(20 * MINUTE);
    expect(snapshot.threats).toHaveLength(1);
    expect(snapshot.threats[0].stale).toBeUndefined();
  });

  it('drops a target silent past its window by Kontur\'s clock', async () => {
    // Kontur's clock is 20 min ahead of ours: by ours a report of 16 min ago is
    // still in the future, by theirs it is 16 min old.
    const theirNow = () => Date.now() + 20 * MINUTE;
    const reportedAt = theirNow();
    await started({ kontur: drones(() => [drone({ timestamp: new Date(reportedAt).toISOString() })], theirNow) });
    await tick(10 * SECOND);
    expect((await live.get()).threats[0].stale).toBeUndefined();
    await tick(16 * MINUTE);
    expect((await live.get()).threats[0].stale).toBe(true);
    await tick(20 * MINUTE);
    expect((await live.get()).threats).toEqual([]);
  });
});

describe('createLiveSnapshot boundaries', () => {
  const answering = { kontur: drones(() => [drone()]) };

  it('works when the boundaries cannot be read', async () => {
    create({
      kontur: async (endpoint) => { await after(SECOND); return answering.kontur(endpoint); },
      getGeo: async () => { throw new Error('no file'); },
    }).start();
    const first = live.get();
    await tick(SECOND);
    const snapshot = await first;
    expect(snapshot.threats).toMatchObject([{ id: 'd1', region: null }]);
  });

  /** Boundaries that arrive when the test says so. */
  function held() {
    let load;
    const loading = new Promise((resolve) => { load = resolve; });
    return { getGeo: () => loading, load: () => load(SQUARE) };
  }

  it('are part of the first load, so the first answer already has regions', async () => {
    const geo = held();
    create({ ...answering, getGeo: geo.getGeo }).start();
    const first = watch(live.get());
    await tick(SECOND);
    expect(first.done).toBe(false);
    geo.load();
    await tick(0);
    expect(first.value.threats[0].region).toBe('Полтавська область');
  });

  it('are not waited for past the first load, and are used once they arrive', async () => {
    const geo = held();
    create({ ...answering, getGeo: geo.getGeo }).start();
    const first = watch(live.get());
    await tick(8 * SECOND);
    expect(first.value.threats[0].region).toBeNull();

    const second = watch(live.get());
    await tick(0);
    expect(second.value.threats[0].region).toBeNull();

    geo.load();
    await tick(0);
    expect((await live.get()).threats[0].region).toBe('Полтавська область');
  });

  it('asks for them again after a failure', async () => {
    let reads = 0;
    await started({ ...answering, getGeo: async () => { reads += 1; if (reads === 1) throw new Error('once'); return SQUARE; } });
    // The first load is over, so this read does not wait; the next one has them.
    await live.get();
    await tick(0);
    expect((await live.get()).threats[0].region).toBe('Полтавська область');
  });
});

describe('createLiveSnapshot changes', () => {
  it('tells which source changed, and a broken listener costs nobody else', async () => {
    const heard = [];
    create({ alerts: (n) => (n === 1 ? [siren] : []) });
    live.onChange(() => { throw new Error('boom'); });
    live.onChange(async () => { throw new Error('later boom'); });
    const remove = live.onChange((change) => heard.push(change));
    live.start();
    await tick(0);
    expect(heard).toContainEqual({ source: 'alerts' });
    expect(heard).toContainEqual({ source: 'kontur', endpoint: 'drones' });
    expect(heard).toHaveLength(KONTUR_ENDPOINTS.length + 1);
    expect(quiet.error).toHaveBeenCalled();
    expect((await live.get()).missing).toEqual([]);

    remove();
    heard.length = 0;
    // The siren is lifted at the next request, which the removed one must not hear.
    await tick(10 * SECOND);
    expect((await live.get()).alerts.oblasts).toEqual([]);
    expect(heard).toEqual([]);
  });
});

describe('a MiG-31K Kontur still lists', () => {
  it('is still said after its entry has aged out of the threats', async () => {
    const mig = {
      threat_id: 'mig1', threat_type: 'Mig31K',
      timestamp: new Date(Date.now() - 45 * MINUTE).toISOString(),
      location: { name: 'Міг-31К', lat: 53.1, lon: 37.7 },
    };
    await started({
      kontur: (endpoint) => ({ threats: endpoint === 'ballistic-alerts' ? [mig] : [], generatedAt: Date.now() }),
    });
    const { threats, facts, missing } = await live.get();
    expect(threats).toEqual([]);
    expect(activeLines(describeActive({ facts, missing }), { esc: String, b: String, i: String }))
      .toEqual([expect.stringContaining('Зліт МіГ-31К · з ')]);
  });
});
