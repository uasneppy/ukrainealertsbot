import { describe, it, expect } from 'vitest';

import { dataFingerprint } from '../bot.js';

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

  // The picture carries a "затримка 3 хв" badge. A frame
  // drawn without one must not be handed out once the same data has gone late.
  it('changes when unchanged data goes late, and again as the delay grows', () => {
    const fresh = dataFingerprint({ threats, alerts, dataAgeMs: 5_000 });
    const late = dataFingerprint({ threats, alerts, dataAgeMs: 95_000 });
    const later = dataFingerprint({ threats, alerts, dataAgeMs: 200_000 });
    expect(late).not.toBe(fresh);
    expect(later).not.toBe(late);
  });

  it('does not change from poll to poll while the data is fresh', () => {
    expect(dataFingerprint({ threats, alerts, dataAt: 1_000, dataAgeMs: 4_000 })).toBe(
      dataFingerprint({ threats, alerts, dataAt: 9_000, dataAgeMs: 11_000 })
    );
    // …and a caller with no data time gets the same key as fresh data.
    expect(dataFingerprint({ threats, alerts })).toBe(
      dataFingerprint({ threats, alerts, dataAgeMs: 4_000 })
    );
  });

  it('changes when a source goes missing, comes back or names a town', () => {
    const fp = dataFingerprint({ threats, alerts, missing: [] });
    expect(dataFingerprint({ threats, alerts, missing: ['ballistic-missiles'] })).not.toBe(fp);
    expect(dataFingerprint({ threats, alerts: { ...alerts, unknown: true } })).not.toBe(fp);
    expect(dataFingerprint({ threats, alerts: { ...alerts, cities: [{ key: 'нікополь' }] } })).not.toBe(fp);
    expect(dataFingerprint({ threats, alerts: { ...alerts, unknown: false, cities: [] } })).toBe(fp);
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
