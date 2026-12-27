// Drone launches and ballistic alerts in the answers: said, never counted as
// targets, and never read as absent when their list is down.
import { describe, expect, it } from 'vitest';
import { describeActive, activeLines, ballisticsOpen } from '../neptun/activeFacts.js';
import { describeDataTime } from '../neptun/mapScene.js';
import { buildNationalReport } from '../neptun/mapRenderer.js';
import { buildRegionStatus, formatRegionReport, buildFocusCaption } from '../neptun/regionContext.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { buildEtaBoard, formatEtaBoard } from '../neptun/etaBoard.js';
import { describeNationalSituation } from '../neptun/whyContext.js';
import { createKonturMapper } from '../sources/konturThreats.js';
import { dataFingerprint } from '../bot.js';

// As the mapper builds them: `since` is there when the entry carried a time.
const dated = (fact) => ({ since: fact.at, ...fact });
const launch = (over) => dated({ id: 'l1', kind: 'uav_launch', at: '2026-12-27T18:10:00Z', place: 'Орел', count: 3, ...over }); // 20:10 in Kyiv
const alert = (over) => dated({ id: 'b1', kind: 'ballistic_threat', at: '2026-12-27T18:14:00Z', place: 'Крим', count: null, ...over });
const carrier = (over) => dated({ id: 'm1', kind: 'mig31k_takeoff', at: '2026-12-27T17:51:00Z', place: '', count: null, ...over }); // 19:51
const MIG_LINE = '🛩️ <b>Зліт МіГ-31К</b> · з 19:51';
const plain = { esc: String, b: String, i: String };
const lines = (facts, missing = []) => activeLines(describeActive({ facts, missing }), plain);

const NOW = Date.parse('2026-12-27T18:15:00Z');
const dataWith = (facts = [], missing = []) =>
  describeDataTime({ dataAt: NOW, dataAgeMs: 0, facts, missing, now: NOW });

const LAUNCH_LINE = '🛫 <b>Пуски БпЛА:</b> Орел ×3 · 20:10';
const ALERT_LINE = '⚠️ <b>Загроза балістики</b> з боку: Крим · з 20:14';

const square = (key, w, s, e, n) => ({
  type: 'Feature',
  properties: { key },
  geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
});
const collection = (...features) => ({ type: 'FeatureCollection', features });
const geo = {
  ukraine: collection(square('україна', 22.1, 44.3, 40.2, 52.4)),
  oblasts: collection(square('київська', 29.3, 49.2, 32.2, 51.6)),
  raions: collection(),
};
const kyivCity = resolveRegion('київ');
const emptyStatus = () => buildRegionStatus({ region: kyivCity, threats: [], alerts: {}, geo });

describe('activeLines', () => {
  it('lists launches newest first, ×N only above one', () => {
    expect(lines([launch(), launch({ id: 'l2', at: '2026-12-27T18:12:00Z', place: 'Брянськ', count: 1 })]))
      .toEqual(['🛫 Пуски БпЛА: Брянськ · 20:12; Орел ×3 · 20:10']);
  });

  it('says where a ballistic threat is from, when the feed does', () => {
    expect(lines([alert()])).toEqual(['⚠️ Загроза балістики з боку: Крим · з 20:14']);
    expect(lines([alert({ place: '' })])).toEqual(['⚠️ Загроза балістики · з 20:14']);
  });

  it('dates an alert from its first report, and orders alerts by it', () => {
    expect(lines([alert({ at: '2026-12-27T18:30:00Z', since: '2026-12-27T18:14:00Z' })]))
      .toEqual(['⚠️ Загроза балістики з боку: Крим · з 20:14']);
    expect(lines([
      alert({ at: '2026-12-27T18:30:00Z', since: '2026-12-27T18:10:00Z' }),
      alert({ id: 'b2', place: 'Брянськ' }),
    ])).toEqual(['⚠️ Загроза балістики з боку: Брянськ · з 20:14; Крим · з 20:10']);
  });

  it('says a launch place is unknown', () => {
    expect(lines([launch({ place: '' })])).toEqual(['🛫 Пуски БпЛА: місце невідоме ×3 · 20:10']);
  });

  it('shows three and counts the rest', () => {
    const five = [1, 2, 3, 4, 5].map((n) => launch({ id: `l${n}`, at: `2026-12-27T18:0${n}:00Z`, place: `М${n}`, count: null }));
    expect(lines(five)).toEqual(['🛫 Пуски БпЛА: М5 · 20:05; М4 · 20:04; М3 · 20:03; …та ще 2']);
  });

  it('names the lists that are down', () => {
    expect(lines([], ['drone-launches'])).toEqual(['⚠️ Дані про пуски БпЛА недоступні']);
    expect(lines([], ['ballistic-alerts'])).toEqual(['⚠️ Дані про загрозу балістики і зліт МіГ-31К недоступні']);
    expect(lines([], ['drone-launches', 'ballistic-alerts'])).toEqual(['⚠️ Дані про пуски БпЛА, загрозу балістики і зліт МіГ-31К недоступні']);
    expect(lines([], ['drones'])).toEqual([]);
  });

  it('counts ballistics as open while an alert is on or the list is down', () => {
    expect(ballisticsOpen(describeActive({ facts: [alert()], missing: [] }))).toBe(true);
    expect(ballisticsOpen(describeActive({ facts: [], missing: ['ballistic-alerts'] }))).toBe(true);
    expect(ballisticsOpen(describeActive({ facts: [launch()], missing: ['drone-launches'] }))).toBe(false);
  });
});

describe('country report', () => {
  const report = (data) => buildNationalReport({ threats: [], alerts: {}, data });

  it('shows a ballistic alert and no ✅', () => {
    const text = report(dataWith([alert()]));
    expect(text).toContain(ALERT_LINE);
    expect(text).toContain('Цілей у повітрі в даних зараз немає');
    expect(text).not.toContain('✅');
  });

  it('shows a launch and no ✅', () => {
    const text = report(dataWith([launch()]));
    expect(text).toContain(LAUNCH_LINE);
    expect(text).not.toContain('✅');
  });

  it('shows no ✅ while the list of alerts is down', () => {
    const text = report(dataWith([], ['ballistic-alerts']));
    expect(text).toContain('⚠️ <b>Дані про загрозу балістики і зліт МіГ-31К недоступні</b>');
    expect(text).not.toContain('✅');
  });

  it('keeps ✅ when only the list of launches is down, and says so', () => {
    const text = report(dataWith([], ['drone-launches']));
    expect(text).toContain('⚠️ <b>Дані про пуски БпЛА недоступні</b>');
    expect(text).toContain('✅ <b>Активних загроз не виявлено</b>');
  });

  it('is unchanged with nothing to say', () => {
    const text = report(dataWith());
    expect(text).toContain('✅ <b>Активних загроз не виявлено</b>');
    expect(text).not.toContain('Пуски');
    expect(text).not.toContain('балістик');
  });

  it('stays under the caption limit with every block full', () => {
    const threats = Array.from({ length: 18 }, (_, n) => ({ id: `t${n}`, type: `new-kind-number-${n}`, title: `Незвичайна ціль номер ${n}`, lat: 50, lon: 30 }));
    const long = 'Я'.repeat(40);
    const facts = [1, 2, 3, 4, 5].flatMap((n) => [launch({ id: `l${n}`, place: long }), alert({ id: `b${n}`, place: long })]);
    const text = buildNationalReport({ threats, alerts: {}, data: dataWith(facts, ['guided-bombs']) });
    expect(text.length).toBeLessThan(1024);
    expect(text).toContain('Пуски БпЛА');
  });
});

describe('region report and caption', () => {
  const both = (data) => [
    formatRegionReport(emptyStatus(), { html: true, data }),
    buildFocusCaption(emptyStatus(), new Date(NOW), { data }),
  ];

  it('shows a ballistic alert and no ✅', () => {
    for (const text of both(dataWith([alert()]))) {
      expect(text).toContain(ALERT_LINE);
      expect(text).toContain('цілей у регіоні та поблизу не зафіксовано');
      expect(text).not.toContain('✅');
    }
  });

  it('shows no ✅ while the list of alerts is down', () => {
    for (const text of both(dataWith([], ['ballistic-alerts']))) {
      expect(text).toContain('Дані про загрозу балістики і зліт МіГ-31К недоступні');
      expect(text).not.toContain('✅');
    }
  });

  it('words the empty line without a data time too', () => {
    const data = describeDataTime({ facts: [alert()], now: NOW });
    const text = formatRegionReport(emptyStatus(), { data });
    expect(text).toContain('Цілей у регіоні та поблизу не зафіксовано');
    expect(text).not.toContain('✅');
  });

  it('shows a launch and keeps the ✅ line', () => {
    for (const text of both(dataWith([launch()]))) {
      expect(text).toContain(LAUNCH_LINE);
      expect(text).toContain('✅ Станом на 20:15 загроз у регіоні та поблизу не зафіксовано');
    }
  });

  it('escapes a launch place', () => {
    for (const text of both(dataWith([launch({ place: '<Орел & Co>' })]))) {
      expect(text).toContain('&lt;Орел &amp; Co&gt;');
      expect(text).not.toContain('<Орел');
    }
  });

  it('stays under the caption limit', () => {
    const kinds = ['uav', 'missile', 'kab', 'ballistic', 'fpv', 'recon'];
    const threats = [
      ...Array.from({ length: 12 }, (_, n) => ({ id: `in${n}`, type: kinds[n % 6], lat: kyivCity.lat + n * 0.01, lon: kyivCity.lon, locality: 'Я'.repeat(30), heading: 90 })),
      ...Array.from({ length: 12 }, (_, n) => ({ id: `near${n}`, type: kinds[n % 6], lat: kyivCity.lat + 0.8 + n * 0.01, lon: kyivCity.lon, locality: 'Я'.repeat(30), heading: 90 })),
    ];
    const long = 'Ї'.repeat(40);
    const facts = [1, 2, 3, 4, 5].flatMap((n) => [launch({ id: `l${n}`, place: long }), alert({ id: `b${n}`, place: long })]);
    const status = buildRegionStatus({ region: kyivCity, threats, alerts: {}, geo });
    expect(status.threatsIn).toHaveLength(12);
    expect(status.threatsNear).toHaveLength(12);
    const caption = buildFocusCaption(status, new Date(NOW), { data: dataWith(facts) });
    expect(caption.length).toBeLessThan(1024);
    expect(caption).toContain('Пуски БпЛА');
    expect(caption).toContain('Загроза балістики');
  });

  it('cuts the launches and alerts to one when a long night summary leaves no room', () => {
    const long = 'Ї'.repeat(40);
    const facts = [1, 2, 3, 4, 5].flatMap((n) => [launch({ id: `l${n}`, place: long }), alert({ id: `b${n}`, place: long })]);
    const caption = buildFocusCaption(emptyStatus(), new Date(NOW), { extra: 'н'.repeat(500), data: dataWith(facts) });
    expect(caption.length).toBeLessThan(1024);
    expect(caption.match(/…та ще 4/g)).toHaveLength(2);
  });
});

describe('«що летить»', () => {
  const warning = { id: 'w1', type: 'missile', title: 'Загроза ракет', advisory: true, lat: 46.1, lon: 33.6 };
  const board = (region) => formatEtaBoard(buildEtaBoard({ threats: [warning], region, geo }), {
    data: dataWith([launch(), alert()]),
  });

  it.each([['country', null], ['region', kyivCity]])('shows both lines after «Попередження» (%s)', (_, region) => {
    const text = board(region);
    expect(text).toContain('Попередження');
    expect(text.indexOf('Попередження')).toBeLessThan(text.indexOf(LAUNCH_LINE));
    expect(text).toContain(`${LAUNCH_LINE}\n${ALERT_LINE}`);
  });

  it.each([['country', null], ['region', kyivCity]])('says a list is down (%s)', (_, region) => {
    const data = dataWith([], ['drone-launches', 'ballistic-alerts']);
    const text = formatEtaBoard(buildEtaBoard({ threats: [], region, geo }), { data });
    expect(text).toContain('⚠️ <b>Дані про пуски БпЛА, загрозу балістики і зліт МіГ-31К недоступні</b>');
  });
});

describe('the situation given to «чому тривога»', () => {
  it('carries both lines, plain', () => {
    const text = describeNationalSituation({ facts: [launch(), alert()], missing: [], now: NOW });
    expect(text).toContain('🛫 Пуски БпЛА: Орел ×3 · 20:10');
    expect(text).toContain('⚠️ Загроза балістики з боку: Крим · з 20:14');
    expect(text).not.toContain('<b>');
  });

  it('does not call the sky free of threats during a ballistic alert', () => {
    const text = describeNationalSituation({ facts: [alert()], now: NOW });
    expect(text).toContain('Цілей у повітрі за даними КОНТУР немає.');
    expect(text).not.toContain('Активних загроз за даними КОНТУР немає.');
  });

  it('gives up to ten', () => {
    const many = Array.from({ length: 12 }, (_, n) => launch({ id: `l${n}`, place: `М${n}` }));
    expect(describeNationalSituation({ facts: many, now: NOW })).toContain('…та ще 2');
  });
});

describe('dataFingerprint', () => {
  const fp = (facts) => dataFingerprint({ threats: [], alerts: {}, facts });

  it('changes with the launches and alerts, not with their order', () => {
    const base = fp([launch(), alert()]);
    expect(fp([launch(), alert(), launch({ id: 'l2' })])).not.toBe(base);
    expect(fp([launch({ count: 4 }), alert()])).not.toBe(base);
    expect(fp([launch()])).not.toBe(base);
    expect(fp([alert(), launch()])).toBe(base);
  });
});

describe('MiG-31K in the air', () => {
  const warning = { id: 'm1', type: 'mig31k', title: 'МіГ-31К', advisory: true, lat: 53.1, lon: 37.7, region: null };
  const data = () => dataWith([carrier()]);
  const status = () => buildRegionStatus({ region: kyivCity, threats: [warning], alerts: {}, geo });

  it('is one line, after the ballistic alert, from the earliest time, with no count or place', () => {
    const facts = [carrier({ id: 'm2', at: '2026-12-27T18:00:00Z', count: 2 }), carrier({ place: 'Саваслейка' }), alert()];
    expect(lines(facts)).toEqual(['⚠️ Загроза балістики з боку: Крим · з 20:14', '🛩️ Зліт МіГ-31К · з 19:51']);
    expect(describeActive({ facts }).carriers).toHaveLength(2);
  });

  it('gives no time when the entry carried none', () => {
    expect(lines([carrier({ since: undefined })])).toEqual(['🛩️ Зліт МіГ-31К']);
  });

  it('keeps anything from being called quiet', () => {
    expect(ballisticsOpen(describeActive({ facts: [carrier()] }))).toBe(true);
  });

  it.each([
    ['region report', () => formatRegionReport(status(), { html: true, data: data() })],
    ['region caption', () => buildFocusCaption(status(), new Date(NOW), { data: data() })],
    ['national report', () => buildNationalReport({ threats: [warning], alerts: {}, data: data() })],
    ['«що летить»', () => formatEtaBoard(buildEtaBoard({ threats: [warning], geo }), { data: data() })],
    ['«підліт»', () => formatEtaBoard(buildEtaBoard({ threats: [warning], region: kyivCity, geo }), { data: data() })],
  ])('%s says it once, with no ✅', (_, answer) => {
    const text = answer();
    expect(text).toContain(MIG_LINE);
    expect(text.match(/МіГ-31К/g)).toHaveLength(1);
    expect(text).not.toContain('✅');
  });

  it('is said once in the situation given to «чому тривога»', () => {
    const text = describeNationalSituation({ threats: [warning], facts: [carrier()], now: NOW });
    expect(text.match(/МіГ-31К/g)).toHaveLength(1);
    expect(text).toContain('Цілей у повітрі за даними КОНТУР немає.');
    expect(text).not.toContain('Активних загроз за даними КОНТУР немає.');
  });

  it('keeps the other targets in the list', () => {
    const uav = { id: 'u', type: 'uav', title: 'БпЛА', lat: 50, lon: 30 };
    const text = buildNationalReport({ threats: [warning, uav], alerts: {}, data: data() });
    expect(text).toContain('БпЛА ×1');
    expect(text.match(/МіГ-31К/g)).toHaveLength(1);
  });

  // With no line to stand in its place, taking it off the list would be silence.
  it('stays in the national list when the data carries no fact of it', () => {
    const text = buildNationalReport({ threats: [warning], alerts: {}, data: dataWith() });
    expect(text).toContain('МіГ-31К ×1');
    expect(text).not.toContain('✅');
  });
});

describe('the time of a line', () => {
  const NO_TIME = { since: undefined };

  it('is left out for an entry that carried no time', () => {
    expect(lines([launch(NO_TIME), alert(NO_TIME)]))
      .toEqual(['🛫 Пуски БпЛА: Орел ×3', '⚠️ Загроза балістики з боку: Крим']);
    expect(lines([alert({ ...NO_TIME, place: '' })])).toEqual(['⚠️ Загроза балістики']);
  });

  it('is the first report’s for a launch, however its timestamp moves', () => {
    expect(lines([launch({ at: '2026-12-27T18:40:00Z', since: '2026-12-27T18:10:00Z' })]))
      .toEqual(['🛫 Пуски БпЛА: Орел ×3 · 20:10']);
  });
});

describe('a MiG-31K whose point is inside a region', () => {
  // A base in Crimea: the point is the carrier's base, not a place at risk.
  const region = resolveRegion('крим');
  const crimea = { ...geo, oblasts: collection(square(region.geoKey, 32.4, 44.3, 36.7, 46.2)) };
  const mapper = createKonturMapper({ now: () => NOW });
  mapper.observe('ballistic-alerts', [{
    threat_id: 'm1', threat_type: 'Mig31K', timestamp: '2026-12-27T17:51:00Z',
    location: { name: 'Міг-31К', lat: 45.09, lon: 33.6 },
  }], NOW);
  const { threats, facts } = mapper.view({ geo: crimea });

  it('is in none of that region’s lists, and is said once', () => {
    const status = buildRegionStatus({ region, threats, alerts: {}, geo: crimea });
    expect([...status.threatsIn, ...status.threatsNear, ...status.threatsFar, ...status.threatsArea]).toEqual([]);
    for (const text of [
      formatRegionReport(status, { html: true, data: dataWith(facts) }),
      buildFocusCaption(status, new Date(NOW), { data: dataWith(facts) }),
    ]) {
      expect(text).toContain(MIG_LINE);
      expect(text.match(/МіГ-31К/g)).toHaveLength(1);
    }
  });
});
