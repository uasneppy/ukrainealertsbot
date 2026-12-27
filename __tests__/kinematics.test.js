/**
 * Time to reach a region, from a position, a course and a typical speed. The
 * numbers are rough on purpose; what must hold is the direction of every
 * mistake: an unknown course or speed never produces a comforting answer.
 */
import { describe, it, expect } from 'vitest';

import {
  typicalSpeedKmh,
  projectPoint,
  etaToCircle,
  etaToFeature,
  estimatePosition,
  etaThresholdMin,
  formatEta,
} from '../neptun/kinematics.js';
import { haversineKm, buildRegionStatus } from '../neptun/regionContext.js';

const KYIV = { lat: 50.45, lon: 30.523 };
const SQUARE = {
  type: 'Feature',
  properties: { key: 'київська' },
  geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
};

describe('typicalSpeedKmh', () => {
  it('knows a ballistic missile is an order faster than a cruise missile, and a Shahed slower still', () => {
    expect(typicalSpeedKmh({ type: 'ballistic' })).toBeGreaterThan(typicalSpeedKmh({ type: 'missile' }) * 4);
    expect(typicalSpeedKmh({ type: 'missile' })).toBeGreaterThan(typicalSpeedKmh({ type: 'uav' }) * 3);
  });

  it('gives a jet drone its own speed', () => {
    expect(typicalSpeedKmh({ type: 'uav', title: 'Реактивний БпЛА' })).toBeGreaterThan(typicalSpeedKmh({ type: 'uav', title: 'БпЛА' }));
  });

  it('falls back to a middling speed for a type it has never seen', () => {
    expect(typicalSpeedKmh({ type: 'something-new' })).toBeGreaterThan(0);
  });
});

describe('projectPoint', () => {
  it('moves a point the stated distance along the bearing', () => {
    const p = projectPoint(KYIV.lat, KYIV.lon, 90, 100);
    expect(haversineKm(KYIV.lat, KYIV.lon, p.lat, p.lon)).toBeCloseTo(100, 0);
    expect(p.lon).toBeGreaterThan(KYIV.lon);
    expect(Math.abs(p.lat - KYIV.lat)).toBeLessThan(0.1);
  });
});

describe('etaToCircle', () => {
  // ~100 km south of Kyiv.
  const south = { lat: 49.546, lon: 30.523 };

  it('gives the minutes until a target on course reaches the circle', () => {
    const eta = etaToCircle({ ...south, heading: 0 }, KYIV, 20, 800);
    // 100 km to the centre, 80 km to the edge of a 20 km circle, at 800 km/h.
    expect(eta.distanceKm).toBeCloseTo(80, -1);
    expect(eta.minutes).toBeCloseTo(6, 0);
  });

  it('is null for a course that misses the circle', () => {
    expect(etaToCircle({ ...south, heading: 90 }, KYIV, 20, 800)).toBeNull();
  });

  it('is null for a course pointing away', () => {
    expect(etaToCircle({ ...south, heading: 180 }, KYIV, 20, 800)).toBeNull();
  });

  it('is null when the course is unknown — no time is better than an invented one', () => {
    expect(etaToCircle({ ...south, heading: null }, KYIV, 20, 800)).toBeNull();
  });

  it('is zero inside the circle', () => {
    expect(etaToCircle({ lat: 50.46, lon: 30.53, heading: 0 }, KYIV, 20, 800)).toMatchObject({ minutes: 0, distanceKm: 0 });
  });

  it('catches a tangent pass a ±60° cone to the centre would miss', () => {
    // 150 km west and 40 km south of the centre, flying due east: the bearing
    // to the centre is ~75°, but the course passes 40 km from it.
    const p = { lat: 50.09, lon: 28.42, heading: 90 };
    expect(etaToCircle(p, KYIV, 50, 800)).not.toBeNull();
    expect(etaToCircle(p, KYIV, 20, 800)).toBeNull();
  });
});

describe('etaToFeature', () => {
  it('finds where the course crosses the border', () => {
    // 100 km south of the square's southern edge, heading north.
    const eta = etaToFeature({ lat: 48.6, lon: 30.5, heading: 0 }, SQUARE, 800);
    expect(eta.distanceKm).toBeGreaterThan(90);
    expect(eta.distanceKm).toBeLessThan(110);
    expect(eta.minutes).toBeCloseTo(7.5, 0);
  });

  it('is null for a course that passes the region by', () => {
    expect(etaToFeature({ lat: 48.6, lon: 30.5, heading: 90 }, SQUARE, 800)).toBeNull();
  });

  it('finds a tangent crossing of a corner', () => {
    // South-west of the square, flying north-east through its corner region.
    expect(etaToFeature({ lat: 48.9, lon: 28.6, heading: 45 }, SQUARE, 800)).not.toBeNull();
  });

  it('is null without a course or a border', () => {
    expect(etaToFeature({ lat: 48.6, lon: 30.5, heading: null }, SQUARE, 800)).toBeNull();
    expect(etaToFeature({ lat: 48.6, lon: 30.5, heading: 0 }, null, 800)).toBeNull();
  });
});

describe('estimatePosition', () => {
  const t0 = 1_000_000_000;
  const threat = { type: 'missile', lat: 49.546, lon: 30.523, heading: 0, seenAt: t0 };

  it('moves the target along its course by its age and grows the uncertainty', () => {
    const est = estimatePosition(threat, t0 + 60_000); // one minute at ~800 km/h ≈ 13 km
    expect(est.estimated).toBe(true);
    expect(haversineKm(threat.lat, threat.lon, est.lat, est.lon)).toBeGreaterThan(10);
    expect(haversineKm(threat.lat, threat.lon, est.lat, est.lon)).toBeLessThan(17);
    expect(est.uncertaintyKm).toBeGreaterThan(0);
    const later = estimatePosition(threat, t0 + 120_000);
    expect(later.uncertaintyKm).toBeGreaterThan(est.uncertaintyKm);
  });

  it('stops extrapolating once the report is stale — an old track is not a prediction', () => {
    const a = estimatePosition(threat, t0 + 7 * 60_000);
    const b = estimatePosition(threat, t0 + 40 * 60_000);
    expect(haversineKm(a.lat, a.lon, b.lat, b.lon)).toBeLessThan(1);
  });

  it('returns the reported position when there is nothing to extrapolate from', () => {
    expect(estimatePosition({ ...threat, heading: null }, t0 + 60_000)).toMatchObject({ lat: threat.lat, lon: threat.lon, estimated: false });
    expect(estimatePosition({ ...threat, seenAt: null }, t0 + 60_000)).toMatchObject({ estimated: false });
    // A report a few seconds old is the position.
    expect(estimatePosition(threat, t0 + 5_000)).toMatchObject({ estimated: false });
  });

  it('never moves an area-only or destination point', () => {
    expect(estimatePosition({ ...threat, destination: true }, t0 + 60_000).estimated).toBe(false);
    expect(estimatePosition({ ...threat, lat: null, lon: null }, t0 + 60_000).estimated).toBe(false);
  });

  it('does not move a position the source already estimates', () => {
    const est = estimatePosition({ ...threat, positionEstimated: true }, t0 + 60_000);
    expect(est).toMatchObject({ lat: threat.lat, lon: threat.lon, estimated: false });
  });

  it('knows that about a threat as a region lists it, which is what the watcher times', () => {
    const [listed] = buildRegionStatus({
      region: { kind: 'city', name: 'Київ', lat: 50.45, lon: 30.523, radiusKm: 1000 },
      threats: [{ ...threat, id: 'a', positionEstimated: true }],
    }).threatsIn;
    expect(estimatePosition({ ...listed, seenAt: t0 }, t0 + 60_000).estimated).toBe(false);
  });
});

describe('etaThresholdMin / formatEta', () => {
  it('gives each type its own warning time, and scales it for the mode', () => {
    expect(etaThresholdMin('missile')).toBeGreaterThan(etaThresholdMin('kab'));
    expect(etaThresholdMin('missile', 2)).toBe(etaThresholdMin('missile') * 2);
  });

  it('prints whole minutes, and "менш як хвилина" under one', () => {
    expect(formatEta(6.4)).toBe('≈ 6 хв');
    expect(formatEta(0.4)).toBe('менш як хвилина');
    expect(formatEta(null)).toBe('');
  });
});
