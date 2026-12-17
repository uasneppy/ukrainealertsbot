import { describe, it, expect, beforeEach, vi } from 'vitest';

import { dataFingerprint } from '../bot.js';
import { getState, hasSnapshot, streamAgeMs, onUpdate, __testables } from '../neptun/neptunStream.js';

const raw = (obj) => Buffer.from(JSON.stringify(obj));

describe('dataFingerprint', () => {
  const threats = [
    { id: 'b', lat: 50.45, lon: 30.52, type: 'uav', heading: 270 },
    { id: 'a', lat: 49.84, lon: 24.03, type: 'missile', heading: 90 },
  ];
  const alerts = { raions: ['r2', 'r1'], oblasts: ['kyiv'] };

  it('is insensitive to array ordering', () => {
    const fp1 = dataFingerprint({ threats, alerts });
    const fp2 = dataFingerprint({
      threats: [...threats].reverse(),
      alerts: { raions: ['r1', 'r2'], oblasts: ['kyiv'] },
    });
    expect(fp1).toBe(fp2);
  });

  it('changes when a threat moves', () => {
    const moved = threats.map((t) => (t.id === 'a' ? { ...t, lat: t.lat + 0.01 } : t));
    expect(dataFingerprint({ threats: moved, alerts })).not.toBe(
      dataFingerprint({ threats, alerts })
    );
  });

  it('changes when a threat appears or disappears', () => {
    expect(dataFingerprint({ threats: threats.slice(0, 1), alerts })).not.toBe(
      dataFingerprint({ threats, alerts })
    );
  });

  // The picture carries "затримка 3 хв" and "Запасне джерело" badges. A frame
  // drawn without one must not be handed out once the same data has gone late.
  it('changes when unchanged data goes late, and again as the delay grows', () => {
    const fresh = dataFingerprint({ threats, alerts, source: 'api', dataAgeMs: 5_000 });
    const late = dataFingerprint({ threats, alerts, source: 'api', dataAgeMs: 95_000 });
    const later = dataFingerprint({ threats, alerts, source: 'api', dataAgeMs: 200_000 });
    expect(late).not.toBe(fresh);
    expect(later).not.toBe(late);
  });

  it('changes when the data comes from the backup source', () => {
    expect(dataFingerprint({ threats, alerts, source: 'stream', dataAgeMs: 5_000 })).not.toBe(
      dataFingerprint({ threats, alerts, source: 'api', dataAgeMs: 5_000 })
    );
  });

  it('does not change from poll to poll while the data is fresh', () => {
    expect(dataFingerprint({ threats, alerts, source: 'api', dataAt: 1_000, dataAgeMs: 4_000 })).toBe(
      dataFingerprint({ threats, alerts, source: 'api', dataAt: 9_000, dataAgeMs: 11_000 })
    );
    // …and a caller with no data time gets the same key as fresh main-source data.
    expect(dataFingerprint({ threats, alerts })).toBe(
      dataFingerprint({ threats, alerts, source: 'api', dataAgeMs: 4_000 })
    );
  });

  it('changes when alerts change', () => {
    expect(dataFingerprint({ threats, alerts: { raions: [], oblasts: [] } })).not.toBe(
      dataFingerprint({ threats, alerts })
    );
  });

  it('treats missing input as empty state', () => {
    expect(dataFingerprint({})).toBe(dataFingerprint({ threats: [], alerts: {} }));
    expect(dataFingerprint()).toBe(dataFingerprint({}));
  });
});

describe('neptunStream freshness', () => {
  beforeEach(() => __testables.reset());

  it('starts with no snapshot and infinite age', () => {
    expect(hasSnapshot()).toBe(false);
    expect(streamAgeMs()).toBe(Infinity);
  });

  it('snapshot message populates state and resets the freshness clock', () => {
    __testables.handleMessage(
      raw({ type: 'snapshot', data: { threats: [{ id: 'x', lat: 1, lon: 2 }] } })
    );
    expect(hasSnapshot()).toBe(true);
    expect(getState().threats).toHaveLength(1);
    expect(streamAgeMs()).toBeLessThan(1_000);
  });

  it('an empty snapshot still counts as authoritative live state', () => {
    __testables.handleMessage(raw({ type: 'snapshot', data: { threats: [] } }));
    expect(hasSnapshot()).toBe(true);
    expect(getState().threats).toHaveLength(0);
  });

  it('upsert / alerts / remove mutate state and keep it authoritative', () => {
    __testables.handleMessage(raw({ type: 'upsert', data: { id: 'y', lat: 3, lon: 4 } }));
    expect(getState().threats.map((t) => t.id)).toContain('y');

    __testables.handleMessage(raw({ type: 'alerts', data: { raions: ['r1'], oblasts: [] } }));
    expect(getState().alerts.raions).toEqual(['r1']);

    __testables.handleMessage(raw({ type: 'remove', data: { id: 'y' } }));
    expect(getState().threats).toHaveLength(0);
    expect(hasSnapshot()).toBe(true); // the alerts message was authoritative
  });

  it('keeps the alerts version so a REST copy can be ordered against it', () => {
    __testables.handleMessage(raw({
      type: 'alerts',
      data: { version: 1790250944, updatedAt: '2026-09-24T11:55:44Z', raions: [{ key: 'бахмутський', level: 'red' }], oblasts: [] },
    }));
    expect(getState().alerts).toEqual({ raions: [{ key: 'бахмутський', level: 'red' }], oblasts: [], version: 1790250944 });

    // A frame without one clears it rather than keeping a stale number.
    __testables.handleMessage(raw({ type: 'alerts', data: { raions: [], oblasts: [] } }));
    expect(getState().alerts).toEqual({ raions: [], oblasts: [] });
  });

  it('heartbeat refreshes the clock without touching state', () => {
    __testables.handleMessage(raw({ type: 'heartbeat' }));
    expect(streamAgeMs()).toBeLessThan(1_000);
    expect(getState().threats).toHaveLength(0);
    expect(hasSnapshot()).toBe(false);
  });

  it('stops vouching for its state when the connection is lost, until a new snapshot', () => {
    // After a reconnect the old targets were still in memory and the traffic
    // clock had just been reset by the new socket: a picture from before the
    // gap, served as fresh. Updates and removals sent during the gap are gone
    // for good — only a full snapshot makes the state whole again.
    __testables.handleMessage(raw({ type: 'snapshot', data: { threats: [{ id: 'old', lat: 1, lon: 2 }] } }));
    expect(hasSnapshot()).toBe(true);

    __testables.connectionLost();
    expect(hasSnapshot()).toBe(false);

    // Partial traffic on the new socket is not a full picture either.
    __testables.handleMessage(raw({ type: 'heartbeat' }));
    __testables.handleMessage(raw({ type: 'upsert', data: { id: 'new', lat: 3, lon: 4 } }));
    __testables.handleMessage(raw({ type: 'alerts', data: { raions: [], oblasts: [] } }));
    expect(hasSnapshot()).toBe(false);

    __testables.handleMessage(raw({ type: 'snapshot', data: { threats: [{ id: 'new', lat: 3, lon: 4 }] } }));
    expect(hasSnapshot()).toBe(true);
    expect(getState().threats.map((t) => t.id)).toEqual(['new']);
  });

  it('unparseable payloads do not update the freshness clock', () => {
    __testables.handleMessage(Buffer.from('not-json'));
    expect(streamAgeMs()).toBe(Infinity);
  });
});

describe('stream onUpdate', () => {
  it('fires on state changes but not on heartbeat, and unsubscribes', async () => {
    const { onUpdate, __testables } = await import('../neptun/neptunStream.js');
    __testables.reset();
    const cb = vi.fn();
    const off = onUpdate(cb);

    __testables.handleMessage(raw({ type: 'snapshot', data: { threats: [{ id: 'x', lat: 1, lon: 2 }] } }));
    __testables.handleMessage(raw({ type: 'upsert', data: { id: 'y', lat: 3, lon: 4 } }));
    __testables.handleMessage(raw({ type: 'alerts', data: { raions: ['r1'], oblasts: [] } }));
    expect(cb).toHaveBeenCalledTimes(3);

    __testables.handleMessage(raw({ type: 'heartbeat' }));
    expect(cb).toHaveBeenCalledTimes(3); // heartbeat is not a state change

    off();
    __testables.handleMessage(raw({ type: 'remove', data: { id: 'y' } }));
    expect(cb).toHaveBeenCalledTimes(3); // unsubscribed
  });
});
