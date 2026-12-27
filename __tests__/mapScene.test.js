import { describe, it, expect } from 'vitest';
import {
  describeDataTime,
  courseAhead,
  slimTarget,
  offFrameTargets,
  edgePoint,
  mergeEdgeArrows,
  edgeArrowText,
  keepInside,
  tallyDrawn,
  nudgeLabels,
  buildAreaChips,
  PAGE_HELPERS,
  COURSE_AHEAD_MIN,
  COURSE_MAX_KM,
} from '../neptun/mapScene.js';
import { haversineKm, bearingDeg } from '../neptun/regionContext.js';

const KYIV = { lat: 50.45, lon: 30.52 };
// 02:14:05 Kyiv time on a winter night (UTC+2).
const AT = Date.parse('2026-12-18T00:14:05Z');

describe('describeDataTime — whose time the map shows', () => {
  it('shows the time the data was true, not the time the picture was drawn', () => {
    const d = describeDataTime({ dataAt: AT, dataAgeMs: 12_000, now: AT + 12_000 });
    expect(d.clock).toBe('02:14:05');
    expect(d.time).toBe('02:14');
    expect(d.known).toBe(true);
  });

  it('says nothing about a delay while the data is seconds old', () => {
    expect(describeDataTime({ dataAt: AT, dataAgeMs: 12_000, now: AT + 12_000 }).lag).toBe('');
  });

  it('names the delay once the data is older than half a minute', () => {
    expect(describeDataTime({ dataAt: AT, dataAgeMs: 45_000, now: AT + 45_000 }).lag).toBe('затримка 45 с');
    expect(describeDataTime({ dataAt: AT, dataAgeMs: 200_000, now: AT + 200_000 }).lag).toBe('затримка 3 хв');
  });

  it('works out the age from the clock when the snapshot gave none', () => {
    expect(describeDataTime({ dataAt: AT, now: AT + 90_000 }).lag).toBe('затримка 2 хв');
  });

  it('falls back to the render time, marked as not known, when the data carries no time', () => {
    const d = describeDataTime({ now: AT });
    expect(d.clock).toBe('02:14:05');
    expect(d.known).toBe(false);
    expect(d.lag).toBe('');
  });
});

describe('courseAhead — where a target will be in a few minutes', () => {
  it('puts a drone about 11 km down its course', () => {
    const to = courseAhead({ type: 'uav', lat: 50.0, lon: 30.0, heading: 0 });
    const km = haversineKm(50.0, 30.0, to[0], to[1]);
    expect(km).toBeGreaterThan(10);
    expect(km).toBeLessThan(13);
    expect(Math.round(bearingDeg(50.0, 30.0, to[0], to[1]))).toBe(0);
    expect(COURSE_AHEAD_MIN).toBe(4);
  });

  it('puts a cruise missile much farther than a drone', () => {
    const to = courseAhead({ type: 'missile', lat: 50.0, lon: 30.0, heading: 90 });
    const km = haversineKm(50.0, 30.0, to[0], to[1]);
    expect(km).toBeGreaterThan(45);
    expect(km).toBeLessThan(60);
  });

  it('caps the line so a ballistic course does not cross the country on a guess', () => {
    const to = courseAhead({ type: 'ballistic', lat: 50.0, lon: 30.0, heading: 180 });
    expect(haversineKm(50.0, 30.0, to[0], to[1])).toBeCloseTo(COURSE_MAX_KM, 0);
  });

  it('gives nothing without a course', () => {
    expect(courseAhead({ type: 'uav', lat: 50, lon: 30 })).toBeNull();
    expect(courseAhead({ type: 'uav', lat: 50, lon: 30, heading: null })).toBeNull();
  });

  it('gives nothing when the point is the destination, not the position', () => {
    expect(courseAhead({ type: 'uav', lat: 50, lon: 30, heading: 10, destination: true })).toBeNull();
  });

  it('gives nothing for an area-only track', () => {
    expect(courseAhead({ type: 'uav', lat: 50, lon: 30, heading: 10, areaOnly: true })).toBeNull();
  });
});

describe('slimTarget — what the page is told about one target', () => {
  it('carries the kind only where the drawing differs from the class', () => {
    const lancet = slimTarget({ type: 'uav', subtype: 'lancet', lat: 50, lon: 30 });
    expect(lancet).toMatchObject({ cls: 'uav', kind: 'lancet' });
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30 })).not.toHaveProperty('kind');
    expect(slimTarget({ type: 'uav', subtype: 'geran5', title: 'Реактивний БпЛА', lat: 50, lon: 30 })).not.toHaveProperty('kind');
  });

  it('carries the course end point next to the heading', () => {
    const e = slimTarget({ type: 'uav', lat: 50, lon: 30, heading: 45 });
    expect(e.heading).toBe(45);
    expect(e.to).toHaveLength(2);
  });

  it('carries how uncertain the position is', () => {
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30, uncertaintyKm: 12 }).unc).toBe(12);
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30 }).unc).toBeUndefined();
  });

  it('marks an approximate position', () => {
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30, positionQuality: 'approx' }).approx).toBe(true);
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30, lifecycle: 'uncertain' }).approx).toBe(true);
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30 }).approx).toBeUndefined();
  });

  it('marks a destination point and draws no course from it', () => {
    const e = slimTarget({ type: 'uav', lat: 50, lon: 30, heading: 45, destination: true, locality: 'Обухів' }, { focus: true });
    expect(e.dest).toBe(true);
    expect(e.heading).toBeUndefined();
    expect(e.to).toBeUndefined();
    expect(e.labelMeta).toBe('курсом на Обухів');
  });

  it('labels a located target with its place in a region view, escaped', () => {
    const e = slimTarget({ type: 'uav', lat: 50, lon: 30, locality: '<b>Бровари</b>' }, { focus: true });
    expect(e.labelName).toBe('БпЛА');
    expect(e.labelMeta).toBe('&lt;b&gt;Бровари&lt;/b&gt;');
  });

  it('keeps the group size, the stale flag and the last twelve trail points', () => {
    const trail = Array.from({ length: 20 }, (_, k) => ({ lat: 50 + k / 100, lon: 30 }));
    const e = slimTarget({ type: 'uav', title: 'Група БпЛА (5+)', count: 5, lat: 50, lon: 30, stale: true, trail });
    expect(e.count).toBe(5);
    expect(e.stale).toBe(true);
    expect(e.trail).toHaveLength(12);
  });

  it('has no labels on the national map', () => {
    expect(slimTarget({ type: 'uav', lat: 50, lon: 30, locality: 'Бровари' }).labelName).toBeUndefined();
  });
});

describe('offFrameTargets — what a city frame leaves out', () => {
  const uav = (id, lat, lon, extra = {}) => ({ id, type: 'uav', lat, lon, ...extra });

  it('lists targets beyond the frame with distance and bearing, nearest first', () => {
    const list = offFrameTargets({
      centre: KYIV,
      frameKm: 40,
      threats: [uav('far', 51.5, 30.52), uav('near', 50.95, 30.52), uav('in', 50.5, 30.6)],
    });
    expect(list.map((t) => t.km)).toEqual([56, 117]);
    expect(Math.round(list[0].bearing)).toBe(0);
    expect(list[0].cls).toBe('uav');
    expect(list[0].label).toBe('БпЛА');
  });

  it('leaves out drones too far to matter, keeps a ballistic missile that far', () => {
    const list = offFrameTargets({
      centre: KYIV,
      frameKm: 40,
      threats: [uav('d', 53.0, 30.52), { id: 'b', type: 'ballistic', lat: 53.0, lon: 30.52 }],
    });
    expect(list.map((t) => t.cls)).toEqual(['ballistic']);
  });

  it('never lists an area-only track: it has no place to point at', () => {
    expect(offFrameTargets({
      centre: KYIV, frameKm: 40, threats: [uav('a', 51.0, 30.52, { areaOnly: true })],
    })).toEqual([]);
  });

  it.each([
    [{ type: 'uav', subtype: 'lancet' }, 'Ланцет'],
    [{ type: 'uav', subtype: 'molniya' }, 'Молнія'],
    [{ type: 'missile', subtype: 'banderol' }, 'Ракета «Бандероль»'],
    [{ type: 'missile', subtype: 'kh22' }, 'Ракета Х-22'],
  ])('names the kind of %j on its arrow, and keeps the class for colour', (what, label) => {
    const [t] = offFrameTargets({ centre: KYIV, frameKm: 40, threats: [{ id: 'k', lat: 51.0, lon: 30.52, ...what }] });
    expect(t.label).toBe(label);
    expect(t.cls).toBe(what.type);
  });

  it('carries the group size', () => {
    const [t] = offFrameTargets({
      centre: KYIV, frameKm: 40, threats: [uav('g', 51.0, 30.52, { title: 'Група БпЛА (5+)', count: 5 })],
    });
    expect(t.count).toBe(5);
  });

  it('leaves out a warning that has no object behind it', () => {
    expect(offFrameTargets({
      centre: KYIV, frameKm: 40, threats: [{ id: 'm', type: 'mig31k', lat: 51.0, lon: 30.52 }],
    })).toEqual([]);
  });

  it('is empty without a centre', () => {
    expect(offFrameTargets({ centre: null, frameKm: 40, threats: [uav('x', 51, 30)] })).toEqual([]);
  });
});

describe('edgePoint — where an arrow sits on the edge of the frame', () => {
  const rect = { left: 0, top: 0, right: 200, bottom: 100 };

  it('goes straight up to the top edge for north', () => {
    expect(edgePoint(100, 50, 0, rect)).toEqual({ x: 100, y: 0 });
  });

  it('goes to the right edge for east', () => {
    expect(edgePoint(100, 50, 90, rect)).toEqual({ x: 200, y: 50 });
  });

  it('goes to the bottom edge for south and the left edge for west', () => {
    expect(edgePoint(100, 50, 180, rect).y).toBeCloseTo(100, 6);
    expect(edgePoint(100, 50, 270, rect).x).toBeCloseTo(0, 6);
  });

  it('hits the nearer edge on a diagonal', () => {
    // North-east from the middle of a wide frame: the top edge comes first.
    const p = edgePoint(100, 50, 45, rect);
    expect(p.y).toBeCloseTo(0, 6);
    expect(p.x).toBeCloseTo(150, 6);
  });

  it('works from an origin that is not the middle', () => {
    const p = edgePoint(20, 50, 90, rect);
    expect(p).toEqual({ x: 200, y: 50 });
  });

  it('keeps an origin outside the frame inside it', () => {
    const p = edgePoint(-50, 50, 270, rect);
    expect(p.x).toBe(0);
    expect(p.y).toBe(50);
  });
});

describe('mergeEdgeArrows — arrows that would sit on top of each other', () => {
  it('keeps arrows that are apart', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 50, count: 1, cls: 'uav', label: 'БпЛА' },
      { x: 300, y: 0, km: 70, count: 1, cls: 'uav', label: 'БпЛА' },
    ], 80, 8);
    expect(out).toHaveLength(2);
  });

  it('folds a close one into the nearer target and adds up the objects', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 50, count: 1, cls: 'uav', label: 'БпЛА' },
      { x: 30, y: 0, km: 70, count: 5, cls: 'uav', label: 'БпЛА' },
    ], 80, 8);
    expect(out).toHaveLength(1);
    expect(out[0].km).toBe(50);
    expect(out[0].count).toBe(6);
    expect(out[0].mixed).toBe(false);
  });

  it('says so when the folded targets are of different kinds', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 50, count: 1, cls: 'uav', label: 'БпЛА' },
      { x: 10, y: 10, km: 60, count: 1, cls: 'missile', label: 'Ракета' },
    ], 80, 8);
    expect(out[0].mixed).toBe(true);
  });

  it('shows the more dangerous kind when a missile hides behind a nearer drone', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 50, count: 1, cls: 'uav', label: 'БпЛА', sev: 2 },
      { x: 10, y: 10, km: 60, count: 1, cls: 'missile', label: 'Ракета', sev: 4 },
    ], 80, 8);
    expect(out[0].cls).toBe('missile');
    expect(out[0].label).toBe('Ракета');
    // …at the distance of the nearest thing in that direction.
    expect(out[0].km).toBe(50);
  });

  it('counts the shown kind apart from the rest, so one missile among drones never reads as four missiles', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 61, count: 1, cls: 'missile', label: 'Ракета', sev: 4 },
      { x: 10, y: 0, km: 66, count: 3, cls: 'uav', label: 'БпЛА', sev: 2 },
    ], 80, 8);
    expect(out[0]).toMatchObject({ cls: 'missile', own: 1, count: 4, mixed: true });
    // …whichever of them came first.
    const swapped = mergeEdgeArrows([
      { x: 10, y: 0, km: 60, count: 3, cls: 'uav', label: 'БпЛА', sev: 2 },
      { x: 0, y: 0, km: 61, count: 2, cls: 'missile', label: 'Ракета', sev: 4 },
    ], 80, 8);
    expect(swapped[0]).toMatchObject({ cls: 'missile', own: 2, count: 5, mixed: true });
  });

  it('an arrow of one kind counts all of it as its own', () => {
    const out = mergeEdgeArrows([
      { x: 0, y: 0, km: 50, count: 2, cls: 'uav', label: 'БпЛА' },
      { x: 30, y: 0, km: 70, count: 5, cls: 'uav', label: 'БпЛА' },
    ], 80, 8);
    expect(out[0]).toMatchObject({ own: 7, count: 7, mixed: false });
  });

  // The arrow says a kind's name, and a class holds several kinds: counted by
  // class, one «Ланцет» beside five Shaheds read as six «Ланцет».
  const arrowText = (threats) => {
    const items = offFrameTargets({ centre: KYIV, frameKm: 40, threats }).map((t) => ({ ...t, x: 0, y: 0 }));
    const arrows = mergeEdgeArrows(items, 80, 8);
    expect(arrows).toHaveLength(1);
    return edgeArrowText(arrows[0]);
  };
  const north = (id, km, extra) => ({ id, lat: KYIV.lat + km / 111.195, lon: KYIV.lon, ...extra });

  it.each([
    ['uav', 'lancet', 5, 'Ланцет та ще 5 · 50 км'],
    ['missile', 'kh22', 3, 'Ракета Х-22 та ще 3 · 50 км'],
  ])('puts the name of a %s of its own kind (%s) on that kind’s count only', (type, subtype, others, text) => {
    expect(arrowText([north('a', 50, { type, subtype }), north('b', 52, { type, count: others })])).toBe(text);
  });

  it('counts two of one kind together', () => {
    const lancet = { type: 'uav', subtype: 'lancet' };
    expect(arrowText([north('a', 50, lancet), north('b', 52, lancet)])).toBe('Ланцет ×2 · 50 км');
  });

  it('never drops a target: past the limit the rest fold into the nearest arrow', () => {
    const items = Array.from({ length: 5 }, (_, k) => ({ x: k * 200, y: 0, km: 50 + k, count: 1, cls: 'uav', label: 'БпЛА' }));
    const out = mergeEdgeArrows(items, 80, 3);
    expect(out).toHaveLength(3);
    expect(out.reduce((s, a) => s + a.count, 0)).toBe(5);
  });
});

describe('tallyDrawn — the legend counts what is on the picture', () => {
  it('counts a drawn target by its kind where it has one', () => {
    expect(tallyDrawn([{ cls: 'uav', kind: 'lancet' }, { cls: 'uav' }], []).byCls).toEqual({ lancet: 1, uav: 1 });
  });

  it('adds up objects per class over drawn targets and area chips', () => {
    const tally = tallyDrawn(
      [{ cls: 'uav', count: 5 }, { cls: 'uav' }, { cls: 'missile' }],
      [{ items: [{ cls: 'uav', count: 2 }] }],
    );
    expect(tally.byCls).toEqual({ uav: 8, missile: 1 });
    expect(tally.total).toBe(9);
  });

  it('is empty for an empty map', () => {
    expect(tallyDrawn([], [])).toEqual({ byCls: {}, total: 0 });
    expect(tallyDrawn()).toEqual({ byCls: {}, total: 0 });
  });
});

describe('nudgeLabels — target labels that would cover each other', () => {
  const box = (left, top, w = 100, h = 20) => ({ left, top, right: left + w, bottom: top + h });

  it('leaves a label alone when nothing is in its way', () => {
    expect(nudgeLabels([box(0, 0)], [], [0, 22, -50])).toEqual([0]);
  });

  it('moves the second of two overlapping labels to the first free offset', () => {
    expect(nudgeLabels([box(0, 0), box(40, 5)], [], [0, 22, -50])).toEqual([0, 22]);
  });

  it('skips an offset that lands on an obstacle', () => {
    // 22 px down sits on another target's icon; the next candidate is clear.
    const icon = box(60, 30, 30, 30);
    expect(nudgeLabels([box(0, 0), box(40, 5)], [icon], [0, 22, -50])).toEqual([0, -50]);
  });

  it('keeps the label where it was when no offset is clear — never worse than before', () => {
    const wall = { left: -500, top: -500, right: 500, bottom: 500 };
    expect(nudgeLabels([box(0, 0)], [wall], [0, 22, -50])).toEqual([0]);
  });

  it('gives earlier labels the first pick', () => {
    const out = nudgeLabels([box(0, 0), box(0, 0), box(0, 0)], [], [0, 22, 44]);
    expect(out).toEqual([0, 22, 44]);
  });
});

describe('buildAreaChips — oblast-wide tracks as one chip per oblast', () => {
  it('tells the legend which kind each chip item stands for', () => {
    const [chip] = buildAreaChips([area('Черкаська область', { subtype: 'molniya' }), area('Черкаська область')]);
    expect(chip.items).toEqual([{ cls: 'molniya', count: 1 }, { cls: 'uav', count: 1 }]);
  });

  const area = (region, extra = {}) => ({ type: 'uav', areaOnly: true, lat: 49.0, lon: 32.0, region, ...extra });

  it('groups by oblast and words the chip', () => {
    const chips = buildAreaChips([area('Черкаська область'), area('Черкаська область', { count: 3 }), { type: 'uav', lat: 50, lon: 30 }]);
    expect(chips).toHaveLength(1);
    expect(chips[0].label).toBe('БпЛА ×4 · по області');
  });

  it('carries what the chip stands for, so the legend can count it', () => {
    const chips = buildAreaChips([area('Черкаська область', { count: 3 }), area('Черкаська область', { type: 'missile' })]);
    expect(chips[0].items).toEqual([{ cls: 'uav', count: 3 }, { cls: 'missile', count: 1 }]);
  });

  it('escapes a name that comes from the feed', () => {
    const chips = buildAreaChips([area('Черкаська область', { type: 'zeppelin', title: '<i>Дирижабль</i>' })]);
    expect(chips[0].label).toContain('&lt;i&gt;Дирижабль&lt;/i&gt;');
  });

  it('skips a track with no point to put the chip at', () => {
    expect(buildAreaChips([{ type: 'uav', areaOnly: true, region: 'Черкаська область' }])).toEqual([]);
  });
});

describe('keepInside — a chip that would be cut or covered is moved, not shortened', () => {
  const area = { left: 0, top: 40, right: 1000, bottom: 700 };
  const box = (left, top, w = 200, h = 20) => ({ left, top, right: left + w, bottom: top + h });

  it('leaves a chip that is already whole', () => {
    expect(keepInside(box(100, 100), area, [])).toEqual({ dx: 0, dy: 0 });
  });

  it('pulls a chip back over each side', () => {
    expect(keepInside(box(-30, 300), area, [])).toEqual({ dx: 30, dy: 0 });
    expect(keepInside(box(900, 300), area, [])).toEqual({ dx: -100, dy: 0 });
    expect(keepInside(box(100, 30), area, [])).toEqual({ dx: 0, dy: 10 });
    expect(keepInside(box(100, 690), area, [])).toEqual({ dx: 0, dy: -10 });
  });

  it('moves off a panel by the shortest way that stays inside', () => {
    expect(keepInside(box(500, 50), area, [box(450, 40, 300, 30)])).toEqual({ dx: 0, dy: 20 });
    expect(keepInside(box(750, 300), area, [box(900, 60, 100, 600)])).toEqual({ dx: -50, dy: 0 });
  });

  it('clears two panels, one after the other', () => {
    const moved = keepInside(box(850, 50), area, [box(880, 45, 120, 500), box(600, 45, 270, 30)]);
    expect(moved.dy).toBeGreaterThanOrEqual(25);
    expect(850 + moved.dx + 200).toBeLessThanOrEqual(880);
  });
});

describe('PAGE_HELPERS — the same functions, as the page receives them', () => {
  // The page gets these as source text and rebuilds them, so each has to work
  // with nothing from this module in scope.
  const rebuilt = Object.fromEntries(
    Object.entries(PAGE_HELPERS).map(([name, src]) => [name, new Function(`return (${src})`)()]),
  );

  it('ships every helper the page uses', () => {
    expect(Object.keys(PAGE_HELPERS).sort()).toEqual(['edgeArrowText', 'edgePoint', 'keepInside', 'mergeEdgeArrows', 'nudgeLabels', 'tallyDrawn']);
  });

  it('edgePoint survives the trip', () => {
    expect(rebuilt.edgePoint(100, 50, 45, { left: 0, top: 0, right: 200, bottom: 100 }))
      .toEqual(edgePoint(100, 50, 45, { left: 0, top: 0, right: 200, bottom: 100 }));
  });

  it('mergeEdgeArrows survives the trip', () => {
    const items = () => [
      { x: 0, y: 0, km: 50, count: 1, cls: 'uav', label: 'БпЛА', sev: 2 },
      { x: 10, y: 10, km: 60, count: 2, cls: 'missile', label: 'Ракета', sev: 4 },
      { x: 400, y: 0, km: 90, count: 1, cls: 'uav', label: 'БпЛА', sev: 2 },
    ];
    expect(rebuilt.mergeEdgeArrows(items(), 80, 8)).toEqual(mergeEdgeArrows(items(), 80, 8));
  });

  it('tallyDrawn survives the trip', () => {
    expect(rebuilt.tallyDrawn([{ cls: 'uav', count: 3 }], [{ items: [{ cls: 'kab', count: 1 }] }]))
      .toEqual({ byCls: { uav: 3, kab: 1 }, total: 4 });
  });

  it('nudgeLabels survives the trip', () => {
    const a = { left: 0, top: 0, right: 100, bottom: 20 };
    const b = { left: 40, top: 5, right: 140, bottom: 25 };
    expect(rebuilt.nudgeLabels([a, b], [], [0, 22])).toEqual([0, 22]);
  });
});

describe('edgeArrowText — what an arrow at the edge of the frame says', () => {
  it('one target: its name and how far', () => {
    expect(edgeArrowText({ label: 'БпЛА', own: 1, count: 1, mixed: false, km: 61 })).toBe('БпЛА · 61 км');
  });

  it('a group of one kind: the number of objects', () => {
    expect(edgeArrowText({ label: 'БпЛА', own: 3, count: 3, mixed: false, km: 61 })).toBe('БпЛА ×3 · 61 км');
  });

  it('a missile with three drones behind the same arrow is one missile and three more', () => {
    expect(edgeArrowText({ label: 'Ракета', own: 1, count: 4, mixed: true, km: 61 })).toBe('Ракета та ще 3 · 61 км');
    expect(edgeArrowText({ label: 'Ракета', own: 2, count: 5, mixed: true, km: 61 })).toBe('Ракета ×2 та ще 3 · 61 км');
  });

  it('reads an arrow that never went through merging', () => {
    expect(edgeArrowText({ label: 'БпЛА', count: 4, km: 80 })).toBe('БпЛА ×4 · 80 км');
    expect(edgeArrowText({ label: 'БпЛА', km: 80 })).toBe('БпЛА · 80 км');
  });

  it('survives the trip to the page', () => {
    const rebuilt = new Function('return (' + PAGE_HELPERS.edgeArrowText + ')')();
    expect(rebuilt({ label: 'Ракета', own: 1, count: 4, mixed: true, km: 61 })).toBe('Ракета та ще 3 · 61 км');
  });
});
