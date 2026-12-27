import { describe, expect, it } from 'vitest';
import { DATA_CREDIT, missingNote, sirenLine } from '../neptun/sourceNotes.js';
import { buildRegionStatus } from '../neptun/regionContext.js';
import { resolveRegion } from '../neptun/regionResolver.js';

const SINCE = '2026-12-26T00:11:00Z'; // 02:11 in Kyiv
const NOW = Date.parse('2026-12-26T00:14:00Z');
const entry = (key, level = 'red', extra = {}) => ({ key, name: key, since: SINCE, level, reasons: [], ...extra });
const statusOf = (name, alerts) => buildRegionStatus({ region: resolveRegion(name), alerts });
const line = (names, alerts) => sirenLine({ statuses: names.map((n) => statusOf(n, alerts)), now: NOW });

describe('sirenLine — the official siren said next to a warning', () => {
  it('names the region under alert and since when', () => {
    expect(line(['київ'], { oblasts: [entry('м. київ')] })).toBe('🔴 Офіційна тривога: Київ, з 02:11');
  });

  it('gives two regions two lines, each with its own level', () => {
    const alerts = { oblasts: [entry('м. київ'), entry('київська', 'yellow')] };
    expect(line(['київ', 'київська область'], alerts))
      .toBe('🔴 Офіційна тривога: Київ, з 02:11\n🟡 Офіційна тривога: Київська область, з 02:11');
  });

  it('does not put a whole oblast under an alert of some of its districts', () => {
    const alerts = { raions: [entry('броварський', 'red', { oblast: 'Київська область' })] };
    expect(line(['київська область'], alerts)).toBe('🔴 Офіційна тривога: Київська область (окремі райони), з 02:11');
  });

  it('says none is on', () => {
    expect(line(['київ', 'харків'], { oblasts: [] })).toBe('Офіційна тривога у ваших регіонах не оголошена.');
  });

  const hromada = (key, level) =>
    entry(key, level, { name: `${key} територіальна громада`, oblast: 'Харківська область', place: 'hromada' });
  const local = 'Офіційна тривога лише в окремих громадах: Харківська область';

  it('does not deny a siren that is on in a single hromada of the oblast', () => {
    expect(line(['харківська область'], { cities: [hromada('липецька', 'red')] })).toBe(`🔴 ${local}`);
  });

  it('takes the colour of the worst of those hromadas', () => {
    expect(line(['харківська область'], { cities: [hromada('липецька', 'yellow')] })).toBe(`🟡 ${local}`);
    expect(line(['харківська область'], { cities: [hromada('липецька', 'yellow'), hromada('вовчанська', 'red')] }))
      .toBe(`🔴 ${local}`);
  });

  it('keeps that line beside the lines of other regions', () => {
    const alerts = { oblasts: [entry('м. київ')], cities: [hromada('липецька', 'red')] };
    expect(line(['київ', 'харківська область'], alerts)).toBe(`🔴 Офіційна тривога: Київ, з 02:11\n🔴 ${local}`);
    expect(line(['київ', 'харківська область'], { cities: [hromada('липецька', 'red')] })).toBe(`🔴 ${local}`);
  });

  it('says it does not know rather than that none is on', () => {
    expect(line(['київ'], { oblasts: [], raions: [], cities: [], unknown: true })).toBe('Дані про офіційну тривогу недоступні.');
  });

  it('counts the oblasts for a chat that follows the whole country', () => {
    const alerts = {
      oblasts: ['харківська', 'сумська', 'луганська'].map((k) => entry(k)),
      raions: [
        entry('броварський', 'red', { oblast: 'Київська область' }),
        entry('бучанський', 'red', { oblast: 'Київська область' }),
        entry('одеський', 'red', { oblast: 'Одеська область' }),
        entry('сумський', 'red', { oblast: 'Сумська область' }),
      ],
    };
    expect(line(['україна'], alerts)).toBe('Офіційна тривога: областей — 5.');
  });

  it('is empty only when there are no regions', () => {
    expect(sirenLine({ statuses: [], now: NOW })).toBe('');
  });
});

describe('missingNote', () => {
  it.each([
    [[], ''],
    [['drone-launches', 'ballistic-alerts'], ''],
    [['ballistic-missiles'], 'Дані про балістику недоступні'],
    [['ballistic-missiles', 'ballistic-alerts'], 'Дані про балістику недоступні'],
    [['guided-bombs', 'cruise-missiles'], 'Дані про КАБ і крилаті ракети недоступні'],
    [['cruise-missiles'], 'Дані про КАБ і крилаті ракети недоступні'],
    [['drones', 'cruise-missiles', 'guided-bombs', 'ballistic-missiles'], 'Дані про цілі недоступні'],
    [['drones'], 'Дані про цілі недоступні'],
    [['ballistic-missiles', 'guided-bombs'], 'Дані про цілі недоступні'],
  ])('%j → %j', (missing, note) => {
    expect(missingNote(missing)).toBe(note);
  });

  it('credits both sources', () => {
    expect(DATA_CREDIT).toBe('Дані: КОНТУР · alerts.in.ua');
  });
});
