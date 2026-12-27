// What the bot says and draws when a source is down, and where a target from
// the new feed is going.
import { describe, expect, it } from 'vitest';
import { buildRegionStatus, buildFocusCaption, formatRegionReport, footerLine } from '../neptun/regionContext.js';
import { resolveRegion, hromadaKeyOf } from '../neptun/regionResolver.js';
import { buildMapPayload, buildNationalReport, _renderOnPage } from '../neptun/mapRenderer.js';
import { courseAhead, describeDataTime, offFrameTargets, slimTarget } from '../neptun/mapScene.js';
import { describeNationalSituation } from '../neptun/whyContext.js';
import { buildEtaBoard, formatEtaBoard } from '../neptun/etaBoard.js';
import { haversineKm } from '../neptun/regionContext.js';
import { runMapPage } from './support/fakeMapPage.js';

const square = (key, w, s, e, n) => ({
  type: 'Feature',
  properties: { key },
  geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
});
const collection = (...features) => ({ type: 'FeatureCollection', features });
const geo = {
  ukraine: collection(square('україна', 22.1, 44.3, 40.2, 52.4)),
  oblasts: collection(square('київська', 29.3, 49.2, 32.2, 51.6), square('харківська', 34.9, 48.5, 38.1, 50.5)),
  raions: collection(),
};

const NOW = Date.parse('2026-12-26T00:14:00Z');
const SINCE = '2026-12-26T00:11:00Z';
const UNKNOWN = { oblasts: [], raions: [], cities: [], unknown: true };
const dataWith = (missing) => describeDataTime({ dataAt: NOW, dataAgeMs: 2_000, missing, now: NOW });
const plain = (html) => html.replace(/<[^>]*>/g, '');
const draw = async (opts) => {
  const built = await buildMapPayload({ geo, dataAt: NOW, dataAgeMs: 2_000, now: new Date(NOW), ...opts });
  return { ...built, page: await runMapPage(_renderOnPage, built.payload) };
};

const city = (key, oblast, level = 'red', place = 'city') =>
  ({ key, name: place === 'city' ? `м. ${key[0].toUpperCase()}${key.slice(1)}` : `${key[0].toUpperCase()}${key.slice(1)} територіальна громада`, oblast, since: SINCE, level, reasons: [], place });
const raion = (key, oblast, level = 'red') => ({ key, name: `${key} район`, oblast, since: SINCE, level, reasons: [] });

describe('never says there is no alert when the sirens are unknown', () => {
  const noClaim = (text) => {
    expect(text).toContain('Стан тривоги невідомий');
    expect(text).not.toMatch(/Тривоги немає|Тривог немає|тривог зараз немає|🟢/);
  };

  it.each(['київ', 'харківська область'])('in the report and the map caption for %s', (name) => {
    const status = buildRegionStatus({ region: resolveRegion(name), alerts: UNKNOWN, geo });
    expect(status.alertUnknown).toBe(true);
    expect(status.alertActive).toBe(false);
    noClaim(formatRegionReport(status));
    noClaim(formatRegionReport(status, { html: true }));
    noClaim(buildFocusCaption(status, new Date(NOW)));
  });

  it('in the national report and on the map', async () => {
    noClaim(buildNationalReport({ alerts: UNKNOWN }));
    noClaim((await draw({ alerts: UNKNOWN })).page.html);
    noClaim((await draw({ alerts: UNKNOWN, focus: resolveRegion('київ') })).page.html);
  });

  it('in the «чому тривога» prompt', () => {
    noClaim(describeNationalSituation({ alerts: UNKNOWN, now: NOW }));
  });
});

describe('never says the sky is empty when target data is missing', () => {
  const missing = ['ballistic-missiles'];
  const note = 'Дані про балістику недоступні';
  const noClaim = (text) => {
    expect(text).toContain(note);
    expect(text).not.toMatch(/Активних загроз|не зафіксовано|Активних цілей не видно|немає в даних|в даних зараз немає|в даних немає/);
  };

  it('keeps the note out of the data time and passes it on', () => {
    expect(dataWith(missing).missing).toBe(note);
    expect(dataWith([]).missing).toBe('');
  });

  it('in the report and captions', () => {
    const status = buildRegionStatus({ region: resolveRegion('київ'), geo });
    noClaim(formatRegionReport(status, { data: dataWith(missing) }));
    noClaim(buildFocusCaption(status, new Date(NOW), { data: dataWith(missing) }));
    noClaim(buildNationalReport({ data: dataWith(missing) }));
  });

  it('says which kind is missing even when other targets are listed', () => {
    const threats = [{ id: 'a', type: 'uav', title: 'БпЛА', lat: 50.5, lon: 30.6 }];
    const status = buildRegionStatus({ region: resolveRegion('київ'), threats, geo });
    expect(formatRegionReport(status, { data: dataWith(missing) })).toContain(note);
    expect(buildNationalReport({ threats, data: dataWith(missing) })).toContain(note);
  });

  it('on the map: beside the clock, and no empty legend', async () => {
    for (const focus of [null, resolveRegion('київ')]) {
      const { page } = await draw({ missing, focus });
      expect(page.html).toMatch(new RegExp(`data-badge[^"]*">${note}`));
      noClaim(page.html);
    }
  });

  it('in «що летить», nationwide, for own regions and for one place', () => {
    const own = [resolveRegion('київ')];
    for (const region of [null, resolveRegion('харків')]) {
      const board = buildEtaBoard({ geo, now: NOW, region, own });
      noClaim(formatEtaBoard(board, { data: dataWith(missing) }));
    }
  });

  it('in the «чому тривога» prompt', () => {
    noClaim(describeNationalSituation({ missing, now: NOW }));
  });
});

describe('a city under its own alert is under alert', () => {
  const nikopol = resolveRegion('нікополь');
  const yellowRaion = [raion('нікопольський', 'Дніпропетровська область', 'yellow')];

  it.each([
    ['the city', city('нікополь', 'Дніпропетровська область')],
    ['its hromada', city('нікопольська', 'Дніпропетровська область', 'red', 'hromada')],
  ])('by the entry for %s', (_, own) => {
    const status = buildRegionStatus({ region: nikopol, alerts: { raions: yellowRaion, cities: [own] } });
    expect(status).toMatchObject({ alertActive: true, alertLevel: 'red', alertScope: 'city' });
  });

  it('by the entry alone', () => {
    const status = buildRegionStatus({ region: nikopol, alerts: { cities: [city('нікополь', 'Дніпропетровська область')] } });
    expect(status).toMatchObject({ alertActive: true, alertScope: 'city' });
  });

  it('but not by a namesake in another oblast', () => {
    const status = buildRegionStatus({
      region: resolveRegion('миколаїв'),
      alerts: { cities: [city('миколаївська', 'Сумська область', 'red', 'hromada')] },
    });
    expect(status.alertActive).toBe(false);
  });

  it.each([
    ['ірпінь', 'ірпінська'], ['васильків', 'васильківська'], ['канів', 'канівська'],
    ['південноукраїнськ', 'південноукраїнська'], ["слов'янськ", "слов'янська"],
    ['старокостянтинів', 'старокостянтинівська'], ['нікополь', 'нікопольська'], ['бровари', 'броварська'],
  ])('knows the hromada of %s', (name, hromada) => {
    expect(hromadaKeyOf(resolveRegion(name))).toBe(hromada);
  });

  it('has no hromada for Київ, a unit of its own', () => {
    expect(hromadaKeyOf(resolveRegion('київ'))).toBeNull();
  });
});

describe('an oblast lists its cities and hromadas without being under alert', () => {
  const oblast = resolveRegion('харківська область');
  const lypetsk = city('липецька', 'Харківська область', 'red', 'hromada');
  const line = '🔴 Тривога лише в окремих громадах: Липецька громада';

  it('in the status, the report, the caption and the prompt', () => {
    const status = buildRegionStatus({ region: oblast, alerts: { cities: [lypetsk] }, geo });
    expect(status.alertActive).toBe(false);
    expect(status.alertedLocal).toHaveLength(1);
    for (const text of [formatRegionReport(status), plain(buildFocusCaption(status, new Date(NOW)))]) {
      expect(text).toContain(line);
      expect(text).not.toContain('Тривоги немає');
    }
  });

  it('in the national prompt and the map top bar', async () => {
    const alerts = { oblasts: [], raions: [], cities: [lypetsk] };
    const text = describeNationalSituation({ alerts, now: NOW });
    expect(text).toContain('Липецька');
    expect(text).not.toContain('тривог зараз немає');
    const { page } = await draw({ alerts });
    expect(page.html).not.toContain('Тривог немає');
  });

  it('adds a local alert that is worse than the districts on alert', () => {
    const alerts = {
      raions: [raion('нікопольський', 'Дніпропетровська область', 'yellow')],
      cities: [city('нікополь', 'Дніпропетровська область')],
    };
    const status = buildRegionStatus({ region: resolveRegion('дніпропетровська область'), alerts, geo });
    const report = formatRegionReport(status);
    expect(report).toContain('Окремо: м. Нікополь — червоний рівень');
    expect(report.indexOf('Окремо:')).toBeGreaterThan(report.indexOf('Тривога у районах:'));
  });

  it('adds one worse than an oblast-wide alert, and none that is no worse', () => {
    const alerts = (level) => ({
      oblasts: [{ key: 'харківська', name: 'Харківська область', since: SINCE, level, reasons: [] }],
      cities: [lypetsk],
    });
    const report = (level) => formatRegionReport(buildRegionStatus({ region: oblast, alerts: alerts(level), geo }));
    expect(report('yellow')).toContain('Окремо: Липецька громада — червоний рівень');
    expect(report('red')).not.toContain('Окремо:');
  });
});

describe('where a target is going', () => {
  const at = { lat: 50.45, lon: 30.0 };
  const makariv = { name: 'Макарів', lat: 50.4597, lon: 29.8092 };
  const drone = (extra = {}) => ({ id: 'd', type: 'uav', title: 'БпЛА', ...at, heading: 275, courseTo: makariv, ...extra });
  const report = (threats) => formatRegionReport(buildRegionStatus({ region: resolveRegion('київ'), threats, geo }));

  it('says so in the region line, the map label and «що летить»', () => {
    expect(report([drone()])).toContain('курсом на Макарів');
    expect(slimTarget(drone(), { focus: true }).labelMeta).toBe('курсом на Макарів');
    const board = buildEtaBoard({ threats: [drone({ type: 'missile' })], geo, now: NOW, region: resolveRegion('київ') });
    expect(formatEtaBoard(board)).toContain('курсом на Макарів');
  });

  it('names the place, not a course to it, once the target is there', () => {
    const there = drone({ lat: makariv.lat + 0.0018, lon: makariv.lon, heading: null });
    expect(haversineKm(there.lat, there.lon, makariv.lat, makariv.lon)).toBeLessThan(1);
    expect(report([there])).toContain('Макарів');
    expect(report([there])).not.toMatch(/курс/);
    expect(slimTarget(there, { focus: true }).labelMeta).toBe('Макарів');
  });

  it('escapes the name wherever it reaches HTML', () => {
    const odd = drone({ courseTo: { ...makariv, name: 'А<b>' } });
    const status = buildRegionStatus({ region: resolveRegion('київ'), threats: [odd], geo });
    expect(formatRegionReport(status, { html: true })).toContain('курсом на А&lt;b&gt;');
    expect(buildFocusCaption(status, new Date(NOW))).toContain('курсом на А&lt;b&gt;');
    expect(slimTarget(odd, { focus: true }).labelMeta).toBe('курсом на А&lt;b&gt;');
  });

  it('ends the course line at that place when it is nearer than the usual run', () => {
    const near = { name: 'Х', lat: 50.45, lon: 29.86 }; // 10 km west
    expect(courseAhead(drone({ type: 'missile', courseTo: near }))).toEqual([near.lat, near.lon]);
    const far = { name: 'Х', lat: 50.45, lon: 26.0 };
    expect(courseAhead(drone({ type: 'missile', courseTo: far }))).not.toEqual([far.lat, far.lon]);
  });

  it('keeps the silhouette where the point is the destination: the ring already claims no course', async () => {
    const threats = [
      { id: 'kab', type: 'kab', title: 'КАБ', lat: 50.45, lon: 30.1, heading: null, destination: true, locality: 'Ірпінь' },
      { id: 'bal', type: 'ballistic', title: 'Балістика', lat: 50.2, lon: 30.9, heading: null, destination: true, locality: 'Обухів' },
    ];
    const { page } = await draw({ threats });
    expect(page.html.match(/tgt-dest[^>]*><div class="tgt"><div class="tgt-sil"/g)).toHaveLength(2);
    expect(page.html).not.toContain('class="tgt-nocourse"');
    expect(page.html).not.toContain('Напрямок невідомий');
    expect(page.html).toContain('Куди прямує, не де є');
  });

  it('keeps the «?» of a type it has no icon for: it has no nose', async () => {
    const threats = [{ id: 'new', type: 'shahed-x', title: 'Новий тип', lat: 50.45, lon: 30.1, heading: null }];
    const { page } = await draw({ threats });
    expect(page.html).not.toContain('class="tgt-nocourse"');
    expect(page.html).not.toContain('Напрямок невідомий');
    expect(page.html).toMatch(/<div class="tgt"><div class="tgt-sil" style="[^"]*mask-image/);
  });

  it('draws a target with no course without a nose, so it never points north', async () => {
    const there = drone({ lat: makariv.lat + 0.0018, lon: makariv.lon, heading: null });
    for (const focus of [null, resolveRegion('київська область')]) {
      const { page } = await draw({ threats: [there], focus });
      expect(page.html).toContain('tgt-nocourse');
      expect(page.html).toContain('Напрямок невідомий');
    }
    const { page } = await draw({ threats: [drone()] });
    expect(page.html).not.toContain('class="tgt-nocourse"');
    expect(page.html).not.toContain('Напрямок невідомий');
  });
});

describe('a MiG-31K warning is nationwide, not a place', () => {
  const mig = (lat, lon) => ({ id: 'mig', type: 'mig31k', title: 'МіГ-31К', advisory: true, lat, lon, heading: null, trail: [] });

  it.each([
    ['at its air base', 53.14, 37.72],
    ['with no coordinates', null, null],
    ['anywhere inside the frame', 50.4, 30.6],
  ])('%s: counted and named, never drawn or pointed at', async (_, lat, lon) => {
    const threats = [mig(lat, lon)];
    for (const focus of [null, resolveRegion('київ')]) {
      const { page, payload } = await draw({ threats, focus });
      expect(payload.offFrame).toEqual([]);
      expect(page.all('tgt')).toHaveLength(0);
      expect(page.all('edge-arrow')).toHaveLength(0);
      if (!focus) expect(page.html).toMatch(/<span>МіГ-31К<\/span><span class="n">1<\/span>/);
    }
    expect(buildNationalReport({ threats })).toContain('МіГ-31К ×1');
    expect(offFrameTargets({ centre: resolveRegion('київ'), frameKm: 24, threats })).toEqual([]);
  });
});

describe('credits both sources', () => {
  it('in the footer, the titles and on the map', async () => {
    const status = buildRegionStatus({ region: resolveRegion('київ') });
    const texts = [
      footerLine(new Date(NOW)),
      footerLine(new Date(NOW), undefined, dataWith([])),
      buildNationalReport(),
      buildFocusCaption(status, new Date(NOW)),
      (await draw({})).page.html,
    ];
    for (const text of texts) {
      expect(text).toContain('Дані: КОНТУР · alerts.in.ua');
      expect(text).not.toMatch(/neptun/i);
    }
  });
});
