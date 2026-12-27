/**
 * Kontur lists every missile of a salvo as an entry of its own, each placed
 * where it is going. Read one by one, seven on Київ looked like seven lines of
 * missiles over the city. Shown, they are one line with their sum; everything
 * that decides what to say still sees every id.
 */
import { describe, it, expect, vi } from 'vitest';

import { createKonturMapper } from '../sources/konturThreats.js';
import { joinSalvos } from '../neptun/salvo.js';
import { buildRegionStatus, formatRegionReport, buildFocusCaption } from '../neptun/regionContext.js';
import { buildEtaBoard, formatEtaBoard } from '../neptun/etaBoard.js';
import { describeNationalSituation } from '../neptun/whyContext.js';
import { createAlertWatcher } from '../neptun/alertWatcher.js';
import { createBallisticAttack } from '../neptun/ballisticAttack.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const NOW = Date.parse('2026-12-27T16:16:00Z');
const KYIV = resolveRegion('київ');
const GEO = { oblasts: { features: [] }, raions: { features: [] } };
const NO_ALERTS = { oblasts: [], raions: [], cities: [], unknown: false };
const AT_KYIV = { name: 'Київ', lat: 50.4501, lon: 30.5234 };
const AT_TSERKVA = { name: 'Біла Церква', lat: 49.7968, lon: 30.1311 };

/** Entries as the bot gets them from a list of Kontur's, the ballistic one unless said. */
function fromKontur(entries, endpoint = 'ballistic-missiles', type = 'Ballistic') {
  const mapper = createKonturMapper({ now: () => NOW });
  mapper.observe(endpoint, entries.map((entry, n) => ({
    threat_id: `m${n}`,
    threat_type: type,
    timestamp: new Date(NOW - n * 5_000).toISOString(),
    target_position: AT_KYIV,
    count: 1,
    ...entry,
  })), NOW);
  return mapper.view({ geo: GEO }).threats;
}

/** Seven on Київ and one on Біла Церква. */
const salvo = () => fromKontur(Array.from({ length: 8 }, (_, n) => (n === 5 ? { target_position: AT_TSERKVA } : {})));

const statusOf = (threats) => buildRegionStatus({ region: KYIV, threats, alerts: NO_ALERTS, geo: GEO });
const linesWith = (text, part) => text.split('\n').filter((line) => line.includes(part));

describe('joinSalvos', () => {
  it('joins the same thing going to the same place, with the sum and the newest report', () => {
    const threats = fromKontur([{ timestamp: new Date(NOW - 60_000).toISOString() }, { count: 3 }, { target_position: AT_TSERKVA }]);
    const before = structuredClone(threats);
    const joined = joinSalvos(threats);

    expect(joined).toHaveLength(2);
    expect(joined[0]).toMatchObject({ count: 4, locality: 'Київ', updatedAt: new Date(NOW - 5_000).toISOString() });
    expect(joined[1]).toEqual(threats[2]);
    // The entries the watchers hold are left as they were.
    expect(threats).toEqual(before);
  });

  it('joins by the coordinates where the place has no name', () => {
    const at = { lat: 50.45, lon: 30.52 };
    expect(joinSalvos(fromKontur([{ target_position: at }, { target_position: at }]))).toHaveLength(1);
    expect(joinSalvos(fromKontur([{ target_position: at }, { target_position: { lat: 49.8, lon: 30.1 } }]))).toHaveLength(2);
  });

  it('keeps apart what is not the same: subtype, staleness, a position of its own', () => {
    const [plain, zircon] = fromKontur([{}, { threat_type: 'Zircon' }]);
    expect(joinSalvos([plain, zircon])).toHaveLength(2);
    expect(joinSalvos([plain, { ...plain, id: 'old', stale: true }])).toHaveLength(2);
    const drone = { type: 'uav', title: 'БпЛА', lat: 50.45, lon: 30.52, locality: 'Київ' };
    expect(joinSalvos([{ ...drone, id: 'd1' }, { ...drone, id: 'd2' }])).toHaveLength(2);
    // A drone and a missile aimed at one town are two things.
    expect(joinSalvos([plain, { ...drone, id: 'd3', destination: true, lat: plain.lat, lon: plain.lon }])).toHaveLength(2);
  });

  it('never joins advisories or oblast-wide tracks', () => {
    const [entry] = fromKontur([{}]);
    expect(joinSalvos([{ ...entry, advisory: true }, { ...entry, advisory: true }])).toHaveLength(2);
    expect(joinSalvos([{ ...entry, areaOnly: true }, { ...entry, areaOnly: true }])).toHaveLength(2);
  });
});

describe('a salvo in the region report', () => {
  it('has a block of its own, one line with the sum, and nothing claimed to be there', () => {
    const text = formatRegionReport(statusOf(salvo()));

    expect(text).toContain('⚠️ Курсом на регіон — 7\n• 💥 Балістика ×7 · курсом на Київ');
    expect(text).not.toContain('У регіоні');
    expect(linesWith(text, 'курсом на Київ')).toHaveLength(1);
    expect(text).toContain('📡 Поблизу — 1\n• 💥 Балістика · курсом на Біла Церква (~78 км на південь)');
    expect(text).not.toContain('Загроз у регіоні та поблизу не зафіксовано');
  });

  it('says the same in the map caption', () => {
    const caption = stripHtml(buildFocusCaption(statusOf(salvo()), new Date(NOW)));

    expect(caption).toContain('⚠️ Курсом на регіон — 7\n• 💥 Балістика ×7 · курсом на Київ');
    expect(caption).toContain('• 💥 Балістика · курсом на Біла Церква (~78 км на пд)');
    expect(caption).not.toContain('У регіоні');
  });

  it('counts in «У регіоні» only what is there', () => {
    const drone = { id: 'd', type: 'uav', title: 'БпЛА', lat: 50.5, lon: 30.6, heading: 200 };
    const text = formatRegionReport(statusOf([...salvo(), drone]));

    expect(text).toContain('⚠️ У регіоні — 1\n• ✈️ БпЛА');
    expect(text).toContain('⚠️ Курсом на регіон — 7\n• 💥 Балістика ×7 · курсом на Київ');
  });

  it('holds its line limit over both blocks together, and says how many are left out', () => {
    const drones = Array.from({ length: 3 }, (_, n) => ({ id: `d${n}`, type: 'uav', title: 'БпЛА', lat: 50.5, lon: 30.6 + n / 100 }));
    // Three places near the centre, so three lines that cannot be joined.
    const aimed = fromKontur(['Троєщина', 'Оболонь', 'Оболонь', 'Дарниця'].map((name) => ({
      target_position: { ...AT_KYIV, name },
    })));
    const text = formatRegionReport(statusOf([...drones, ...aimed]), { maxIn: 4 });

    expect(linesWith(text, '• ')).toHaveLength(4);
    expect(text).toContain('⚠️ Курсом на регіон — 4');
    // Two lines hidden, one missile each: the title stays the sum of what is shown and what is not.
    expect(text).toMatch(/Курсом на регіон — 4\n• [^\n]+Троєщина\n…та ще 3/);
  });

  it('keeps a long caption under the limit with both blocks', () => {
    const many = Array.from({ length: 30 }, (_, n) => ({ target_position: { ...AT_KYIV, name: `Мікрорайон з довгою назвою ${n}` } }));
    const drones = Array.from({ length: 20 }, (_, n) => ({ id: `d${n}`, type: 'uav', title: 'БпЛА', lat: 50.5, lon: 30.6, locality: `Селище з довгою назвою ${n}` }));
    const caption = buildFocusCaption(statusOf([...fromKontur(many), ...drones]), new Date(NOW), { extra: 'x'.repeat(400) });

    expect(caption.length).toBeLessThanOrEqual(1000);
    expect(caption).toContain('Курсом на регіон — 30');
  });
});

describe('a salvo on /eta', () => {
  const board = (threats, opts) => buildEtaBoard({ threats, geo: GEO, now: NOW, ...opts });

  it('is one line, for the chat\'s own region and in the list', () => {
    const made = board(salvo(), { own: [KYIV] });
    const text = stripHtml(formatEtaBoard(made));

    expect(text).toContain('📍 Київ: 💥 Балістика ×7: курсом на Київ · час невідомий');
    expect(text).not.toContain('і ще');
    expect(linesWith(text, 'курсом на Київ')).toHaveLength(2); // the own line and the list
    expect(linesWith(text, 'курсом на Біла Церква')).toHaveLength(1);
    expect(made.missiles).toBe(8);
  });

  it('counts in «і ще» the lines after the first', () => {
    const kinzhal = fromKontur([{}, {}, { threat_type: 'Kinzhal' }, { threat_type: 'Kinzhal' }]);
    const text = stripHtml(formatEtaBoard(board(kinzhal, { own: [KYIV] })));

    expect(text).toContain('Балістика ×2: курсом на Київ · час невідомий (і ще 1)');
  });

  it('is one line for «підліт київ», with the rest still counted elsewhere', () => {
    const made = board(salvo(), { region: KYIV });
    const text = stripHtml(formatEtaBoard(made));

    expect(linesWith(text, 'Балістика')).toEqual(['💥 Балістика ×7: курсом на Київ · час невідомий']);
    expect(made.elsewhere).toBe(1);
    expect(text).toContain('Ще 1 ракета у повітрі деінде');
  });
});

describe('a salvo in the facts for «чому тривога»', () => {
  it('names where it is aimed as a course, not as a place it is near', () => {
    const drone = { id: 'd', type: 'uav', lat: 50.5, lon: 30.6, locality: 'Бровари' };
    const text = describeNationalSituation({ threats: [...salvo(), drone], now: NOW });

    expect(text).toContain('• Балістика ×8 (курсом на: Київ, Біла Церква)');
    expect(text).toContain('• БпЛА ×1 (біля: Бровари)');
  });
});

describe('what decides still sees every entry of a salvo', () => {
  // Guided bombs come the same way, and are the watcher's to tell: ballistics are the attack's.
  it('the alert watcher announces every id', async () => {
    const notify = vi.fn();
    const box = { threats: [], clock: NOW };
    const watcher = createAlertWatcher({
      getSnapshot: () => ({ threats: box.threats, alerts: NO_ALERTS }),
      getGeo: async () => GEO,
      notify,
      listRegions: () => [{ region: KYIV, chatIds: ['1'] }],
      now: () => box.clock,
    });
    await watcher.tick();
    box.clock += 15_000;
    box.threats = fromKontur(Array.from({ length: 8 }, () => ({})), 'guided-bombs', 'Kab');
    await watcher.tick();

    const told = notify.mock.calls.flatMap(([event]) => (event.events ?? []).map(({ threat }) => threat.id));
    expect(told.sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
  });

  it('the attack holds every id', () => {
    const attack = createBallisticAttack({ now: () => NOW });
    attack.targets(salvo(), { known: true });

    expect(attack.current().targets.map((target) => target.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
  });
});
