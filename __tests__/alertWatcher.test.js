/**
 * The watcher sends unprompted messages about air raids, so its failure modes
 * are the dangerous kind: a false "відбій" from stale data, a restart storm of
 * alerts people already know about, or a flapping feed turned into spam.
 */
import { describe, it, expect, vi } from 'vitest';

import {
  createAlertWatcher,
  formatAlertNotification,
  formatThreatNotification,
  formatAdvisoryNotification,
} from '../neptun/alertWatcher.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const KYIV_OBLAST = resolveRegion('київська область');
const GEO = { oblasts: { type: 'FeatureCollection', features: [] }, raions: { type: 'FeatureCollection', features: [] } };

const alertsFor = (...oblastKeys) => ({
  oblasts: oblastKeys.map((key) => ({ key, name: key, since: '2026-07-20T10:00:00Z' })),
  raions: [],
});

/** Watcher wired to controllable time and data. */
function makeWatcher({ snapshot, confirmOnMs = 0, confirmOffMs = 60_000 } = {}) {
  const notify = vi.fn();
  let clock = 1_000_000;
  const box = { snapshot: snapshot ?? { threats: [], alerts: alertsFor() } };

  const watcher = createAlertWatcher({
    getSnapshot: () => box.snapshot,
    getGeo: async () => GEO,
    notify,
    listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['100', '200'] }],
    confirmOnMs,
    confirmOffMs,
    now: () => clock,
  });

  return {
    watcher,
    notify,
    box,
    advance: (ms) => {
      clock += ms;
    },
  };
}

describe('createAlertWatcher', () => {
  it('requires its dependencies', () => {
    expect(() => createAlertWatcher()).toThrow('getSnapshot is required');
    expect(() => createAlertWatcher({ getSnapshot: () => null })).toThrow('getGeo is required');
    expect(() => createAlertWatcher({ getSnapshot: () => null, getGeo: async () => ({}) }))
      .toThrow('notify is required');
  });

  it('says nothing on the first observation — a restart is not news', async () => {
    const { watcher, notify, box } = makeWatcher();
    box.snapshot = { threats: [], alerts: alertsFor('київська') }; // alert already running

    const result = await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
    expect(result.announced).toHaveLength(0);
    expect(watcher.snapshotStates().get(KYIV_OBLAST.cacheKey)).toMatchObject({ confirmed: true });
  });

  it('announces an alert on the very first tick that sees it', async () => {
    const { watcher, notify, box } = makeWatcher();

    await watcher.tick(); // seed: no alert
    box.snapshot = { threats: [], alerts: alertsFor('київська') };

    // No debounce on the way up — a minute of caution is a minute of warning lost.
    const result = await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(result.announced[0]).toMatchObject({ active: true });
    expect(result.announced[0].chatIds).toEqual(['100', '200']);
  });

  it('does not announce the same state twice', async () => {
    const { watcher, notify, box, advance } = makeWatcher();

    await watcher.tick();
    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    advance(50_000);
    await watcher.tick();
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('makes the all-clear wait, then announces it', async () => {
    const { watcher, notify, box, advance } = makeWatcher();

    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    await watcher.tick(); // seed: alerted

    box.snapshot = { threats: [], alerts: alertsFor() };
    await watcher.tick(); // change seen — must NOT go out yet
    expect(notify).not.toHaveBeenCalled();

    advance(65_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ active: false });
  });

  it('never sends a premature all-clear when the feed flaps', async () => {
    const { watcher, notify, box, advance } = makeWatcher();

    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    await watcher.tick(); // seed: alerted

    box.snapshot = { threats: [], alerts: alertsFor() }; // blip: alert vanishes
    advance(10_000);
    await watcher.tick();

    box.snapshot = { threats: [], alerts: alertsFor('київська') }; // and returns
    advance(10_000);
    await watcher.tick();

    advance(120_000);
    await watcher.tick();

    // The alert never actually ended, so nobody was told it had.
    expect(notify).not.toHaveBeenCalled();
  });

  it('skips the tick entirely when the stream is not fresh', async () => {
    const { watcher, notify, box, advance } = makeWatcher();

    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    await watcher.tick(); // seed: alerted

    // Socket died: getSnapshot returns null. This must NOT read as "відбій".
    box.snapshot = null;
    advance(120_000);
    const result = await watcher.tick();

    expect(result.skipped).toBe('stale');
    expect(notify).not.toHaveBeenCalled();
    expect(watcher.snapshotStates().get(KYIV_OBLAST.cacheKey)).toMatchObject({ confirmed: true });
  });

  it('does no work when nobody is subscribed', async () => {
    const notify = vi.fn();
    const getSnapshot = vi.fn();
    const watcher = createAlertWatcher({
      getSnapshot,
      getGeo: async () => GEO,
      notify,
      listRegions: () => [],
    });

    const result = await watcher.tick();

    expect(result.skipped).toBe('no-subscribers');
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps notifying other regions when one notify throws', async () => {
    const notify = vi.fn().mockRejectedValueOnce(new Error('chat blocked'));
    let clock = 0;
    const kharkiv = resolveRegion('харківська область');
    const box = { snapshot: { threats: [], alerts: alertsFor() } };

    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => GEO,
      notify,
      listRegions: () => [
        { region: KYIV_OBLAST, chatIds: ['1'] },
        { region: kharkiv, chatIds: ['2'] },
      ],
      now: () => clock,
    });

    await watcher.tick();
    box.snapshot = { threats: [], alerts: alertsFor('київська', 'харківська') };
    clock += 1_000;
    const result = await watcher.tick();

    expect(result.announced).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2); // the rejection did not abort the loop
  });

  it('start/stop manage the interval', async () => {
    vi.useFakeTimers();
    try {
      const notify = vi.fn();
      const getSnapshot = vi.fn(() => ({ threats: [], alerts: alertsFor() }));
      const watcher = createAlertWatcher({
        getSnapshot,
        getGeo: async () => GEO,
        notify,
        listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
        intervalMs: 1_000,
      });

      watcher.start();
      watcher.start(); // idempotent
      await vi.advanceTimersByTimeAsync(3_500);
      const calls = getSnapshot.mock.calls.length;
      expect(calls).toBeGreaterThanOrEqual(3);

      watcher.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getSnapshot.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('formatAlertNotification', () => {
  const region = { name: 'Київська область' };

  it('describes an alert with what is flying in the region', () => {
    const text = formatAlertNotification({
      region,
      active: true,
      status: { threatsIn: [{ name: 'БпЛА' }, { name: 'БпЛА' }, { name: 'Ракета' }] },
    });

    expect(stripHtml(text)).toContain('🔴 Повітряна тривога — Київська область');
    expect(text).toContain('<b>Повітряна тривога</b>');
    expect(text).toContain('БпЛА ×2');
    expect(text).toContain('Ракета ×1');
  });

  it('points at the map with a command rather than a mis-declined sentence', () => {
    // "тривога в Київська область" is not grammatical Ukrainian; the locative
    // ("в київській області") can't be derived from the stored name, so the
    // hint uses the command form instead.
    const text = formatAlertNotification({ region, active: true, status: { threatsIn: [] } });

    expect(text).toContain('/map Київська область');
    expect(text).not.toMatch(/тривога в Київська/);
  });

  it('omits the threat line when nothing is in the region', () => {
    const text = formatAlertNotification({ region, active: true, status: { threatsIn: [] } });

    expect(stripHtml(text)).toContain('🔴 Повітряна тривога');
    expect(text).not.toContain('У регіоні:');
  });

  it('is a single short line for the all-clear', () => {
    const text = formatAlertNotification({ region, active: false, status: {} });

    expect(stripHtml(text)).toBe('🟢 Відбій тривоги — Київська область');
  });
});

describe('state across restarts', () => {
  const makeRestartWatcher = ({ initialStates, snapshot, staleStateMs }) => {
    const notify = vi.fn();
    const onStateChange = vi.fn();
    let clock = 10_000_000;
    const box = { snapshot };
    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => GEO,
      notify,
      onStateChange,
      initialStates,
      staleStateMs,
      listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
      now: () => clock,
    });
    return { watcher, notify, onStateChange, box, advance: (ms) => { clock += ms; } };
  };

  it('announces an alert that started while the bot was down', async () => {
    // The gap this closes: a deploy mid-raid used to swallow the notification
    // entirely, leaving subscribers waiting for a push that never came.
    const { watcher, notify } = makeRestartWatcher({
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: 10_000_000 - 60_000 } },
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    const result = await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(result.announced[0]).toMatchObject({ active: true, missedWhileDown: true });
  });

  it('announces an all-clear that happened while the bot was down — after the hold', async () => {
    // A missed тривога goes out on the first tick, but a missed відбій must
    // still survive the confirm-off hold: the first read after boot is exactly
    // when a flapping feed or a half-warm stream is most likely, and a
    // premature all-clear is the costly mistake.
    const { watcher, notify, advance } = makeRestartWatcher({
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: true, at: 10_000_000 - 60_000 } },
      snapshot: { threats: [], alerts: alertsFor() },
    });

    await watcher.tick();
    expect(notify).not.toHaveBeenCalled(); // seen, but not yet trusted

    advance(35_000); // past DEFAULT_CONFIRM_OFF_MS
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ active: false });
  });

  it('cancels the held all-clear if the alert comes back before it is confirmed', async () => {
    const { watcher, notify, box, advance } = makeRestartWatcher({
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: true, at: 10_000_000 - 60_000 } },
      snapshot: { threats: [], alerts: alertsFor() },
    });

    await watcher.tick(); // off observed, hold begins

    // The feed flaps back on before the hold expires — this was never a real
    // відбій, and re-announcing тривога would repeat what subscribers were
    // already told before the restart.
    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    advance(10_000);
    await watcher.tick();
    advance(60_000);
    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
  });

  it('stays silent when nothing changed while the bot was down', async () => {
    const { watcher, notify } = makeRestartWatcher({
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: true, at: 10_000_000 - 60_000 } },
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores state too old to be news', async () => {
    // After a long outage the transitions people missed are history. Firing a
    // burst of them on boot is noise, not warning.
    const { watcher, notify } = makeRestartWatcher({
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: 0 } },
      snapshot: { threats: [], alerts: alertsFor('київська') },
      staleStateMs: 60_000,
    });

    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
  });

  it('seeds silently with no remembered state, and records it', async () => {
    const { watcher, notify, onStateChange } = makeRestartWatcher({
      initialStates: {},
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
    // An entry with no level counts as red — see entryAlertLevel.
    expect(onStateChange).toHaveBeenCalledWith(KYIV_OBLAST.cacheKey, true, expect.any(Number), 'red');
  });

  it('records every confirmed transition so the next boot can reconcile', async () => {
    const notify = vi.fn();
    const onStateChange = vi.fn();
    let clock = 0;
    const box = { snapshot: { threats: [], alerts: alertsFor() } };
    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => GEO,
      notify,
      onStateChange,
      initialStates: {},
      listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
      now: () => clock,
    });

    await watcher.tick(); // seed: quiet
    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    clock += 1_000;
    await watcher.tick(); // alert announced

    expect(onStateChange).toHaveBeenLastCalledWith(KYIV_OBLAST.cacheKey, true, expect.any(Number), 'red');
  });
});

describe('live threat events (missiles / ballistics)', () => {
  const KYIV = resolveRegion('київ'); // city → status computed from coords, no geo needed
  const NO_ALERTS = { oblasts: [], raions: [] };

  const missile = (id, lat, lon, extra = {}) =>
    ({ id, type: 'missile', title: 'Ракета', lat, lon, ...extra });

  function cityWatcher() {
    const notify = vi.fn();
    const box = { snapshot: { threats: [], alerts: NO_ALERTS } };
    let clock = 1_000_000;
    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => ({}),
      notify,
      listRegions: () => [{ region: KYIV, chatIds: ['1'] }],
      now: () => clock,
    });
    return { watcher, notify, box, advance: (ms) => { clock += ms; } };
  }
  const threatEvents = (result) => result.announced.filter((a) => a.kind === 'threat');

  it('announces a missile approaching, even before a formal alert', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick(); // seed empty

    // ~100 km south of Kyiv, heading north → toward the city.
    box.snapshot = { threats: [missile('m1', 49.546, 30.523, { heading: 0, locality: 'Обухів' })], alerts: NO_ALERTS };
    const events = threatEvents(await watcher.tick());

    expect(events).toHaveLength(1);
    expect(events[0].events[0].stage).toBe('near');
    expect(events[0].events[0].threat.name).toBe('Ракета');
  });

  it('does NOT announce a missile that is nearby but heading away', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = { threats: [missile('m2', 49.546, 30.523, { heading: 180 })], alerts: NO_ALERTS }; // heading south
    expect(threatEvents(await watcher.tick())).toHaveLength(0);
  });

  it('announces again when the target enters the region, then stays quiet', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = { threats: [missile('m3', 49.546, 30.523, { heading: 0 })], alerts: NO_ALERTS };
    expect(threatEvents(await watcher.tick())[0].events[0].stage).toBe('near');

    box.snapshot = { threats: [missile('m3', 50.450, 30.523, { heading: 0 })], alerts: NO_ALERTS }; // now overhead
    expect(threatEvents(await watcher.tick())[0].events[0].stage).toBe('in');

    // Still overhead next tick → no repeat.
    expect(threatEvents(await watcher.tick())).toHaveLength(0);
  });

  it('seeds silently — a missile already flying at boot is not re-announced', async () => {
    const { watcher, box } = cityWatcher();
    box.snapshot = { threats: [missile('m4', 49.546, 30.523, { heading: 0 })], alerts: NO_ALERTS };

    expect(threatEvents(await watcher.tick())).toHaveLength(0); // first tick = seed
    // And it's recorded, so it stays quiet afterwards.
    expect(threatEvents(await watcher.tick())).toHaveLength(0);
  });

  it('ignores slow types — a drone overhead gets no live alert', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = { threats: [{ id: 'd1', type: 'uav', title: 'БпЛА', lat: 50.45, lon: 30.523, heading: 0 }], alerts: NO_ALERTS };
    expect(threatEvents(await watcher.tick())).toHaveLength(0);
  });

  it('announces a missile on course beyond the distance gate — minutes count, not kilometres', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    // ~128 km south, past the 120 km gate — and about five minutes from the
    // city at a cruise missile's speed. The distance gate alone kept this quiet.
    box.snapshot = { threats: [missile('m5', 49.293, 30.523, { heading: 0 })], alerts: NO_ALERTS };
    const events = threatEvents(await watcher.tick());
    expect(events).toHaveLength(1);
    expect(events[0].events[0].stage).toBe('near');
  });

  it('ignores a missile beyond the distance gate whose course leads away', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = { threats: [missile('m5', 49.293, 30.523, { heading: 180 })], alerts: NO_ALERTS };
    expect(threatEvents(await watcher.tick())).toHaveLength(0);
  });

  it('summarises several targets appearing at once into one message', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = {
      threats: [
        missile('a', 49.55, 30.40, { heading: 0 }),
        missile('b', 49.55, 30.60, { heading: 0 }),
        { id: 'c', type: 'ballistic', title: 'Балістика', lat: 49.60, lon: 30.52, heading: 0 },
      ],
      alerts: NO_ALERTS,
    };
    const events = threatEvents(await watcher.tick());
    expect(events).toHaveLength(1);          // one message for the region
    expect(events[0].events.length).toBe(3); // covering three targets
  });
});

describe('formatThreatNotification', () => {
  const region = { name: 'Київ' };
  const t = (over = {}) => ({ emoji: '🚀', name: 'Ракета', distanceKm: 80, direction: 'пд', headingWord: 'пн', locality: 'Обухів', ...over });

  it('phrases a single approaching target urgently', () => {
    const text = formatThreatNotification({ region, events: [{ stage: 'near', threat: t() }] });
    expect(stripHtml(text)).toContain('🚀 Ракета — Київ');
    expect(text).toContain('наближається');
    expect(text).toContain('80 км');
    expect(text).toContain('/map Київ');
  });

  it('marks a target that has entered the region', () => {
    const text = formatThreatNotification({ region, events: [{ stage: 'in', threat: t() }] });
    expect(text).toContain('🚨');
    expect(text).toContain('над Обухів');
  });

  it('summarises several targets with correct Ukrainian plural', () => {
    const two = formatThreatNotification({ region, events: [
      { stage: 'near', threat: t() }, { stage: 'near', threat: t({ name: 'Балістика', emoji: '💥' }) },
    ] });
    expect(two).toContain('2 цілі');

    const five = formatThreatNotification({ region, events: Array.from({ length: 5 }, () => ({ stage: 'near', threat: t() })) });
    expect(five).toContain('5 цілей');
  });
});

describe('wake() and re-entrancy (faster reaction)', () => {
  it('coalesces a burst of wakes into a single tick', async () => {
    vi.useFakeTimers();
    try {
      const getSnapshot = vi.fn(async () => ({ threats: [], alerts: alertsFor() }));
      const watcher = createAlertWatcher({
        getSnapshot, getGeo: async () => GEO, notify: vi.fn(),
        listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
        minTickGapMs: 2_000,
      });

      watcher.wake(); watcher.wake(); watcher.wake(); // a burst of upserts
      await vi.advanceTimersByTimeAsync(2_100);

      expect(getSnapshot).toHaveBeenCalledTimes(1); // one tick, not three
    } finally {
      vi.useRealTimers();
    }
  });

  it('throttles a wake that arrives right after a tick', async () => {
    vi.useFakeTimers();
    try {
      const getSnapshot = vi.fn(async () => ({ threats: [], alerts: alertsFor() }));
      const watcher = createAlertWatcher({
        getSnapshot, getGeo: async () => GEO, notify: vi.fn(),
        listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
        minTickGapMs: 2_000,
      });

      await watcher.tick();                 // establishes lastTickAt
      expect(getSnapshot).toHaveBeenCalledTimes(1);

      watcher.wake();                        // just after a tick → must wait
      await vi.advanceTimersByTimeAsync(500);
      expect(getSnapshot).toHaveBeenCalledTimes(1); // not yet
      await vi.advanceTimersByTimeAsync(1_600);
      expect(getSnapshot).toHaveBeenCalledTimes(2); // fired after the gap
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an overlapping tick instead of running two at once', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const getSnapshot = vi.fn(async () => { await gate; return { threats: [], alerts: alertsFor() }; });
    const watcher = createAlertWatcher({
      getSnapshot, getGeo: async () => GEO, notify: vi.fn(),
      listRegions: () => [{ region: KYIV_OBLAST, chatIds: ['1'] }],
    });

    const first = watcher.tick();            // starts, blocks on the gate
    const second = await watcher.tick();     // arrives mid-flight
    expect(second).toMatchObject({ skipped: 'busy' });

    release();
    await first;
    expect(getSnapshot).toHaveBeenCalledTimes(1); // the busy one never fetched
  });
});

describe('advisories — a warning is not a missile', () => {
  const KYIV = resolveRegion('київ');
  const NO_ALERTS = { oblasts: [], raions: [] };
  // NEPTUN places a ballistic advisory for a city on the city itself.
  const advisory = (id, extra = {}) => ({
    id, type: 'ballistic', title: 'Балістична загроза', lat: 50.45, lon: 30.52,
    explanationShort: 'Висока ймовірність балістичного удару — реагуйте негайно.', ...extra,
  });

  function cityWatcher({ advisoryQuietMs } = {}) {
    const notify = vi.fn();
    const box = { snapshot: { threats: [], alerts: NO_ALERTS } };
    let clock = 1_000_000;
    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => ({}),
      notify,
      listRegions: () => [{ region: KYIV, chatIds: ['1'] }],
      ...(advisoryQuietMs !== undefined ? { advisoryQuietMs } : {}),
      now: () => clock,
    });
    return { watcher, notify, box, advance: (ms) => { clock += ms; } };
  }
  const ofKind = (result, kind) => result.announced.filter((a) => a.kind === kind);

  it('announces a ballistic advisory as an advisory, never as an approaching target', async () => {
    const { watcher, box } = cityWatcher();
    await watcher.tick();

    box.snapshot = { threats: [advisory('adv1')], alerts: NO_ALERTS };
    const result = await watcher.tick();

    expect(ofKind(result, 'threat')).toHaveLength(0);
    const advisories = ofKind(result, 'advisory');
    expect(advisories).toHaveLength(1);
    expect(advisories[0].events[0].threat.name).toBe('Загроза балістики');
    expect(formatAdvisoryNotification(advisories[0])).not.toContain('наближається');
  });

  it('says it once — a re-issued track id inside the quiet window is silent', async () => {
    const { watcher, notify, box, advance } = cityWatcher({ advisoryQuietMs: 60_000 });
    await watcher.tick();

    box.snapshot = { threats: [advisory('adv1')], alerts: NO_ALERTS };
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    // The feed drops the track and issues the same warning under a new id.
    box.snapshot = { threats: [], alerts: NO_ALERTS };
    advance(10_000);
    await watcher.tick();
    box.snapshot = { threats: [advisory('adv2')], alerts: NO_ALERTS };
    advance(10_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    // Well after the window, a new advisory is news again.
    box.snapshot = { threats: [], alerts: NO_ALERTS };
    advance(70_000);
    await watcher.tick();
    box.snapshot = { threats: [advisory('adv3')], alerts: NO_ALERTS };
    advance(1_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('seeds silently, and does not start a quiet window nobody was warned in', async () => {
    const { watcher, notify, box, advance } = cityWatcher({ advisoryQuietMs: 60_000 });
    box.snapshot = { threats: [advisory('adv1')], alerts: NO_ALERTS };
    await watcher.tick(); // seed
    expect(notify).not.toHaveBeenCalled();

    // The same track a tick later is still not news…
    advance(5_000);
    await watcher.tick();
    expect(notify).not.toHaveBeenCalled();

    // …but a new warning is: nothing shows the earlier one ever went out, and
    // starting the window at boot silenced it for half an hour after a restart.
    box.snapshot = { threats: [advisory('adv2')], alerts: NO_ALERTS };
    advance(5_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: 'advisory' });
  });

  it('offers an advisory for a neighbouring place as nearby — further out only to the maximum mode', async () => {
    const { watcher, notify, box } = cityWatcher();
    await watcher.tick();
    box.snapshot = { threats: [advisory('far', { lat: 49.55, lon: 30.52, locality: 'Біла Церква' })], alerts: NO_ALERTS }; // ~100 km south
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    const event = notify.mock.calls[0][0];
    expect(event.events[0]).toMatchObject({ tier: 'max', nearby: true });
    expect(stripHtml(formatAdvisoryNotification(event))).toContain('Оголошено поруч: Біла Церква');
  });

  it('offers an advisory just outside the region to everyone but the calm mode', async () => {
    const { watcher, notify, box } = cityWatcher();
    await watcher.tick();
    box.snapshot = { threats: [advisory('close', { lat: 49.75, lon: 30.52 })], alerts: NO_ALERTS }; // ~78 km south
    await watcher.tick();
    expect(notify.mock.calls[0][0].events[0]).toMatchObject({ tier: 'standard', nearby: true });
  });

  it('ignores an advisory far from the region — a Kharkiv risk is not Kyiv news', async () => {
    const { watcher, notify, box } = cityWatcher();
    await watcher.tick();
    box.snapshot = { threats: [advisory('kharkiv', { lat: 49.99, lon: 36.23 })], alerts: NO_ALERTS };
    await watcher.tick();
    expect(notify).not.toHaveBeenCalled();
  });

  it('says a warning for the region itself even after a nearby one', async () => {
    const { watcher, notify, box, advance } = cityWatcher();
    await watcher.tick();
    box.snapshot = { threats: [advisory('close', { lat: 49.75, lon: 30.52 })], alerts: NO_ALERTS };
    await watcher.tick();
    advance(5_000);
    box.snapshot = { threats: [advisory('close', { lat: 49.75, lon: 30.52 }), advisory('here')], alerts: NO_ALERTS };
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0].events[0]).toMatchObject({ tier: 'calm' });
  });

  it('no longer treats a MiG-31K as a target approaching the region', async () => {
    const { watcher, notify, box } = cityWatcher();
    await watcher.tick();
    box.snapshot = { threats: [{ id: 'mig', type: 'mig31k', title: 'МіГ-31К', lat: 50.45, lon: 30.52, heading: 0 }], alerts: NO_ALERTS };
    await watcher.tick();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('formatAdvisoryNotification', () => {
  const region = { name: 'Київ' };
  const threat = { emoji: '💥', name: 'Загроза балістики', type: 'ballistic', explanationShort: 'Висока ймовірність балістичного удару.' };

  it('reads as a warning about a risk, with NEPTUN\'s own words and the map hint', () => {
    const text = formatAdvisoryNotification({ region, events: [{ threat }] });
    expect(stripHtml(text)).toContain('⚠️ 💥 Загроза балістики — Київ');
    expect(text).toContain('Висока ймовірність балістичного удару.');
    expect(text).toContain('не зафіксований пуск');
    expect(text).toContain('/map Київ');
    expect(stripHtml(text)).not.toMatch(/над Київ|наближається|км/);
  });

  it('copes without an explanation', () => {
    const text = formatAdvisoryNotification({ region, events: [{ threat: { ...threat, explanationShort: '' } }] });
    expect(text.split('\n').filter(Boolean)[1]).toContain('попередження про ризик');
  });
});

describe('destination-flagged targets', () => {
  // NEPTUN sets `destination` when the point is where the target is *heading*.
  const region = { name: 'Київ' };
  const t = (over = {}) => ({ emoji: '🚀', name: 'Ракета', distanceKm: 40, direction: 'пд', headingWord: 'пн', locality: 'Обухів', ...over });

  it('says "курсом на", not "над", for a point that is the destination', () => {
    const inText = formatThreatNotification({ region, events: [{ stage: 'in', threat: t({ destination: true }) }] });
    expect(inText).toContain('курсом на Обухів');
    expect(inText).not.toContain('над Обухів');

    const nearText = formatThreatNotification({ region, events: [{ stage: 'near', threat: t({ destination: true }) }] });
    expect(nearText).toContain('курсом на Обухів');
    expect(nearText).not.toContain('курс пн');
  });

  it('hedges an approximate position', () => {
    const text = formatThreatNotification({ region, events: [{ stage: 'in', threat: t({ approx: true }) }] });
    expect(text).toContain('у районі Обухів');
  });
});

describe('notification policy fixes', () => {
  const KYIV = resolveRegion('київ');
  const NO_ALERTS = { oblasts: [], raions: [] };
  const missile = (id, lat, lon, extra = {}) => ({ id, type: 'missile', title: 'Ракета', lat, lon, ...extra });
  const yellowOblast = () => ({
    oblasts: [{ key: 'київська', name: 'київська', since: '2026-07-20T10:00:00Z', level: 'yellow' }],
    raions: [],
  });

  function boxWatcher({ regions, snapshot, initialStates = null, lastAliveAt = null, staleStateMs, geo = GEO, clock: start = 10_000_000 } = {}) {
    const notify = vi.fn();
    let clock = start;
    const box = { snapshot: snapshot ?? { threats: [], alerts: NO_ALERTS }, regions };
    const watcher = createAlertWatcher({
      getSnapshot: () => box.snapshot,
      getGeo: async () => geo,
      notify,
      initialStates,
      lastAliveAt,
      staleStateMs,
      confirmOffMs: 30_000,
      listRegions: () => box.regions,
      now: () => clock,
    });
    return { watcher, notify, box, advance: (ms) => { clock += ms; }, now: () => clock };
  }
  const kinds = (result, kind) => result.announced.filter((a) => a.kind === kind);

  it('reconciles after a short outage even if the region has been quiet for days', async () => {
    // The state's `at` is the last transition. A region quiet since yesterday
    // has an old `at` and perfectly current state; an alert that began during
    // a two-minute deploy must still go out.
    const { watcher } = boxWatcher({
      regions: [{ region: KYIV_OBLAST, chatIds: ['1'] }],
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: 0 } },
      lastAliveAt: 10_000_000 - 120_000,
      staleStateMs: 6 * 3600_000,
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    const result = await watcher.tick();
    expect(kinds(result, 'alert')[0]).toMatchObject({ active: true, missedWhileDown: true });
  });

  it('does not reconcile after a long outage, however recent the remembered state', async () => {
    const { watcher, notify } = boxWatcher({
      regions: [{ region: KYIV_OBLAST, chatIds: ['1'] }],
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: 10_000_000 - 60_000 } },
      lastAliveAt: 10_000_000 - 7 * 3600_000,
      staleStateMs: 6 * 3600_000,
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    await watcher.tick();
    expect(notify).not.toHaveBeenCalled();
  });

  it('uses the remembered state only on the first tick after boot', async () => {
    // A region first subscribed an hour after the restart is not a region the
    // bot was watching when it went down.
    const { watcher, notify, box, advance } = boxWatcher({
      regions: [{ region: KYIV, chatIds: ['1'] }],
      initialStates: { [KYIV_OBLAST.cacheKey]: { confirmed: false, at: 10_000_000 - 60_000 } },
      lastAliveAt: 10_000_000 - 60_000,
      snapshot: { threats: [], alerts: alertsFor('київська') },
    });

    await watcher.tick();
    advance(3600_000);
    box.regions = [...box.regions, { region: KYIV_OBLAST, chatIds: ['2'] }];
    const result = await watcher.tick();

    expect(kinds(result, 'alert')).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('a region re-subscribed after its alert ended starts fresh — no late відбій', async () => {
    const { watcher, notify, box, advance } = boxWatcher({
      regions: [{ region: KYIV_OBLAST, chatIds: ['1'] }],
    });
    await watcher.tick(); // seed: quiet
    box.snapshot = { threats: [], alerts: alertsFor('київська') };
    advance(1000);
    await watcher.tick(); // тривога
    expect(notify).toHaveBeenCalledTimes(1);

    box.regions = []; // unsubscribed
    advance(1000);
    await watcher.tick();
    box.snapshot = { threats: [], alerts: NO_ALERTS }; // the alert ends while nobody listens
    advance(5 * 3600_000);
    box.regions = [{ region: KYIV_OBLAST, chatIds: ['1'] }];
    await watcher.tick();
    advance(40_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a missing level on a running yellow alert is not "посилено до червоного"', async () => {
    const { watcher, notify, box, advance } = boxWatcher({ regions: [{ region: KYIV_OBLAST, chatIds: ['1'] }] });
    await watcher.tick();
    box.snapshot = { threats: [], alerts: yellowOblast() };
    advance(1000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ level: 'yellow' });

    box.snapshot = { threats: [], alerts: alertsFor('київська') }; // same alert, level field gone
    for (let k = 0; k < 3; k += 1) {
      advance(40_000);
      await watcher.tick();
    }
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('never says "червоний рівень" for a level the feed did not state', () => {
    const text = stripHtml(formatAlertNotification({
      region: KYIV_OBLAST,
      active: true,
      level: 'red',
      previousLevel: 'yellow',
      status: { alertActive: true, alertLevel: 'red', alertLevelKnown: false, threatsIn: [] },
    }));
    expect(text).not.toMatch(/червон/i);
    expect(text).toContain('Повітряна тривога');
  });

  it('names the districts when only part of the oblast is under alert', () => {
    const text = stripHtml(formatAlertNotification({
      region: KYIV_OBLAST,
      active: true,
      level: 'red',
      status: {
        alertActive: true,
        alertScope: 'raions',
        alertLevel: 'red',
        alertLevelKnown: true,
        alertedRaions: ['Бучанський', 'Обухівський', 'Броварський', 'Фастівський', 'Вишгородський', 'Білоцерківський', 'Бориспільський']
          .map((name) => ({ name, key: name.toLowerCase() })),
        threatsIn: [],
      },
    }));
    expect(text).toContain('Лише райони: Бучанський, Обухівський, Броварський, Фастівський, Вишгородський');
    expect(text).toContain('та ще 2');
    expect(text).not.toContain('Білоцерківський');
  });

  it('does not re-announce a missile that flickers out of a read and back', async () => {
    // Stream and REST reads alternate; a track missing from one of them, or a
    // heading that swings out of the cone and back, is the same missile.
    const { watcher, box, advance } = boxWatcher({ regions: [{ region: KYIV, chatIds: ['1'] }] });
    await watcher.tick();

    const near = { threats: [missile('m1', 49.546, 30.523, { heading: 0 })], alerts: NO_ALERTS };
    box.snapshot = near;
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);

    box.snapshot = { threats: [], alerts: NO_ALERTS }; // dropped out of one read
    advance(8_000);
    await watcher.tick();
    box.snapshot = near;
    advance(8_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);

    box.snapshot = { threats: [missile('m1', 49.546, 30.523, { heading: 90 })], alerts: NO_ALERTS }; // swung away
    advance(8_000);
    await watcher.tick();
    box.snapshot = near; // and back
    advance(8_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);

    // Entering the region is still news.
    box.snapshot = { threats: [missile('m1', 50.45, 30.523, { heading: 0 })], alerts: NO_ALERTS };
    advance(8_000);
    expect(kinds(await watcher.tick(), 'threat')[0].events[0].stage).toBe('in');
  });

  it('forgets a target id once it has been gone for a while', async () => {
    const { watcher, box, advance } = boxWatcher({ regions: [{ region: KYIV, chatIds: ['1'] }] });
    await watcher.tick();
    const near = { threats: [missile('m9', 49.546, 30.523, { heading: 0 })], alerts: NO_ALERTS };
    box.snapshot = near;
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);

    box.snapshot = { threats: [], alerts: NO_ALERTS };
    advance(11 * 60_000);
    await watcher.tick();
    box.snapshot = near;
    advance(1_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);
  });

  it('holds back repeat KAB messages for an oblast for ten minutes and counts them', async () => {
    // A front-line oblast sees dozens of glide bombs an hour; one message per
    // bomb buries everything else. The first goes out, the rest within ten
    // minutes are counted and named in the next message.
    const kab = (id) => ({
      id, type: 'kab', title: 'КАБ — по області', region: 'Київська область', district: '',
      locality: 'Київська область', lat: 50.4, lon: 30.5, heading: null, count: 1,
      status: 'active', positionQuality: 'approx', lifecycle: 'uncertain', areaOnly: true,
    });
    // A square standing in for Київська область, so a located KAB is "in" it.
    const geo = {
      ...GEO,
      oblasts: { type: 'FeatureCollection', features: [{
        type: 'Feature',
        properties: { key: 'київська' },
        geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
      }] },
    };
    const { watcher, box, advance } = boxWatcher({ regions: [{ region: KYIV_OBLAST, chatIds: ['1'] }], geo });
    await watcher.tick(); // seed: nothing in the air yet

    box.snapshot = { threats: [kab('k1')], alerts: NO_ALERTS };
    advance(5_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(1);

    box.snapshot = { threats: [kab('k1'), kab('k2')], alerts: NO_ALERTS };
    advance(60_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);

    // k1 located more precisely inside the window: the same bomb, not another.
    box.snapshot = { threats: [{ ...kab('k1'), areaOnly: false, positionQuality: 'exact' }, kab('k2')], alerts: NO_ALERTS };
    advance(60_000);
    expect(kinds(await watcher.tick(), 'threat')).toHaveLength(0);

    box.snapshot = { threats: [kab('k1'), kab('k2'), kab('k3')], alerts: NO_ALERTS };
    advance(10 * 60_000);
    const later = kinds(await watcher.tick(), 'threat');
    expect(later).toHaveLength(1);
    expect(later[0].heldKab).toBe(1);
    expect(formatThreatNotification(later[0])).toContain('Також 1 КАБ по області');
  });
});
