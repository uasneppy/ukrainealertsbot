// The way of launches and alerts from the snapshot to each answer in bot.js: a
// step that drops `facts` leaves an answer that looks complete and is not.
import { describe, expect, it, vi } from 'vitest';

import { dataStamp, getWhyInputs, recordNight, withActiveLines } from '../bot.js';
import { describeDataTime } from '../neptun/mapScene.js';

const NOW = Date.parse('2026-12-27T18:15:00Z');
const since = '2026-12-27T18:14:00Z';
const alert = { id: 'b1', kind: 'ballistic_threat', at: since, since, place: 'Крим', count: null };
const ALERT_LINE = '⚠️ <b>Загроза балістики</b> з боку: Крим · з 20:14';
const snapshot = (over = {}) => ({
  threats: [], facts: [alert], missing: ['drone-launches'],
  alerts: { oblasts: [], raions: [], cities: [], unknown: false },
  dataAt: NOW, dataAgeMs: 0, ...over,
});

describe('dataStamp', () => {
  it('carries the facts and what is missing', () => {
    expect(dataStamp(snapshot())).toEqual({ dataAt: NOW, dataAgeMs: 0, missing: ['drone-launches'], facts: [alert] });
  });
});

describe('getWhyInputs', () => {
  it('gives the model the facts and the gaps of the snapshot', async () => {
    const inputs = await getWhyInputs({ getData: async () => snapshot(), getPosts: async () => [] });
    expect(inputs.situation).toContain('⚠️ Загроза балістики з боку: Крим · з 20:14');
    expect(inputs.situation).toContain('Дані про пуски БпЛА недоступні');
    expect(inputs.data.active.alerts).toHaveLength(1);
  });
});

describe('recordNight', () => {
  it('records the targets and the facts of a snapshot', () => {
    const log = { recordThreats: vi.fn(), recordFacts: vi.fn() };
    const snap = snapshot({ threats: [{ id: 't1' }] });
    recordNight(log, snap);
    expect(log.recordThreats).toHaveBeenCalledWith(snap.threats);
    expect(log.recordFacts).toHaveBeenCalledWith(snap.facts);
  });
});

describe('withActiveLines', () => {
  const data = (facts, missing = []) => describeDataTime({ dataAt: NOW, dataAgeMs: 0, facts, missing, now: NOW });

  it('adds the lines under the AI’s text', () => {
    expect(withActiveLines('<b>Причина</b>', data([alert]))).toBe(`<b>Причина</b>\n\n${ALERT_LINE}`);
  });

  it('says which lists are down', () => {
    expect(withActiveLines('текст', data([], ['ballistic-alerts'])))
      .toBe('текст\n\n⚠️ <b>Дані про загрозу балістики і зліт МіГ-31К недоступні</b>');
  });

  it('escapes a place', () => {
    expect(withActiveLines('текст', data([{ ...alert, place: '<x>' }]))).toContain('&lt;x&gt;');
  });

  it('leaves the text alone with nothing to add', () => {
    expect(withActiveLines('текст', data([]))).toBe('текст');
  });
});
