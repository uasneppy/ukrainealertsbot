/**
 * «Що летить» and «підліт київ»: what is in the air right now and when it is
 * where. The two ways to be wrong here are a time made up for a missile whose
 * place or course nobody knows, and a «нічого немає» that reads as an all-clear.
 */
import { describe, it, expect } from 'vitest';

import { buildEtaBoard, formatEtaBoard } from '../neptun/etaBoard.js';
import { routeMessage } from '../neptun/messageRouter.js';
import { projectPoint } from '../neptun/kinematics.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const NOW = Date.parse('2026-12-10T18:05:00Z');
const KYIV = resolveRegion('київ');
const KYIV_OBLAST = resolveRegion('київщина');
const square = {
  type: 'Feature', properties: { key: 'київська' },
  geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
};
const GEO = { oblasts: { features: [square] }, raions: { features: [] } };
const fresh = { updatedAt: new Date(NOW - 5_000).toISOString() };
/** A target `km` out from Kyiv on `bearing`, flying `heading` (default: at Kyiv). */
const at = (id, km, bearing, extra = {}) => {
  const p = projectPoint(KYIV.lat, KYIV.lon, bearing, km);
  return { id, type: 'missile', title: 'Крилата ракета', lat: p.lat, lon: p.lon, heading: (bearing + 180) % 360, ...fresh, ...extra };
};
const show = (threats, opts = {}) =>
  stripHtml(formatEtaBoard(buildEtaBoard({ threats, geo: GEO, now: NOW, ...opts }), { data: { time: '20:05', lag: '', backup: false }, ...opts }));

describe('«що летить» — the whole country', () => {
  it('gives the cities on a missile\'s course, soonest first, each with its own time', () => {
    const text = show([at('a', 200, 90, { title: 'Х-101' })]);
    expect(text).toContain('Ракета Х-101');
    expect(text).toContain('курс на захід');
    const line = text.split('\n').find((l) => l.includes('Київ'));
    expect(line).toMatch(/Київ ≈ 15 хв · Житомир ≈ 25 хв/u);
  });

  it('counts a salvo as one line, by its nearest missile', () => {
    const text = show([at('a', 200, 90, { title: 'Х-101' }), at('b', 230, 91, { title: 'Х-101' }), at('c', 215, 89, { title: 'Х-101', count: 2 })]);
    expect(text).toContain('Ракета Х-101 ×4');
    expect(text.match(/Київ ≈/gu)).toHaveLength(1);
    expect(text).toContain('Київ ≈ 15 хв');
  });

  it('keeps missiles on different courses, and different missiles, apart', () => {
    const text = show([at('a', 200, 90, { title: 'Х-101' }), at('b', 200, 90, { title: 'Циркон' }), at('c', 210, 90, { title: 'Х-101', heading: 180 })]);
    expect(text.match(/Ракета Х-101/gu)).toHaveLength(2);
    expect(text).toContain('Ракета «Циркон»');
    // Seven thousand kilometres an hour: under two minutes, and first.
    expect(text.indexOf('Циркон')).toBeLessThan(text.indexOf('Х-101'));
    expect(text).toMatch(/Київ ≈ 2 хв/u);
  });

  it('makes no time up: no course, only an oblast, or only a destination', () => {
    const text = show([
      at('a', 200, 90, { heading: null, locality: 'Миргород' }),
      at('b', 100, 10, { areaOnly: true, region: 'Одеська область', type: 'ballistic', title: 'Балістика' }),
      at('c', 40, 180, { destination: true, locality: 'Обухів' }),
    ]);
    expect(text).toMatch(/Ракета.*курс невідомий.*Миргород/u);
    expect(text).toMatch(/Балістика.*Одеська область.*точне місце невідоме/u);
    expect(text).toMatch(/Ракета.*курсом на Обухів/u);
    expect(text).not.toMatch(/\d+ хв/u);
  });

  it('an old report gets no arrival time either', () => {
    const text = show([at('a', 200, 90, { stale: true })]);
    expect(text).not.toMatch(/\d+ хв/u);
    expect(text).toMatch(/давно не оновлювалась/u);
  });

  it('counts from where the missile is by now, and says it is an estimate', () => {
    const text = show([at('a', 200, 90, { updatedAt: new Date(NOW - 120_000).toISOString() })]);
    expect(text).toMatch(/Київ ≈ 13 хв/u);
    expect(text).toContain('оцінка');
  });

  it('a warning is not a missile in the air', () => {
    const text = show([{ id: 'w', type: 'ballistic', title: 'Балістична загроза', lat: KYIV.lat, lon: KYIV.lon, locality: 'Київ', ...fresh }]);
    expect(text).toContain('У повітрі ракет і балістики за даними зараз немає');
    expect(text).toContain('Загроза балістики');
    expect(text).not.toMatch(/\d+ хв/u);
  });

  it('nothing in the data is not an all-clear, and it says so', () => {
    const text = show([]);
    expect(text).toContain('У повітрі ракет і балістики за даними зараз немає');
    expect(text).toContain('Це не відбій');
  });

  it('mentions drones by number, not one by one', () => {
    const drone = (id, extra) => at(id, 100, 30, { type: 'uav', title: 'БпЛА', ...extra });
    expect(show([drone('a'), drone('b', { count: 5 }), drone('c', { title: 'Реактивний БпЛА' })])).toMatch(/БпЛА: 7.*реактивних 1/u);
  });

  it('stays readable when forty missiles are in the air', () => {
    const many = Array.from({ length: 40 }, (_, n) => at(`m${n}`, 150 + n * 3, n * 9, { heading: (n * 37) % 360 }));
    const text = show(many);
    expect(text.length).toBeLessThan(2500);
    expect(text).toMatch(/…та ще \d+/u);
  });

  it('puts the chat\'s own regions first', () => {
    const odesa = resolveRegion('одеса');
    const text = show([at('a', 200, 90, { title: 'Х-101' })], { own: [KYIV, odesa] });
    expect(text.indexOf('Київ: ')).toBeLessThan(text.indexOf('Ракета Х-101,'));
    expect(text).toMatch(/Київ: .*≈ 15 хв/u);
    expect(text).toMatch(/Одеса: .*немає/u);
  });

  it('adds what the channels just wrote, with the time, and nothing invented', () => {
    const recent = [{ kind: 'cruise_inbound', quote: '9 груп КР повз <Полтаву>', channel: '@war_monitor', date: '2026-12-10T18:01:00Z' }];
    const html = formatEtaBoard(buildEtaBoard({ threats: [], geo: GEO, now: NOW }), { recent });
    expect(html).toContain('&lt;Полтаву&gt;');
    expect(stripHtml(html)).toMatch(/20:01 @war_monitor: «9 груп КР повз/u);
  });
});

describe('«підліт київ» — one place', () => {
  const forKyiv = (threats, opts) => show(threats, { region: KYIV, ...opts });

  it('lists what is coming here with time and distance, and only counts the rest', () => {
    const text = forKyiv([at('a', 200, 90, { title: 'Х-101' }), at('b', 300, 90, { heading: 0 })]);
    expect(text).toContain('Підліт — Київ');
    expect(text).toMatch(/Ракета Х-101.*≈ 15 хв.*~200 км на схід/u);
    expect(text).toContain('Ще 1 ракета у повітрі деінде');
  });

  it('says there is none when none is coming, without calling it safe', () => {
    const text = forKyiv([]);
    expect(text).toContain('на цей регіон зараз немає');
    expect(text).toContain('Це не відбій');
  });

  it('includes the oblast-wide warning a city is under, with no time', () => {
    const text = forKyiv([at('a', 10, 10, { areaOnly: true, region: 'Київська область' })]);
    expect(text).toMatch(/Київська область.*точне місце невідоме/u);
    expect(text).not.toMatch(/\d+ хв/u);
  });

  it('a missile close by on no known course is listed as that', () => {
    expect(forKyiv([at('a', 120, 90, { heading: null })])).toMatch(/курс невідомий.*~120 км на схід/u);
  });

  it('a missile already over the region is not «coming»', () => {
    const text = forKyiv([at('a', 40, 180, { heading: 90, locality: 'Обухів' })]);
    expect(text).toMatch(/уже в регіоні.*Обухів/u);
  });

  it('for an oblast, the time is to its border', () => {
    const text = show([at('a', 300, 90, { title: 'Х-101' })], { region: KYIV_OBLAST });
    expect(text).toMatch(/до межі області ≈ \d+ хв/u);
  });

  it('a drone right over the city is not «~0 км на північ»', () => {
    expect(forKyiv([at('u', 0.3, 0, { type: 'uav', title: 'БпЛА' })])).toContain('Найближчий БпЛА: менш як 5 км від центру');
  });

  it('names the nearest drone', () => {
    const text = forKyiv([at('u', 60, 0, { type: 'uav', title: 'БпЛА' }), at('v', 90, 0, { type: 'uav', title: 'БпЛА' })]);
    expect(text).toMatch(/Найближчий БпЛА: ~60 км на північ/u);
  });
});

describe('which messages ask for it', () => {
  const kind = (text) => routeMessage(text).kind;

  it.each([
    'що летить', 'що летить?', 'шо летить', 'що там летить', 'що зараз летить', 'куди летить', 'куди летять ракети',
    'де ракети', 'ракети?', 'ракети', 'балістика?', 'підліт', 'коли прилетить', 'скільки летіти', 'що по ракетах', 'є пуски?', 'де калібри',
    'Що летить на нас?', 'коли буде в нас',
  ])('«%s»: everything in the air', (text) => {
    expect(routeMessage(text)).toMatchObject({ kind: 'eta', region: null, cooldownKey: 'eta:all' });
  });

  it.each([
    ['підліт київ', 'c:київ'], ['підліт до києва?', 'c:київ'], ['що летить на харків', 'c:харків'], ['коли прилетить в одесу', 'c:одеса'],
    ['скільки летіти до львова', 'c:львів'], ['ракети на київ?', 'c:київ'], ['балістика харків', 'c:харків'],
    ['що летить на київщину', 'o:київська'], ['через скільки буде в києві', 'c:київ'], ['підліт на полтаву зараз', 'c:полтава'],
  ])('«%s» → %s', (text, key) => {
    const route = routeMessage(text);
    expect(route.kind).toBe('eta');
    expect(route.region?.cacheKey).toBe(key);
    expect(route.cooldownKey).toBe(`eta:${key}`);
  });

  it.each([
    'балістика!', 'РАКЕТИ!!!', 'ракети вже дістали', 'коли прилетить твій літак', 'що летить у відпустку', 'ракетка для тенісу',
    'я не знаю де ракети зробили', 'балістика вчора була сильна', 'час летить', 'підліток', 'пуски нового проєкту', 'коли буде світло',
  ])('«%s» is people talking', (text) => {
    expect(kind(text)).not.toBe('eta');
  });

  it('leaves the other questions alone', () => {
    expect(kind('тривога')).toBe('national-map');
    expect(kind('київ')).toBe('region-map');
    expect(kind('чому тривога')).toBe('channel-why');
    expect(kind('що за ніч київ')).toBe('region-night');
    expect(kind('/eta київ')).toBeNull();
  });
});
