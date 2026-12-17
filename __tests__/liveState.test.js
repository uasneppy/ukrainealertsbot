/**
 * The map must agree with the API. The stream's freshness clock is reset by
 * heartbeat and pong, so a socket that is alive but has missed an update looks
 * perfectly healthy while its state is wrong — and it used to be preferred over
 * the API for every reply, with nothing to reconcile the drift.
 */
import { describe, it, expect, vi } from 'vitest';

import { createSnapshotSource, DEFAULT_STREAM_FALLBACK_MS, DEFAULT_REST_STALE_MS } from '../neptun/liveState.js';

const API_STATE = {
  threats: [{ id: 'api-1', type: 'ballistic', lat: 50, lon: 30 }],
  alerts: { oblasts: [{ key: 'київська' }], raions: [] },
};

const STREAM_STATE = {
  threats: [{ id: 'stale-1', type: 'uav', lat: 49, lon: 24 }],
  alerts: { oblasts: [], raions: [] },
};

const silence = { warn: () => {} };

function make({ fetchSnapshot, streamAge = 0, streamHasData = true, ...rest } = {}) {
  return createSnapshotSource({
    fetchSnapshot: fetchSnapshot ?? (async () => API_STATE),
    getState: () => STREAM_STATE,
    hasSnapshot: () => streamHasData,
    streamAgeMs: () => streamAge,
    log: silence,
    ...rest,
  });
}

describe('createSnapshotSource', () => {
  it('validates its dependencies', () => {
    expect(() => createSnapshotSource()).toThrow('fetchSnapshot is required');
    expect(() => createSnapshotSource({ fetchSnapshot: () => {} })).toThrow('getState is required');
  });

  it('reads the API even when the stream is connected and fresh', async () => {
    // The regression: a healthy socket meant the API was never consulted, so a
    // drifted stream was served indefinitely.
    const fetchSnapshot = vi.fn(async () => API_STATE);
    const source = make({ fetchSnapshot, streamAge: 0, streamHasData: true });

    const snapshot = await source.get();

    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.source).toBe('api');
    expect(snapshot.threats[0].id).toBe('api-1');
  });

  it('fetches again on every request — no time-based caching of the data', async () => {
    const fetchSnapshot = vi.fn(async () => API_STATE);
    const source = make({ fetchSnapshot });

    await source.get();
    await source.get();
    await source.get();

    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it('shares one request between concurrent callers', async () => {
    let resolveFetch;
    const fetchSnapshot = vi.fn(() => new Promise((r) => { resolveFetch = () => r(API_STATE); }));
    const source = make({ fetchSnapshot });

    const all = Promise.all([source.get(), source.get(), source.get()]);
    // The fetch is kicked off in a microtask, so wait for it to actually start.
    await vi.waitFor(() => expect(fetchSnapshot).toHaveBeenCalled());
    resolveFetch();
    const results = await all;

    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.threats[0].id === 'api-1')).toBe(true);
  });

  it('starts a new request once the shared one has settled', async () => {
    const fetchSnapshot = vi.fn(async () => API_STATE);
    const source = make({ fetchSnapshot });

    await Promise.all([source.get(), source.get()]);
    await source.get();

    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('falls back to stream state when the API is unreachable', async () => {
    const source = make({
      fetchSnapshot: async () => { throw new Error('ECONNREFUSED'); },
      streamAge: 5_000,
      streamHasData: true,
    });

    const snapshot = await source.get();

    expect(snapshot.source).toBe('stream');
    expect(snapshot.threats[0].id).toBe('stale-1');
  });

  it('refuses stale stream state when the API is unreachable', async () => {
    const source = make({
      fetchSnapshot: async () => { throw new Error('ECONNREFUSED'); },
      streamAge: DEFAULT_STREAM_FALLBACK_MS + 1,
      streamHasData: true,
    });

    // Better to say "не вдалося" than to draw a map from state this old.
    await expect(source.get()).rejects.toThrow('ECONNREFUSED');
  });

  it('throws when the API fails and the stream never had data', async () => {
    const source = make({
      fetchSnapshot: async () => { throw new Error('boom'); },
      streamHasData: false,
    });

    await expect(source.get()).rejects.toThrow('boom');
  });

  it('surfaces a synchronous throw as a rejection', async () => {
    const source = make({
      fetchSnapshot: () => { throw new Error('sync boom'); },
      streamHasData: false,
    });

    await expect(source.get()).rejects.toThrow('sync boom');
  });

  it('does not wedge after a failure', async () => {
    let attempt = 0;
    const source = make({
      fetchSnapshot: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('transient');
        return API_STATE;
      },
      streamHasData: false,
    });

    await expect(source.get()).rejects.toThrow('transient');
    await expect(source.get()).resolves.toMatchObject({ source: 'api' });
  });

  it('getOrNull returns null instead of throwing', async () => {
    const source = make({
      fetchSnapshot: async () => { throw new Error('boom'); },
      streamHasData: false,
    });

    await expect(source.getOrNull()).resolves.toBeNull();
  });

  it('normalises a partial API response', async () => {
    const source = make({ fetchSnapshot: async () => ({}) });

    const snapshot = await source.get();

    expect(snapshot.threats).toEqual([]);
    expect(snapshot.alerts).toEqual({ oblasts: [], raions: [] });
  });
});

describe('createSnapshotSource — how old the API answer is', () => {
  const NOW = Date.parse('2026-09-24T12:00:00Z');
  const at = (ms) => new Date(NOW - ms).toISOString();

  it('serves a snapshot NEPTUN built seconds ago', async () => {
    const source = make({ fetchSnapshot: async () => ({ ...API_STATE, serverTime: at(4_000) }), now: () => NOW });
    await expect(source.get()).resolves.toMatchObject({ source: 'api' });
  });

  it('treats a snapshot far older than the CDN window as no answer at all', async () => {
    // Cloudflare serving yesterday's sky while the origin is down: fast, 200,
    // and a picture of the past.
    const stale = async () => ({ ...API_STATE, serverTime: at(DEFAULT_REST_STALE_MS + 1_000) });

    const withStream = make({ fetchSnapshot: stale, now: () => NOW, streamAge: 5_000 });
    await expect(withStream.get()).resolves.toMatchObject({ source: 'stream' });

    const withoutStream = make({ fetchSnapshot: stale, now: () => NOW, streamHasData: false });
    await expect(withoutStream.get()).rejects.toThrow(/s old/);
  });
});

describe('createSnapshotSource — alerts from the newer side', () => {
  const streamWith = (alerts) => ({ ...STREAM_STATE, alerts });

  it('keeps the socket\'s alerts when they are newer than the cached REST copy', async () => {
    // The CDN caches /alerts on its own; an alert that just ended would come
    // back from it for one read — long enough for the watcher to announce it.
    const source = createSnapshotSource({
      fetchSnapshot: async () => ({ threats: [], alerts: { oblasts: [{ key: 'київська' }], raions: [], version: 100 } }),
      getState: () => streamWith({ oblasts: [], raions: [], version: 160 }),
      hasSnapshot: () => true,
      streamAgeMs: () => 1_000,
      log: silence,
    });

    const snapshot = await source.get();
    expect(snapshot.source).toBe('api');
    expect(snapshot.alerts).toEqual({ oblasts: [], raions: [], version: 160 });
  });

  it('keeps REST when it is newer — the socket may have missed an alerts frame', async () => {
    const rest = { oblasts: [{ key: 'київська' }], raions: [], version: 200 };
    const source = createSnapshotSource({
      fetchSnapshot: async () => ({ threats: [], alerts: rest }),
      getState: () => streamWith({ oblasts: [], raions: [], version: 160 }),
      hasSnapshot: () => true,
      streamAgeMs: () => 1_000,
      log: silence,
    });
    expect((await source.get()).alerts).toBe(rest);
  });

  it('keeps REST as the authority when either side has no version', async () => {
    const rest = { oblasts: [], raions: [] };
    const source = createSnapshotSource({
      fetchSnapshot: async () => ({ threats: [], alerts: rest }),
      getState: () => streamWith({ oblasts: [{ key: 'київська' }], raions: [], version: 999 }),
      hasSnapshot: () => true,
      streamAgeMs: () => 1_000,
      log: silence,
    });
    expect((await source.get()).alerts).toBe(rest);
  });
});

describe('createSnapshotSource — a server clock that disagrees with NEPTUN', () => {
  const NOW = Date.parse('2026-12-17T20:00:00Z');
  const SKEW = 180_000; // our clock is three minutes ahead of NEPTUN's
  const feedIso = (localMs, agoMs = 0) => new Date(localMs - SKEW - agoMs).toISOString();

  function skewed() {
    let clock = NOW;
    const source = make({
      // A ballistic NEPTUN updated one minute ago by its own clock.
      fetchSnapshot: async () => ({
        threats: [{ id: 'b1', type: 'ballistic', lat: 50, lon: 30, updatedAt: feedIso(clock, 60_000) }],
        alerts: { oblasts: [], raions: [] },
        serverTime: feedIso(clock, 1_000),
      }),
      now: () => clock,
      streamHasData: false,
    });
    return { source, advance: (ms) => { clock += ms; } };
  }

  it('still rejects the first answer: one copy cannot tell skew from staleness', async () => {
    const { source } = skewed();
    await expect(source.get()).rejects.toThrow(/s old/);
  });

  it('serves the API again once the feed is seen to move, ages by NEPTUN\'s clock and says how far off ours is', async () => {
    const { source, advance } = skewed();
    await source.get().catch(() => {});
    advance(5_000);

    const snapshot = await source.get();

    expect(snapshot.source).toBe('api');
    expect(snapshot.skewMs).toBe(SKEW + 1_000);
    // By our clock the missile was last heard of four minutes ago — past the
    // three-minute mark where it would fade and stop being announced.
    expect(snapshot.threats[0].stale).toBeUndefined();
    expect(source.skewMs()).toBe(SKEW + 1_000);
  });

  it('is not fooled by a CDN that repeats one old copy', async () => {
    let clock = NOW;
    const frozen = new Date(NOW - 1_000).toISOString();
    const source = make({
      fetchSnapshot: async () => ({ ...API_STATE, serverTime: frozen }),
      now: () => clock,
      streamHasData: false,
    });
    await expect(source.get()).resolves.toMatchObject({ source: 'api' });
    clock += DEFAULT_REST_STALE_MS + 5_000;
    await expect(source.get()).rejects.toThrow(/s old/);
  });
});

describe('createSnapshotSource — what the answer says about itself', () => {
  const NOW = Date.parse('2026-12-17T20:00:00Z');

  it('carries when NEPTUN built it and how old that is', async () => {
    const source = make({
      fetchSnapshot: async () => ({ ...API_STATE, serverTime: new Date(NOW - 7_000).toISOString() }),
      now: () => NOW,
    });
    await expect(source.get()).resolves.toMatchObject({ source: 'api', dataAt: NOW - 7_000, dataAgeMs: 7_000, skewMs: 0 });
  });

  it('dates the fallback by the last traffic on the socket', async () => {
    const source = make({
      fetchSnapshot: async () => { throw new Error('down'); },
      now: () => NOW,
      streamAge: 12_000,
    });
    await expect(source.get()).resolves.toMatchObject({ source: 'stream', dataAt: NOW - 12_000, dataAgeMs: 12_000 });
  });

  it('leaves the time out when the API gives none', async () => {
    const source = make({ now: () => NOW });
    const snapshot = await source.get();
    expect(snapshot.dataAt).toBeNull();
    expect(snapshot.dataAgeMs).toBeNull();
  });
});
