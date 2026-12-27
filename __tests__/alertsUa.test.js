/**
 * The sirens. A shelling read as an air raid, a town's alert spread over its
 * district, or a silent source read as a quiet sky each tell people something
 * that is not so.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fetchActiveAlerts } from '../sources/alertsUaApi.js';
import { toAlertState } from '../sources/alertsUaAlerts.js';
import { createAlertsUaPoller } from '../sources/alertsUaPoller.js';
import { SourceError } from '../sources/sourceError.js';
import { entryAlertLevel } from '../neptun/threatMeta.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/alerts-in-ua.json', import.meta.url), 'utf8'));

const TOKEN = 'alerts_test_secret';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MODIFIED = 'Sun, 27 Dec 2026 14:08:39 GMT';
const quiet = { warn() {}, error: vi.fn() };
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);

const answer = (body, { status = 200, headers = {} } = {}) =>
  new Response(body === null || typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

const failure = (fetchFn) =>
  fetchActiveAlerts({ token: TOKEN, fetchFn }).then(
    () => { throw new Error('expected a failure'); },
    (err) => err
  );

const entry = (title, type, extra = {}) => ({
  location_title: title,
  location_type: type,
  location_oblast: 'Харківська область',
  started_at: '2026-12-27T10:00:00.000Z',
  finished_at: null,
  alert_type: 'air_raid',
  alert_level: 'red',
  ...extra,
});

const keys = (list) => list.map((e) => e.key);

describe('toAlertState', () => {
  it('counts only air raids', () => {
    const state = toAlertState(fixture.alerts);
    const all = [...state.oblasts, ...state.raions, ...state.cities];
    expect(all).toHaveLength(14);
    expect(all.map((e) => e.name)).not.toContain('Вовчанська територіальна громада');
  });

  it('keeps the keys the bot uses', () => {
    const state = toAlertState([
      ...fixture.alerts,
      entry('Кременчуцький район', 'raion'),
      entry('м. Севастополь', 'oblast'),
    ]);
    expect(keys(state.oblasts)).toEqual(['луганська', 'автономна республіка крим', 'м. київ', 'севастополь']);
    expect(keys(state.raions)).toContain('кременчуцький');
  });

  it('puts cities and hromadas in their own list and never lights their raion', () => {
    const state = toAlertState(fixture.alerts);
    expect(keys(state.raions)).toEqual(['кальміуський', 'вінницький', 'запорізький', 'нікопольський']);
    expect(state.cities.map((e) => [e.key, e.place])).toEqual([
      ['липецька', 'hromada'],
      ['покровська', 'hromada'],
      ['червоногригорівська', 'hromada'],
      ['запорізька', 'hromada'],
      ['запоріжжя', 'city'],
      ['нікополь', 'city'],
      ['нікопольська', 'hromada'],
    ]);
    // A red town inside a yellow district: each keeps its own level.
    expect(state.cities.find((e) => e.key === 'нікополь').level).toBe('red');
    expect(state.raions.find((e) => e.key === 'нікопольський').level).toBe('yellow');
  });

  it('carries the published name, oblast, start and the raion of a town', () => {
    const state = toAlertState(fixture.alerts);
    expect(state.cities[0]).toEqual({
      key: 'липецька',
      name: 'Липецька територіальна громада',
      oblast: 'Харківська область',
      raion: 'Харківський район',
      since: '2026-03-10T14:01:38.000Z',
      level: 'red',
      reasons: [],
      place: 'hromada',
    });
    expect(state.cities.find((e) => e.key === 'нікополь')).not.toHaveProperty('raion');
    expect(state.raions[0]).toEqual({
      key: 'кальміуський',
      name: 'Кальміуський район',
      oblast: 'Донецька область',
      since: '2026-12-27T06:34:11.246Z',
      level: 'red',
      reasons: ['Ракетна загроза (червоний рівень)'],
    });
  });

  it('an entry without a level has none', () => {
    for (const alert_level of [undefined, null, 'orange']) {
      const [e] = toAlertState([entry('Сумська область', 'oblast', { alert_level })]).oblasts;
      expect(e.level).toBeUndefined();
      expect(entryAlertLevel(e).known).toBe(false);
    }
  });

  it('says why in words, once each', () => {
    const threats = [
      ['drones', 'yellow'],
      ['unspecified_missiles', 'red'],
      ['cruise_missiles'],
      ['ballistic_missiles', 'red'],
      ['mig31k_departure', 'red'],
      ['strategic_aircraft_activity'],
      ['tactic_aircraft_activity'],
      ['guided_aerial_bombs', 'orange'],
      ['air_defense'],
      ['something_new', 'red'],
      ['drones', 'yellow'],
    ].map(([threat_type, level]) => ({ threat_type, level }));
    threats.push({ threat_type: 'something_new', source_message: 'Загроза з моря' });

    const [e] = toAlertState([entry('Сумська область', 'oblast', { threats })]).oblasts;
    expect(e.reasons).toEqual([
      'Дронова загроза (жовтий рівень)',
      'Ракетна загроза (червоний рівень)',
      'Загроза крилатих ракет',
      'Загроза балістики (червоний рівень)',
      'Зліт МіГ-31К (червоний рівень)',
      'Активність стратегічної авіації',
      'Активність тактичної авіації',
      'Загроза КАБ',
      'Робота ППО',
      'Загроза з моря',
    ]);
  });

  it('never names a level higher than the alert itself has', () => {
    const reasons = (alerts) => toAlertState(alerts).cities.concat(toAlertState(alerts).oblasts)[0].reasons;
    const pokrovska = fixture.alerts.find(
      (a) => a.location_title === 'Покровська територіальна громада' && a.alert_type === 'air_raid'
    );
    expect(pokrovska).toMatchObject({ alert_level: 'yellow', threats: [{ level: 'red' }] });
    expect(reasons([pokrovska])).toEqual(['Ракетна загроза']);

    const threats = (level) => ({ threats: [{ threat_type: 'drones', level }] });
    expect(reasons([entry('Сумська область', 'oblast', threats('yellow'))]))
      .toEqual(['Дронова загроза (жовтий рівень)']);
    expect(reasons([entry('Сумська область', 'oblast', { alert_level: undefined, ...threats('red') })]))
      .toEqual(['Дронова загроза (червоний рівень)']);
  });

  it('a finished alert is not an alert', () => {
    const state = toAlertState([entry('Сумська область', 'oblast', { finished_at: '2026-12-27T11:00:00.000Z' })]);
    expect(state).toEqual({ oblasts: [], raions: [], cities: [] });
  });
});

describe('fetchActiveAlerts', () => {
  it('sends the token as a bearer and the date back as a condition', async () => {
    const fetchFn = vi.fn(async () => answer({ alerts: [{ id: 1 }] }, { headers: { 'Last-Modified': MODIFIED } }));

    await expect(fetchActiveAlerts({ token: TOKEN, since: null, fetchFn })).resolves.toEqual({
      notModified: false,
      lastModified: MODIFIED,
      alerts: [{ id: 1 }],
    });
    await fetchActiveAlerts({ token: TOKEN, since: MODIFIED, fetchFn });

    const [[url, first], [, second]] = fetchFn.mock.calls;
    expect(url).toBe('https://api.alerts.in.ua/v1/alerts/active.json');
    expect(first.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.headers).not.toHaveProperty('If-Modified-Since');
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(second.headers['If-Modified-Since']).toBe(MODIFIED);
  });

  it('a 304 has no body and is not a failure', async () => {
    const fetchFn = async () => answer(null, { status: 304 });
    await expect(fetchActiveAlerts({ token: TOKEN, since: MODIFIED, fetchFn })).resolves.toEqual({ notModified: true });
  });

  it('an answer without an alerts array is an error', async () => {
    for (const body of [{}, { alerts: null }, [], '<html>maintenance</html>', 'null']) {
      const err = await failure(async () => answer(body));
      expect(err, JSON.stringify(body)).toBeInstanceOf(SourceError);
      expect(err.status).toBe(200);
    }
  });

  it('carries the status and Retry-After of a refusal', async () => {
    const err = await failure(async () => answer('<html>429</html>', { status: 429, headers: { 'Retry-After': '40' } }));
    expect(err).toMatchObject({ status: 429, retryAfterMs: 40_000 });
  });

  it('keeps the token out of what it says', async () => {
    const err = await failure(async () => { throw new TypeError(`invalid header Bearer ${TOKEN}`); });
    expect(err).toBeInstanceOf(SourceError);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain('***');
  });
});

describe('createAlertsUaPoller', () => {
  let poller;
  let began;
  /** { at, since } of every request. */
  let asked;
  let onChange;

  const full = (alerts = [entry('Сумська область', 'oblast')], lastModified = MODIFIED) =>
    ({ notModified: false, lastModified, alerts });
  const unchanged = { notModified: true };
  const refusal = (status, retryAfterMs = null) => new SourceError(`HTTP ${status}`, { status, retryAfterMs });

  /** `reply(n)` answers the n-th request. */
  function start(reply = () => full(), options = {}) {
    poller = createAlertsUaPoller({
      token: TOKEN,
      onChange,
      log: quiet,
      ...options,
      fetchAlerts: async ({ token, since }) => {
        expect(token).toBe(TOKEN);
        asked.push({ at: Date.now() - began, since });
        return reply(asked.length);
      },
    });
    poller.start();
    return poller;
  }

  const fail = (err) => { throw err; };
  const times = () => asked.map((a) => a.at);

  beforeEach(() => {
    vi.useFakeTimers();
    began = Date.now();
    asked = [];
    onChange = vi.fn();
    quiet.error.mockClear();
  });
  afterEach(() => {
    poller?.stop();
    poller = null;
    vi.useRealTimers();
  });

  it('asks every 8 s and reads the last answer', async () => {
    start();
    await tick(MINUTE - 1);
    expect(times()).toEqual([0, 8, 16, 24, 32, 40, 48, 56].map((s) => s * SECOND));
    expect(keys(poller.read().alerts.oblasts)).toEqual(['сумська']);
    expect(poller.read().okAt).toBe(began + 56 * SECOND);
  });

  it('304 is a good answer', async () => {
    start((n) => (n === 1 ? full() : unchanged));
    await tick(2 * MINUTE);
    expect(asked[1].since).toBe(MODIFIED);
    expect(poller.read().okAt).toBe(began + 120 * SECOND);
    expect(keys(poller.read().alerts.oblasts)).toEqual(['сумська']);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('sends no condition after an answer without Last-Modified', async () => {
    start((n) => (n === 2 ? full(undefined, null) : full()));
    await tick(16 * SECOND);
    expect(asked.map((a) => a.since)).toEqual([null, MODIFIED, null]);
  });

  it('a 304 to nothing asked for is not an answer', async () => {
    start(() => unchanged);
    await tick(16 * SECOND);
    expect(poller.read()).toEqual({ alerts: null, okAt: null });
    expect(poller.stats().lastError).toContain('304');
  });

  it('tells of a change in the alerts, not of a new answer', async () => {
    start((n) => {
      if (n < 3) return full();
      return full([entry('Сумська область', 'oblast', { alert_level: 'yellow' })]);
    });
    await tick(8 * SECOND);
    expect(onChange).toHaveBeenCalledTimes(1);
    await tick(16 * SECOND);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('401 is retried every five minutes', async () => {
    start(() => fail(refusal(401)));
    await tick(10 * MINUTE);
    expect(times()).toEqual([0, 5 * MINUTE, 10 * MINUTE]);
  });

  it('403 waits as 401 does', async () => {
    start(() => fail(refusal(403)));
    await tick(5 * MINUTE);
    expect(times()).toEqual([0, 5 * MINUTE]);
  });

  it('429 waits Retry-After, else 60 s', async () => {
    start((n) => {
      if (n === 1) return fail(refusal(429, 30 * SECOND));
      if (n === 2) return fail(refusal(429));
      return full();
    });
    await tick(90 * SECOND);
    expect(times()).toEqual([0, 30 * SECOND, 90 * SECOND]);
  });

  it('missing after 60 s: read().alerts is null, and it is told on time', async () => {
    // The refusal parks the loop, so only the timer can notice.
    start((n) => (n === 1 ? full() : fail(refusal(401))));
    await tick(MINUTE - 1);
    expect(poller.read().alerts).not.toBeNull();
    expect(poller.stats().missing).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);

    await tick(1);
    expect(poller.read()).toEqual({ alerts: null, okAt: null });
    expect(poller.stats()).toEqual({ lastOkAt: began, lastError: 'HTTP 401', missing: true });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('tells when it comes back, even with a 304', async () => {
    start((n) => {
      if (n === 1) return full();
      if (n === 2) return fail(refusal(429, 2 * MINUTE));
      return unchanged;
    });
    await tick(2 * MINUTE + 8 * SECOND);
    expect(poller.read().alerts).not.toBeNull();
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('a broken listener is not a broken source', async () => {
    onChange = vi.fn(() => { throw new Error('listener'); });
    start();
    await tick(0);
    expect(poller.stats()).toEqual({ lastOkAt: began, lastError: null, missing: false });
    expect(quiet.error).toHaveBeenCalled();
  });

  it('without a token asks nothing and says why', async () => {
    const fetchAlerts = vi.fn();
    poller = createAlertsUaPoller({ fetchAlerts, log: quiet });
    poller.start();
    await poller.ready();
    await tick(MINUTE);
    expect(fetchAlerts).not.toHaveBeenCalled();
    expect(poller.read()).toEqual({ alerts: null, okAt: null });
    expect(poller.stats()).toEqual({ lastOkAt: null, lastError: 'немає ALERTS_IN_UA_TOKEN', missing: true });
  });

  it('keeps nothing from a request that ends after stop', async () => {
    let finish;
    start(() => new Promise((resolve) => { finish = resolve; }));
    poller.stop();
    finish(full());
    await tick(MINUTE);
    expect(poller.read()).toEqual({ alerts: null, okAt: null });
    expect(onChange).not.toHaveBeenCalled();
    expect(asked).toHaveLength(1);
  });
});
