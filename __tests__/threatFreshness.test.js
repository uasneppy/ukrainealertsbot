/**
 * "It shows threats that are no longer there." NEPTUN keeps a track in its
 * list until its sources go quiet, and the bot drew every listed track as if
 * it were happening now — a ballistic missile from twenty minutes ago still
 * sat on the map and in "у регіоні".
 */
import { describe, it, expect } from 'vitest';

import {
  threatFreshness,
  freshThreats,
  threatAgeMs,
  formatAge,
  FRESHNESS_BY_TYPE,
  createFirstSeen,
} from '../neptun/threatFreshness.js';
import { createSnapshotSource, createWatcherSource } from '../neptun/liveState.js';
import { buildRegionStatus, formatRegionReport } from '../neptun/regionContext.js';

const NOW = Date.parse('2026-12-15T22:30:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
const threat = (type, ageMin, extra = {}) => ({
  id: `${type}-${ageMin}`, type, lat: 50.45, lon: 30.52, title: type, updatedAt: minutesAgo(ageMin), ...extra,
});

describe('threatFreshness', () => {
  it('keeps a just-updated threat live', () => {
    expect(threatFreshness(threat('ballistic', 0.5), NOW)).toBe('live');
    expect(threatFreshness(threat('uav', 5), NOW)).toBe('live');
  });

  it('drops a ballistic missile nobody has reported for ten minutes', () => {
    expect(threatFreshness(threat('ballistic', 10), NOW)).toBe('gone');
  });

  it('gives slow drones far longer than fast missiles before calling them gone', () => {
    expect(threatFreshness(threat('uav', 20), NOW)).toBe('stale');
    expect(threatFreshness(threat('ballistic', 20), NOW)).toBe('gone');
    expect(FRESHNESS_BY_TYPE.uav.dropMs).toBeGreaterThan(FRESHNESS_BY_TYPE.ballistic.dropMs);
  });

  it('marks a quiet-but-plausible track stale rather than hiding it', () => {
    expect(threatFreshness(threat('missile', 10), NOW)).toBe('stale');
  });

  it('follows NEPTUN status: resolved is gone, stale is stale', () => {
    expect(threatFreshness(threat('uav', 1, { status: 'resolved' }), NOW)).toBe('gone');
    expect(threatFreshness(threat('uav', 1, { status: 'stale' }), NOW)).toBe('stale');
  });

  it('never hides a threat it cannot date', () => {
    expect(threatFreshness({ id: 'x', type: 'missile', lat: 1, lon: 1 }, NOW)).toBe('live');
  });

  it('dates a track by its newest timestamp', () => {
    const t = threat('kab', 30, { confirmedAt: minutesAgo(2) });
    expect(threatAgeMs(t, NOW)).toBe(2 * 60_000);
    expect(threatFreshness(t, NOW)).toBe('live');
  });

  it('freshThreats drops gone tracks, flags stale ones and clears an old flag', () => {
    const out = freshThreats([
      threat('ballistic', 1),
      threat('ballistic', 15),
      threat('missile', 10),
      threat('uav', 2, { stale: true }),
    ], NOW);
    expect(out.map((t) => t.id)).toEqual(['ballistic-1', 'missile-10', 'uav-2']);
    expect(out[1].stale).toBe(true);
    expect(out[2].stale).toBeUndefined();
  });

  it('formats ages in Ukrainian', () => {
    expect(formatAge(10_000)).toBe('щойно');
    expect(formatAge(12 * 60_000)).toBe('12 хв тому');
    expect(formatAge(65 * 60_000)).toBe('1 год 5 хв тому');
  });
});

describe('live sources apply freshness', () => {
  const snapshot = {
    serverTime: new Date(NOW).toISOString(),
    threats: [threat('ballistic', 1), threat('ballistic', 25)],
    alerts: { oblasts: [], raions: [] },
  };

  it('the map/region source never serves a long-gone track', async () => {
    const source = createSnapshotSource({
      fetchSnapshot: async () => snapshot,
      getState: () => ({ threats: [], alerts: {} }),
      hasSnapshot: () => false,
      streamAgeMs: () => Infinity,
      now: () => NOW,
      log: { warn: () => {} },
    });
    const { threats } = await source.get();
    expect(threats.map((t) => t.id)).toEqual(['ballistic-1']);
  });

  it('the stream fallback is aged the same way', async () => {
    const source = createSnapshotSource({
      fetchSnapshot: async () => { throw new Error('down'); },
      getState: () => snapshot,
      hasSnapshot: () => true,
      streamAgeMs: () => 0,
      now: () => NOW,
      log: { warn: () => {} },
    });
    const { threats } = await source.get();
    expect(threats.map((t) => t.id)).toEqual(['ballistic-1']);
  });

  it('the watcher stream path is aged the same way', async () => {
    const watcher = createWatcherSource({
      apiSource: { getOrNull: async () => null },
      getState: () => snapshot,
      hasSnapshot: () => true,
      streamAgeMs: () => 0,
      now: () => NOW,
      reconcileMs: Infinity,
    });
    // First call reconciles (lastReconcileAt starts at 0) and REST is null → stream.
    const { threats } = await watcher.get();
    expect(threats.map((t) => t.id)).toEqual(['ballistic-1']);
  });
});

describe('region text says how old a quiet track is', () => {
  it('appends "оновлено N хв тому" to a stale threat', () => {
    const region = { kind: 'city', name: 'Київ', lat: 50.45, lon: 30.52, radiusKm: 30, cacheKey: 'c:київ' };
    const stale = { ...threat('missile', 12), stale: true, locality: 'Київ' };
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      const status = buildRegionStatus({ region, threats: [stale], alerts: {}, geo: {} });
      expect(formatRegionReport(status)).toContain('оновлено 12 хв тому');
    } finally {
      Date.now = realNow;
    }
  });
});

describe('a track that carries no time at all', () => {
  // It used to be live for ever: nothing to subtract from, so it never aged —
  // until NEPTUN itself removed it, however long that took.
  const undated = (extra = {}) => ({ id: 'u1', type: 'ballistic', lat: 50.45, lon: 30.52, ...extra });
  const MIN = 60_000;

  it('is aged from the moment the bot first saw it', () => {
    const seen = createFirstSeen();
    expect(freshThreats([undated()], NOW, seen)).toEqual([undated()]);
    expect(freshThreats([undated()], NOW + 4 * MIN, seen)).toEqual([{ ...undated(), stale: true }]);
    expect(freshThreats([undated()], NOW + 9 * MIN, seen)).toEqual([]);
  });

  it('is young again whenever anything about it changes', () => {
    const seen = createFirstSeen();
    freshThreats([undated()], NOW, seen);
    freshThreats([undated({ lat: 50.4 })], NOW + 3 * MIN, seen);
    expect(freshThreats([undated({ lat: 50.4 })], NOW + 5 * MIN, seen)).toEqual([undated({ lat: 50.4 })]);
  });

  it('leaves dated tracks to their own timestamps', () => {
    const seen = createFirstSeen();
    const dated = threat('ballistic', 0.5);
    freshThreats([dated], NOW - 20 * MIN, seen);
    expect(freshThreats([dated], NOW, seen)).toEqual([dated]);
  });

  it('forgets a track that left the feed, so a reused id starts young', () => {
    const seen = createFirstSeen({ forgetMs: 10 * MIN });
    freshThreats([undated()], NOW, seen);
    freshThreats([], NOW + 11 * MIN, seen);
    expect(freshThreats([undated()], NOW + 12 * MIN, seen)).toEqual([undated()]);
  });
});
