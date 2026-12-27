/**
 * One message per chat for one attack. Too few sounds and a person sleeps
 * through a missile; too many and the bot is muted, which ends the same way.
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  OWN_CITY_KM, aimedAt, stepFor, formatAttack, createAttackMessages,
} from '../neptun/attackMessages.js';
import { createBallisticAttack, summarize } from '../neptun/ballisticAttack.js';
import { createMessageEditor } from '../neptun/messageEditor.js';
import { isSuperseded } from '../neptun/notifyPolicy.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { getAttackState, loadAttackState, recordAttackState, flushAttackState, __resetAttackState } from '../neptun/attackState.js';

const geo = {
  oblasts: JSON.parse(fs.readFileSync(new URL('../neptun/boundaries/oblasts.geojson', import.meta.url))),
};

const T0 = Date.parse('2026-12-27T00:11:00Z'); // 02:11 in Kyiv
const MIN = 60_000;

const PLACES = {
  'Київ': { lat: 50.45, lon: 30.52, region: 'м. Київ' },
  'Троєщина': { lat: 50.51, lon: 30.6, region: 'м. Київ' },
  'Бориспіль': { lat: 50.353, lon: 30.955, region: 'Київська область' },
  'Харків': { lat: 49.99, lon: 36.23, region: 'Харківська область' },
  'Запоріжжя': { lat: 47.84, lon: 35.14, region: 'Запорізька область' },
  'Луцьк': { lat: 50.747, lon: 25.325, region: 'Волинська область' },
};

const region = (name) => resolveRegion(name);
const flush = () => new Promise((resolve) => setImmediate(resolve));
const siren = (key, since = '2026-12-27T00:11:00Z') => ({ key, since });

/**
 * The module over a real attack record, with a sender that delivers at once
 * unless a test says what becomes of a message.
 */
function setup({ chats = { 1: ['київ'] }, initialState, attackState, ...options } = {}) {
  let t = T0;
  const now = () => t;
  const attack = createBallisticAttack({ now, initialState: attackState });
  if (!attackState) attack.targets([], { known: true }, T0 - MIN);
  const world = {
    threats: [], missing: [], down: false, busy: false, settings: {},
    alerts: { oblasts: [], raions: [], cities: [], unknown: false },
    chats: new Map(Object.entries(chats).map(([id, names]) => [id, names.map(region)])),
    outcome: () => 'sent',
  };
  const sent = [];
  const edits = [];
  const saved = [];
  let messageId = 100;
  let msgs;
  const sendTo = vi.fn((chatId, text, opts) => {
    const message = { chatId, text, ...opts, id: null };
    sent.push(message);
    const result = world.outcome(message);
    if (result === 'sent') deliver(message);
    return Promise.resolve(result);
  });
  function deliver(message) {
    message.id = ++messageId;
    msgs.onSent({ chatId: message.chatId, text: message.text, meta: message.meta }, { message_id: message.id });
  }
  const edit = vi.fn(async (call) => { edits.push(call); });
  msgs = createAttackMessages({
    attack,
    getSnapshot: () => (world.down ? null : {
      threats: world.threats, missing: world.missing, alerts: world.alerts, skewMs: world.skewMs,
    }),
    getGeo: () => geo,
    subscriptions: () => [...world.chats].map(([chatId, regions]) => ({ chatId, regions })),
    getSettings: (chatId) => world.settings[chatId] ?? {},
    sendTo,
    editor: createMessageEditor({ edit, now }),
    busy: () => world.busy,
    initialState,
    onState: (state) => saved.push(state),
    now,
    log: { warn: vi.fn(), error: vi.fn() },
    ...options,
  });

  // A check that is not waited for, for when an edit never comes back.
  const begin = async (min) => {
    t = T0 + min * MIN;
    msgs.check();
    await flush();
  };
  const at = async (min) => {
    t = T0 + min * MIN;
    await msgs.check();
    await flush();
  };
  const post = (kind, min, fields = {}) => {
    t = T0 + min * MIN;
    attack.post({ kind, channel: '@kpszsu', count: null, regions: [], origin: null, at: t, ...fields }, t);
  };
  const missile = (id, place, min, extra = {}) => ({
    id, type: 'ballistic', locality: place, ...PLACES[place], updatedAt: new Date(T0 + min * MIN).toISOString(), ...extra,
  });
  const sounds = (chatId = '1') => sent.filter((m) => m.chatId === chatId && !m.silent);
  const quiet = (chatId = '1') => sent.filter((m) => m.chatId === chatId && m.silent);
  const lastText = () => edits.at(-1)?.text ?? sent.at(-1)?.text;
  return { msgs, attack, world, sent, edits, edit, saved, at, begin, post, missile, deliver, sounds, quiet, lastText };
}

describe('when a chat hears a new sound', () => {
  it('threat, launch, yours: three messages with sound, the rest are edits', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.post('ballistic_launch', 1);
    await h.at(1);
    h.world.threats = [h.missile('a', 'Київ', 2)];
    await h.at(2);
    expect(h.sounds().map((m) => m.meta.step)).toEqual([1, 2, 3]);
    expect(h.sent[0]).toMatchObject({ urgency: 0, ttlMs: 90_000, meta: { kind: 'attack' } });

    const many = [h.missile('a', 'Київ', 3)];
    for (let n = 0; n < 12; n++) {
      many.push(h.missile(`b${n}`, 'Київ', 3 + n * 0.1));
      h.world.threats = [...many];
      await h.at(3 + n * 0.1);
    }
    for (let n = 0; n < 8; n++) {
      h.post('ballistic_launch', 5 + n * 0.2, { regions: ['c:київ'] });
      await h.at(5 + n * 0.2);
    }
    expect(h.sent).toHaveLength(3);
    expect(h.lastText()).toContain('13 ракет');
  });

  it('starts at the highest step it knows', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].meta.step).toBe(3);
  });

  it('a launch at another city is silent', async () => {
    const h = setup({ chats: { 1: ['львів'] } });
    h.world.threats = [h.missile('a', 'Харків', 0)];
    await h.at(0);
    await h.at(0.5);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].silent).toBe(true);
    expect(h.sent[0].text).toContain('Пуск балістики');
    expect(h.sent[0].text).toContain('Харків: балістика ×1');
    expect(h.sent[0].text).not.toContain('ціль');
  });

  it('after a threat, a launch elsewhere is only an edit', async () => {
    const h = setup({ chats: { 1: ['львів'] } });
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.threats = [h.missile('a', 'Харків', 1)];
    await h.at(1);
    h.post('ballistic_launch', 1.5);
    await h.at(1.5);
    expect(h.sent).toHaveLength(1);
    expect(h.lastText()).toContain('Харків');
  });

  it('a new wave on your city rings although the attack never stopped', async () => {
    const h = setup();
    for (let min = 0; min <= 56; min++) {
      const wave = Math.floor(min / 8);
      h.world.threats = [h.missile(`h${wave}`, 'Харків', min)];
      if (min <= 3) h.world.threats.push(h.missile('k1', 'Київ', min));
      if (min >= 50) h.world.threats.push(h.missile('k2', 'Київ', min));
      await h.at(min);
    }
    expect(h.sounds().map((m) => m.meta.step)).toEqual([3, 3]);
    const second = h.sounds()[1];
    expect(second.text).toContain('з 03:01: 1 ракета, з них зараз у даних 1.');
    expect(second.text).toContain('Київ: балістика ×1');
  });

  it('Київ and Київщина are one attack', async () => {
    const h = setup({ chats: { 1: ['київ', 'київська область'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    await h.at(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].text).toContain('Балістика: ціль — Київ</b>');
  });

  it('a city and a town of the oblast around Київ are one oblast', async () => {
    const h = setup({ chats: { 1: ['київ', 'біла церква'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats.push(h.missile('b', 'Київ', 1, { locality: 'Біла Церква', lat: 49.796, lon: 30.131 }));
    await h.at(1);
    expect(h.sent).toHaveLength(1);
    expect(h.lastText()).toContain('ціль — Київ, Біла Церква');
  });

  it('a second region in another oblast sounds again, once', async () => {
    const h = setup({ chats: { 1: ['київ', 'харків'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats.push(h.missile('b', 'Харків', 1));
    await h.at(1);
    h.world.threats.push(h.missile('c', 'Харків', 2));
    await h.at(2);
    expect(h.sounds()).toHaveLength(2);
    expect(h.sounds()[1].text).toContain('ціль — Київ, Харків');
  });

  it('a post names a direction, and Kontur later the target, without a second sound', async () => {
    const h = setup();
    h.post('ballistic_launch', 0, { regions: ['o:київська'] });
    await h.at(0);
    expect(h.sent[0].text).toContain('Балістика: напрямок — Київська область');
    h.world.threats = [h.missile('a', 'Київ', 0.2)];
    await h.at(0.5);
    expect(h.sent).toHaveLength(1);
    expect(h.lastText()).toContain('ціль — Київ');
  });
});

describe('a threat after a message without sound', () => {
  const lviv = () => setup({ chats: { 1: ['львів'] } });
  const copy = (value) => JSON.parse(JSON.stringify(value));
  /** A chat elsewhere that Kontur's missile on Київ reached before any post. */
  const toldQuietly = async () => {
    const h = lviv();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect([h.sounds().length, h.quiet().length]).toEqual([0, 1]);
    return h;
  };

  it.each([
    ['a post', {}],
    ['a Kontur fact', { channel: 'КОНТУР', origin: 'Крим' }],
  ])('Kontur first, then %s: one message with sound, and the older one is closed', async (_, fields) => {
    const h = await toldQuietly();
    h.post('ballistic_threat', 0.2, fields);
    await h.at(0.2);
    expect(h.sounds()).toHaveLength(1);
    expect(h.sounds()[0].text).toContain('Київ: балістика ×1');
    expect(h.edits.find((e) => e.messageId === h.sent[0].id).text).toContain('Далі — у новішому повідомленні нижче.');
    await h.at(0.4);
    expect(h.sent).toHaveLength(2);
  });

  it('the threat first, then Kontur: one message with sound and a silent edit', async () => {
    const h = lviv();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.threats = [h.missile('a', 'Київ', 0.2)];
    await h.at(0.2);
    expect([h.sounds().length, h.quiet().length]).toEqual([1, 0]);
    expect(h.lastText()).toContain('Київ: балістика ×1');
  });

  it('both before the first check: one message, with sound', async () => {
    const h = lviv();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    h.attack.targets(h.world.threats, { known: true }, T0);
    h.post('ballistic_threat', 0);
    await h.at(0);
    expect([h.sounds().length, h.quiet().length]).toEqual([1, 0]);
  });

  it('once: a second threat and «загроза триває» add nothing', async () => {
    const h = await toldQuietly();
    for (const min of [0.2, 3, 8]) {
      h.post('ballistic_threat', min);
      await h.at(min);
    }
    expect(h.sent).toHaveLength(2);
  });

  it('nothing for a chat that already had a sound in this attack', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_threat', 0.2);
    await h.at(0.2);
    expect(h.sent).toHaveLength(1);
  });

  it('no threat, no sound: a launch post naming another city stays silent', async () => {
    const h = await toldQuietly();
    h.post('ballistic_launch', 0.2, { regions: ['c:київ'] });
    await h.at(0.2);
    await h.at(1);
    expect(h.sent).toHaveLength(1);
  });

  it('nothing with «Балістика» off', async () => {
    const h = lviv();
    h.world.settings['1'] = { ballistic: false };
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_threat', 0.2);
    await h.at(0.2);
    expect(h.sent).toHaveLength(0);
  });

  it('a refused one is tried again after a minute', async () => {
    const h = await toldQuietly();
    h.world.outcome = () => 'failed';
    h.post('ballistic_threat', 0.2);
    await h.at(0.2);
    await h.at(0.7);
    expect(h.sounds()).toHaveLength(1);
    h.world.outcome = () => 'sent';
    await h.at(1.3);
    expect(h.sounds()).toHaveLength(2);
    await h.at(2.5);
    expect(h.sounds()).toHaveLength(2);
  });

  it('is not held back because the silent message was refused', async () => {
    const h = lviv();
    h.world.outcome = () => 'failed';
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_threat', 0.2);
    await h.at(0.2);
    expect(h.sounds()).toHaveLength(1);
  });

  const restart = async (first, { strip = false } = {}) => {
    const state = copy(first.msgs.state());
    const attackState = copy(first.attack.state());
    if (strip) {
      delete attackState.attack.threatHeard;
      for (const record of Object.values(state.chats)) {
        delete record.told.rang;
        delete record.confirmed.rang;
      }
    }
    const h = setup({ chats: { 1: ['львів'] }, initialState: state, attackState });
    h.world.threats = first.world.threats;
    return h;
  };

  it('after a restart the silent chat still hears the threat, once', async () => {
    const h = await restart(await toldQuietly());
    h.post('ballistic_threat', 1);
    await h.at(1);
    expect(h.sounds()).toHaveLength(1);
  });

  it('after a restart a chat that had its sound hears no second one', async () => {
    const first = await toldQuietly();
    first.post('ballistic_threat', 0.2);
    await first.at(0.2);
    const h = await restart(first);
    await h.at(1);
    h.post('ballistic_threat', 1.5);
    await h.at(1.5);
    expect(h.sent).toHaveLength(0);
  });

  it('a state saved without the fields loads, and a threat told then does not ring again', async () => {
    const first = lviv();
    first.post('ballistic_threat', 0);
    await first.at(0);
    const h = await restart(first, { strip: true });
    await h.at(1);
    h.post('ballistic_threat', 1.5);
    await h.at(1.5);
    expect(h.sent).toHaveLength(0);
    expect(h.msgs.stepOf('1')).toMatchObject({ step: 1 });
  });
});

describe('whose target it is', () => {
  const summaryOf = (threats) => {
    const attack = createBallisticAttack();
    attack.targets([], { known: true }, T0 - MIN);
    attack.targets(threats, { known: true }, T0);
    return { summary: summarize(attack.current()), attack: attack.current() };
  };
  const missile = (place, extra = {}) =>
    ({ id: place, type: 'ballistic', locality: place, ...PLACES[place], updatedAt: new Date(T0).toISOString(), ...extra });
  const how = (place, name) => aimedAt(summaryOf([missile(place)]).summary, region(name), geo)?.how ?? null;

  it('uses 15 km for a city\'s own', () => {
    expect(OWN_CITY_KM).toBe(15);
  });

  it.each([
    ['Київ', 'київ', 'own'],
    ['Троєщина', 'київ', 'own'],
    ['Бориспіль', 'київ', 'near'],
    ['Київ', 'київська область', 'near'],
    ['Бориспіль', 'київська область', 'own'],
    ['Київ', 'чернігів', null],
    ['Київ', 'чернігівська область', null],
    ['Запоріжжя', 'дніпро', null],
    ['Луцьк', 'рівне', null],
  ])('a missile on %s for %s: %s', (place, name, expected) => {
    expect(how(place, name)).toBe(expected);
  });

  it('matches an area-only target by the oblast name, never by its centroid', () => {
    const { summary } = summaryOf([missile('Харків', { areaOnly: true, locality: '', lat: 50.45, lon: 30.52 })]);
    expect(aimedAt(summary, region('київ'), geo)).toBeNull();
    expect(aimedAt(summary, region('харківська область'), geo).how).toBe('own');
  });

  describe('a target that names only an oblast', () => {
    const inOblast = (name, extra = {}) =>
      missile('Харків', { id: name, areaOnly: true, locality: name, region: name, lat: 46.8, lon: 30.2, ...extra });

    it.each([
      ['Одеська область', 'одеса', 'near'],
      ['Одеська область', 'одеська область', 'own'],
      ['Одеська область', 'львів', null],
      ['Одеська область', 'миколаїв', null],
      ['Київська область', 'київ', 'near'],
      ['Київська область', 'бровари', 'near'],
      ['Київська область', 'україна', null],
    ])('%s for %s: %s', (oblast, name, expected) => {
      expect(aimedAt(summaryOf([inOblast(oblast)]).summary, region(name), geo)?.how ?? null).toBe(expected);
    });

    it('rings for a city in it, names the oblast and says the place is not known', async () => {
      const h = setup({ chats: { 1: ['одеса'], 2: ['одеська область'], 3: ['львів'] } });
      h.world.threats = [inOblast('Одеська область')];
      await h.at(0);
      for (const chat of ['1', '2']) {
        const [message] = h.sounds(chat);
        expect(message.meta.step).toBe(3);
        expect(message.text.split('\n')[0]).toBe('💥 <b>Балістика: ціль — Одеська область</b>');
        expect(message.text).toContain('  • Одеська область: балістика ×1, точне місце невідоме\n');
      }
      expect(h.sounds('3')).toHaveLength(0);
      expect(h.quiet('3')[0].text).toContain('  • Одеська область: балістика ×1, точне місце невідоме\n');
    });

    it('names Київ\'s oblast the same way', async () => {
      const h = setup();
      h.world.threats = [inOblast('Київська область')];
      await h.at(0);
      expect(h.sounds()[0].text.split('\n')[0]).toBe('💥 <b>Балістика: ціль — Київська область</b>');
    });

    it('leaves the «поруч» title to a target near by a point, and stays in the place line', async () => {
      const h = setup();
      h.world.threats = [h.missile('a', 'Бориспіль', 0), inOblast('Київська область')];
      await h.at(0);
      const { text } = h.sounds()[0];
      expect(text.split('\n')[0]).toBe('💥 <b>Балістика: ціль поруч — Бориспіль</b>');
      expect(text).toContain('  • Київська область: балістика ×1, точне місце невідоме');
      expect(text).toContain('  • Бориспіль: балістика ×1\n');
    });

    it('counts towards the wave of a city in it', async () => {
      const h = setup({ chats: { 1: ['одеса'] } });
      h.world.threats = [inOblast('Одеська область')];
      await h.at(0);
      h.world.threats = [inOblast('Одеська область', { id: 'second', updatedAt: new Date(T0 + 11 * MIN).toISOString() })];
      await h.at(11);
      expect(h.sounds()).toHaveLength(2);
    });
  });

  it('takes a post by the rules that match posts to regions, own before near', () => {
    const attack = createBallisticAttack();
    attack.post({ kind: 'ballistic_launch', regions: ['o:київська', 'c:київ'], at: T0 }, T0);
    const summary = summarize(attack.current());
    expect(aimedAt(summary, region('київ'), geo)).toMatchObject({ how: 'own', lastNewAt: T0 });
    expect(aimedAt(summary, region('бровари'), geo).how).toBe('near');
    expect(aimedAt(summary, region('львів'), geo)).toBeNull();
  });

  it('names a nearby place in the title', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Бориспіль', 0)];
    await h.at(0);
    expect(h.sent[0].text).toContain('Балістика: ціль поруч — Бориспіль');
  });

  it('never gives a whole-country chat «elsewhere» or «yours»', () => {
    const { summary, attack } = summaryOf([missile('Київ')]);
    expect(stepFor(summary, attack, [region('україна')], geo)).toBe('launch');
    expect(stepFor(summary, attack, [region('львів')], geo)).toBe('elsewhere');
    expect(stepFor(summary, attack, [region('київ')], geo)).toBe('yours');
  });

  it('a whole-country chat gets threat and launch with sound', async () => {
    const h = setup({ chats: { 1: ['україна'] } });
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.threats = [h.missile('a', 'Київ', 1)];
    await h.at(1);
    expect(h.sounds().map((m) => m.meta.step)).toEqual([1, 2]);
    expect(h.sent[1].text).toContain('Офіційна тривога: областей — 0.');
  });
});

describe('the stand-down and the end', () => {
  it('gives the time the channel wrote it, not the time it was read', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.attack.post({ kind: 'ballistic_over', channel: '@kpszsu', at: T0 + 39 * MIN }, T0 + 45 * MIN);
    await h.at(45);
    await h.at(45.5);
    for (const { text } of [h.edits.at(-1), h.quiet()[0]]) {
      expect(text).toContain('⚪️ Відбій загрози балістики — @kpszsu, 02:50.');
    }
  });

  it('writes the stand-down into the message and says it once more without sound', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_over', 39);
    await h.at(39);
    await h.at(39.5);
    expect(h.edits.at(-1).text).toContain('⚪️ Відбій загрози балістики — @kpszsu, 02:50.');
    expect(h.edits.at(-1).text).not.toContain('Оновлено');
    expect(h.quiet()).toHaveLength(1);
    expect(h.quiet()[0].text).toContain('⚪️ Відбій загрози балістики — @kpszsu, 02:50.');
    expect(h.quiet()[0].text).toContain('Офіційна тривога у ваших регіонах не оголошена.');
    // It is not the attack message: nothing is retired for it.
    expect(h.edits.filter((e) => e.text.includes('нижче'))).toHaveLength(0);
  });

  it('sends none where a siren is on: the siren\'s own all-clear follows', async () => {
    const h = setup();
    h.world.alerts.oblasts = [siren('м. київ')];
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_over', 1);
    await h.at(1);
    h.world.alerts.oblasts = [];
    await h.at(2);
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1).text).toContain('Відбій загрози балістики');
  });

  it('sends it where the sirens are unknown', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.alerts = { oblasts: [], raions: [], cities: [], unknown: true };
    h.post('ballistic_over', 1);
    await h.at(1);
    expect(h.quiet()).toHaveLength(1);
    expect(h.quiet()[0].text).toContain('Дані про офіційну тривогу недоступні.');
  });

  it('tells nothing to a chat that was told nothing', async () => {
    const h = setup();
    h.world.settings['1'] = { ballistic: false };
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.post('ballistic_over', 1);
    await h.at(1);
    expect(h.sent).toHaveLength(0);
  });

  it('ends by silence without calling it an all-clear, and a late stand-down replaces that', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats = [];
    await h.at(11);
    expect(h.edits.at(-1).text).toContain(
      'Ракет більше немає в даних моніторингу. Це не відбій: орієнтуйтесь на офіційну тривогу.'
    );
    h.post('ballistic_over', 30);
    await h.at(30);
    expect(h.edits.at(-1).text).toContain('Відбій загрози балістики');
    expect(h.quiet()).toHaveLength(1);
  });

  it('does not claim the data is empty when the list is missing', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.down = true;
    await h.at(20);
    expect(h.edits.at(-1).text).toContain('Дані про офіційну тривогу недоступні.');
    expect(h.edits.at(-1).text).toContain('Оновлено');
    await h.at(61);
    const { text } = h.edits.at(-1);
    expect(text).toContain('Дані про балістику недоступні. Це не відбій: орієнтуйтесь на офіційну тривогу.');
    expect(text).not.toContain('Ракет більше немає');
  });

  it('says in a running attack that the list is missing', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats = [];
    h.world.missing = ['ballistic-missiles'];
    await h.at(1);
    const lines = h.lastText().split('\n');
    expect(h.lastText()).not.toContain('зараз у даних');
    expect(lines.indexOf('Дані про балістику недоступні.')).toBe(lines.length - 3);
  });

  it('gives an attack that ended while the bot was down its ending', async () => {
    const first = setup();
    first.world.threats = [first.missile('a', 'Київ', 0)];
    await first.at(0);
    const h = setup({ initialState: first.msgs.state(), attackState: first.attack.state() });
    await h.at(60);
    expect(h.sent).toHaveLength(0);
    expect(h.edits.at(-1)).toMatchObject({ chatId: '1', messageId: first.sent[0].id });
    expect(h.edits.at(-1).text).toContain('Ракет більше немає');
  });
});

describe('edits', () => {
  it('the siren line follows the siren', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.at(1);
    expect(h.edits.at(-1).text).toContain('🔴 Офіційна тривога: Київ, з 02:11');
    h.world.alerts = { oblasts: [], raions: [], cities: [], unknown: true };
    await h.at(2);
    expect(h.edits.at(-1).text).toContain('Дані про офіційну тривогу недоступні.');
    expect(h.sent).toHaveLength(1);
  });

  it('no more often than every 5 s, only when a line changed, never while warnings wait', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    await h.at(1);
    expect(h.edit).not.toHaveBeenCalled();
    h.world.threats.push(h.missile('b', 'Київ', 1.01));
    h.world.busy = true;
    await h.at(1.01);
    expect(h.edit).not.toHaveBeenCalled();
    h.world.busy = false;
    await h.at(1.02);
    expect(h.edit).toHaveBeenCalledTimes(1);
    h.world.threats.push(h.missile('c', 'Київ', 1.05));
    await h.at(1.05);
    expect(h.edit).toHaveBeenCalledTimes(1);
    await h.at(1.11);
    expect(h.edit).toHaveBeenCalledTimes(2);
  });

  it('writes the ending at once, and again after a pause on edits', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.edit.mockRejectedValueOnce({ response: { statusCode: 429, body: { parameters: { retry_after: 6 } } } });
    h.post('ballistic_over', 0.01);
    await h.at(0.01);
    expect(h.edit).toHaveBeenCalledTimes(1);
    await h.at(0.1);
    expect(h.edit).toHaveBeenCalledTimes(1);
    await h.at(0.2);
    expect(h.edit).toHaveBeenCalledTimes(2);
    expect(h.edits.at(-1).text).toContain('Відбій');
  });

  it('retires the older message of the same attack, with no word on the siren', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.post('ballistic_launch', 1);
    await h.at(1);
    const retired = h.edits.find((e) => e.messageId === h.sent[0].id);
    expect(retired.text).toBe('⚠️ <b>Загроза балістики</b>\n\nПуску не зафіксовано.\nДалі — у новішому повідомленні нижче.');
  });

  it('an expired message is written again from what is true then; a queued lower step is withheld', async () => {
    const h = setup();
    h.world.outcome = () => 'expired';
    h.post('ballistic_threat', 0);
    await h.at(0);
    expect(h.msgs.stepOf('1')).toBeNull();
    h.world.outcome = () => new Promise(() => {});
    await h.at(0.5);
    expect(h.sent).toHaveLength(2);
    const queued = h.sent[1];
    const attackStep = (chatId, attack) => {
      const told = h.msgs.stepOf(chatId);
      return told?.attack === attack ? told.step : null;
    };
    expect(isSuperseded({ chatId: '1', meta: queued.meta }, { attackStep })).toBe(false);
    await h.at(0.6);
    expect(h.sent).toHaveLength(2);
    h.world.threats = [h.missile('a', 'Київ', 1)];
    await h.at(1);
    expect(h.sent).toHaveLength(3);
    expect(isSuperseded({ chatId: '1', meta: queued.meta }, { attackStep })).toBe(true);
    expect(h.sent[2].text).toContain('ціль — Київ');
  });

  it('leaves the old message alone while a newer one waits to be sent', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.outcome = () => new Promise(() => {});
    h.post('ballistic_launch', 1);
    await h.at(1);
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.at(2);
    expect(h.edit).not.toHaveBeenCalled();
  });

  it('restored mid-attack it edits the same message and repeats nothing', async () => {
    const first = setup();
    first.world.threats = [first.missile('a', 'Київ', 0)];
    await first.at(0);
    const state = JSON.parse(JSON.stringify(first.msgs.state()));
    const h = setup({ initialState: state, attackState: JSON.parse(JSON.stringify(first.attack.state())) });
    h.world.threats = [first.missile('a', 'Київ', 1), h.missile('b', 'Київ', 1)];
    await h.at(1);
    expect(h.sent).toHaveLength(0);
    expect(h.edits.at(-1)).toMatchObject({ messageId: first.sent[0].id });
    expect(h.edits.at(-1).text).toContain('2 ракети');
  });

  it.each([
    ['garbage', 'nonsense'],
    ['broken records', { chats: { 1: null, 2: { attack: 5 }, 3: { attack: 'x', told: 'no' } }, retiring: [null, {}], ended: 4 }],
    ['another attack', { chats: { 1: { attack: 'old', told: { step: 3 }, messageId: 5 } } }],
  ])('does not throw on %s', async (_, initialState) => {
    const h = setup({ initialState });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect(h.sounds()).toHaveLength(1);
  });

  it('a deleted message is not edited again; the next step still sends', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.edit.mockRejectedValue({ response: { statusCode: 400, body: { description: 'message to edit not found' } } });
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.at(1);
    h.world.alerts = { oblasts: [], raions: [], cities: [], unknown: true };
    await h.at(2);
    expect(h.edit).toHaveBeenCalledTimes(1);
    h.post('ballistic_launch', 3);
    await h.at(3);
    expect(h.sounds()).toHaveLength(2);
  });

  it('forgets a chat that left, and one that unsubscribed', async () => {
    const h = setup({ chats: { 1: ['київ'], 2: ['київ'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.msgs.forget('1');
    expect(h.msgs.stepOf('1')).toBeNull();
    h.world.chats.delete('1');
    h.world.chats.delete('2');
    await h.at(1);
    expect(h.msgs.stepOf('2')).toBeNull();
    expect(h.edit).not.toHaveBeenCalled();
  });

  it('drops a chat the sender reports gone', async () => {
    const h = setup();
    h.world.outcome = () => 'dropped';
    h.post('ballistic_threat', 0);
    await h.at(0);
    expect(h.msgs.stepOf('1')).toBeNull();
    expect(h.msgs.state().chats).toEqual({});
  });

  it('a migrated group keeps its message', async () => {
    const h = setup({ chats: { '-1': ['київ'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.msgs.move('-1', '-1002');
    h.world.chats = new Map([['-1002', [region('київ')]]]);
    h.world.threats.push(h.missile('b', 'Київ', 1));
    await h.at(1);
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1)).toMatchObject({ chatId: '-1002', messageId: h.sent[0].id });
  });

  it('judges changed regions without a sound for what was already aimed there', async () => {
    const h = setup({ chats: { 1: ['київ'] } });
    h.world.threats = [h.missile('a', 'Київ', 0), h.missile('b', 'Харків', 0)];
    await h.at(0);
    h.world.chats.set('1', [region('київ'), region('харків')]);
    await h.at(1);
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1).text).toContain('Харків: балістика ×1');
    expect(h.edits.at(-1).text).toContain('ціль — Київ, Харків');
  });
});

describe('a threat that reopens an attack ended by silence', () => {
  const NOTHING_NEW = 'Нових повідомлень про загрозу немає. Це не відбій: орієнтуйтесь на офіційну тривогу.';
  const lastLine = (h) => h.edits.at(-1).text.split('\n').at(-1);
  /** A threat that has ended by silence, and a new one twenty minutes later. */
  const reopened = async ({ blind = false } = {}) => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    if (blind) h.world.missing = ['ballistic-missiles'];
    await h.at(61);
    h.world.missing = [];
    h.post('ballistic_threat', 80);
    await h.at(80);
    return h;
  };

  it('brings the message back to the running form without a sound', async () => {
    const h = await reopened();
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1)).toMatchObject({ messageId: h.sent[0].id });
    expect(lastLine(h)).toBe('<i>Оновлено: 03:31</i>');
    const edits = h.edits.length;
    await h.at(81);
    expect(h.edits).toHaveLength(edits);
  });

  it('ends it a second time with the ending that is true then', async () => {
    const h = await reopened({ blind: true });
    await h.at(141);
    expect(lastLine(h)).toBe(NOTHING_NEW);
    expect(h.sent).toHaveLength(1);
  });

  it('writes the ending again even if the running form never got through', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    await h.at(61);
    h.edit.mockImplementation(async () => { throw new Error('Bad Gateway'); });
    h.post('ballistic_threat', 80);
    await h.at(80);
    h.edit.mockImplementation(async (call) => { h.edits.push(call); });
    await h.at(141);
    expect(lastLine(h)).toBe(NOTHING_NEW);
  });

  it('keeps the first ending off a message the next attack takes over from', async () => {
    const h = await reopened();
    // Called off and raised again between two passes.
    h.post('ballistic_over', 81);
    h.post('ballistic_threat', 82);
    await h.at(82);
    const older = h.edits.filter((e) => e.messageId === h.sent[0].id).at(-1).text;
    expect(older).toContain('Далі — у новішому повідомленні нижче.');
    expect(older).not.toContain(NOTHING_NEW);
  });

  it('rings for a launch that follows', async () => {
    const h = await reopened();
    h.post('ballistic_launch', 81);
    await h.at(81);
    expect(h.sounds().map((m) => m.meta.step)).toEqual([1, 2]);
  });
});

describe('a message withheld as stale', () => {
  /** A sender that holds its messages, then judges each as the real one does. */
  const holding = (chats) => {
    const h = setup({ chats });
    const queue = [];
    h.world.outcome = (message) => new Promise((resolve) => queue.push({ message, resolve }));
    const arrived = [];
    const attackStep = (_, attack) => {
      const told = h.msgs.stepOf('1');
      return told?.attack === attack ? told.step : null;
    };
    const release = async () => {
      for (const { message, resolve } of queue.splice(0)) {
        if (isSuperseded({ chatId: message.chatId, meta: message.meta }, { attackStep })) resolve('stale');
        else {
          arrived.push(message);
          h.deliver(message);
          resolve('sent');
        }
        // Each answer is handled before the next message goes.
        await flush();
      }
    };
    /** Checks and lets the queue go, as time passes. */
    const run = async (from, to) => {
      for (let min = from; min < to; min += 0.1) {
        await h.at(min);
        await release();
      }
    };
    return { ...h, arrived, release, run, follows: (...names) => h.world.chats.set('1', names.map(region)) };
  };

  it('a region added while the threat is queued is told of its missile, once', async () => {
    const h = holding({ 1: ['харків'] });
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.threats = [h.missile('a', 'Київ', 0.1)];
    h.follows('харків', 'київ');
    await h.at(0.1);
    // At once: the first may already be on its way, and nothing would take it back.
    expect(h.sent.map((m) => m.meta.step)).toEqual([1, 3]);
    await h.release();
    await h.run(0.2, 2);
    expect(h.arrived.map((m) => [m.silent, m.meta.step])).toEqual([[false, 3]]);
    expect(h.arrived[0].text).toContain('ціль — Київ');
  });

  it('a region added while the launch is queued still gets a sound', async () => {
    const h = holding({ 1: ['харків'] });
    h.post('ballistic_threat', 0);
    await h.run(0, 0.1);
    h.post('ballistic_launch', 0.2);
    await h.at(0.2);
    h.world.threats = [h.missile('a', 'Київ', 0.3)];
    h.follows('харків', 'київ');
    await h.at(0.3);
    await h.release();
    await h.run(0.4, 2);
    expect(h.arrived.map((m) => [m.silent, m.meta.step])).toEqual([[false, 1], [false, 3]]);
  });

  it('does not raise what is confirmed while a message is still queued', async () => {
    const h = holding({ 1: ['харків'] });
    h.post('ballistic_threat', 0);
    await h.run(0, 0.1);
    h.post('ballistic_launch', 0.2);
    await h.at(0.2);
    h.world.threats = [h.missile('a', 'Київ', 0.3)];
    h.follows('харків', 'київ');
    await h.at(0.3);
    expect(h.msgs.state().chats['1'].confirmed.step).toBe(1);
  });

  it('a threat overtaken by the target sends nothing twice', async () => {
    const h = holding({ 1: ['київ'] });
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.threats = [h.missile('a', 'Київ', 0.1)];
    await h.at(0.1);
    await h.release();
    await h.run(0.2, 2);
    expect(h.sent).toHaveLength(2);
    expect(h.arrived.map((m) => m.meta.step)).toEqual([3]);
  });

  it('the latest one withheld is written anew from what is true then', async () => {
    const h = setup();
    h.world.outcome = () => 'stale';
    h.post('ballistic_threat', 0);
    await h.at(0);
    expect(h.msgs.stepOf('1')).toBeNull();
    h.world.outcome = () => 'sent';
    await h.at(0.1);
    expect(h.sounds()).toHaveLength(2);
  });
});

describe('a chat that refuses messages', () => {
  const everyThreeSeconds = async (h, fromSeconds, toSeconds) => {
    for (let s = fromSeconds; s < toSeconds; s += 3) await h.at(s / 60);
  };

  it('is tried again once a minute, and at once for a higher step', async () => {
    const h = setup();
    h.world.outcome = () => 'failed';
    h.post('ballistic_threat', 0);
    await everyThreeSeconds(h, 0, 300);
    expect(h.sent).toHaveLength(5);
    h.post('ballistic_launch', 4.98);
    await h.at(4.98);
    expect(h.sent).toHaveLength(6);
    expect(h.sent[5].meta.step).toBe(2);
    await h.at(5);
    expect(h.sent).toHaveLength(6);
  });

  it('waits as long as retryMs says', async () => {
    const h = setup({ retryMs: 120_000 });
    h.world.outcome = () => 'failed';
    h.post('ballistic_threat', 0);
    await everyThreeSeconds(h, 0, 300);
    expect(h.sent).toHaveLength(3);
  });

  it('is written to at once for a region in another oblast', async () => {
    const h = setup({ chats: { 1: ['київ', 'харків'] } });
    h.world.outcome = () => 'failed';
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats.push(h.missile('b', 'Харків', 0.1));
    await h.at(0.1);
    await h.at(0.2);
    expect(h.sent).toHaveLength(2);
  });

  it('is written to at once for a new wave', async () => {
    const h = setup({ gapMs: 30_000 });
    h.world.outcome = () => 'failed';
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    await h.at(0.3);
    expect(h.sent).toHaveLength(1);
    h.world.threats.push(h.missile('b', 'Київ', 0.7));
    await h.at(0.7);
    expect(h.sent).toHaveLength(2);
  });

  it('is not sent the stand-down every check either', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.outcome = () => 'failed';
    h.post('ballistic_over', 1);
    await everyThreeSeconds(h, 60, 240);
    expect(h.quiet()).toHaveLength(3);
  });
});

describe('a message still queued at a restart', () => {
  const queued = async ({ delivered = false } = {}) => {
    const first = setup();
    if (delivered) {
      first.post('ballistic_threat', 0);
      await first.at(0);
    }
    first.world.outcome = () => new Promise(() => {});
    first.world.threats = [first.missile('a', 'Київ', 0)];
    await first.at(0);
    const h = setup({
      initialState: JSON.parse(JSON.stringify(first.msgs.state())),
      attackState: JSON.parse(JSON.stringify(first.attack.state())),
    });
    h.world.threats = first.world.threats;
    return { first, h, message: first.sent.at(-1) };
  };

  it('is not sent twice when it arrives in time', async () => {
    const { h, message } = await queued();
    await h.at(0.5);
    h.msgs.onSent({ chatId: '1', text: message.text, meta: message.meta }, { message_id: 7 });
    // Delivered: it is edited from here on, not after the wait.
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.at(0.75);
    expect(h.edits.at(-1)).toMatchObject({ messageId: 7 });
    await h.at(2);
    h.world.threats = [...h.world.threats, h.missile('b', 'Київ', 3)];
    await h.at(3);
    expect(h.sent).toHaveLength(0);
    expect(h.edits.at(-1)).toMatchObject({ messageId: 7 });
  });

  it('is written anew from what is true then when it never arrives', async () => {
    const { h } = await queued();
    await h.at(0.5);
    await h.at(1.45);
    expect(h.sent).toHaveLength(0);
    h.world.threats = [...h.world.threats, h.missile('b', 'Київ', 1.5)];
    await h.at(1.6);
    expect(h.sounds()).toHaveLength(1);
    expect(h.sent[0].text).toContain('2 ракети');
  });

  it('leaves the earlier message alone while it waits', async () => {
    const { h } = await queued({ delivered: true });
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.at(1);
    expect(h.edit).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    await h.at(1.6);
    expect(h.sounds()).toHaveLength(1);
    expect(h.sent[0].meta.step).toBe(3);
  });

  it('is not written again once the attack has ended', async () => {
    const { h } = await queued();
    h.post('ballistic_over', 0.5);
    await h.at(0.5);
    await h.at(2);
    expect(h.sent).toHaveLength(0);
  });
});

describe('what an ending and an older message claim', () => {
  const NOTHING_NEW = 'Нових повідомлень про загрозу немає. Це не відбій: орієнтуйтесь на офіційну тривогу.';
  const lastLine = (h) => h.edits.at(-1).text.split('\n').at(-1);

  it.each([[true], [false]])('a bare threat that ends by silence (targets watched: %s)', async (watchTargets) => {
    const h = setup({ watchTargets });
    h.post('ballistic_threat', 0);
    await h.at(0);
    await h.at(61);
    expect(lastLine(h)).toBe(NOTHING_NEW);
  });

  it('a bare threat that ends while the list is missing', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.missing = ['ballistic-missiles'];
    await h.at(61);
    expect(lastLine(h)).toBe('Дані про балістику недоступні. Це не відбій: орієнтуйтесь на офіційну тривогу.');
  });

  it('a count from posts alone says nothing of what is in the data now', async () => {
    const h = setup();
    h.post('ballistic_launch', 0, { count: 2 });
    await h.at(0);
    expect(h.sent[0].text).toContain('2 ракети.');
    expect(h.sent[0].text).not.toContain('зараз у даних');
  });

  it('keeps «зараз у даних 0» once Kontur listed some', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.threats = [];
    await h.at(1);
    expect(h.lastText()).toContain('1 ракета, з них зараз у даних 0.');
  });

  it('an older message keeps the total and nothing about now', async () => {
    const h = setup({ chats: { 1: ['київ', 'харків'] } });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    h.world.missing = ['ballistic-missiles'];
    await h.at(1);
    expect(h.lastText()).toContain('Дані про балістику недоступні.');
    h.world.missing = [];
    await h.at(2);
    h.world.threats.push(h.missile('b', 'Харків', 3));
    await h.at(3);
    const older = () => h.edits.filter((e) => e.text.includes('нижче')).at(-1).text;
    expect(older()).toContain('1 ракета.');
    expect(older()).not.toContain('зараз у даних');

    h.world.missing = ['ballistic-missiles'];
    h.world.chats.set('2', [region('київ')]);
    await h.at(4);
    h.world.threats = [];
    h.post('ballistic_launch', 20, { regions: ['c:київ'] });
    await h.at(20);
    expect(older()).not.toContain('Дані про балістику недоступні.');
  });
});

describe('an ending that cannot be written', () => {
  const refused = () => { throw new Error('ETELEGRAM: 400 Bad Request: not enough rights'); };
  /** A chat whose message stopped taking edits before the attack ended. */
  const stuck = async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.edit.mockImplementation(async () => refused());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tries = () => h.edit.mock.calls.filter(([call]) => call.messageId === h.sent[0].id).length;
    const every = async (from, to) => {
      for (let min = from; min < to; min += 0.1) await h.at(min);
    };
    return { ...h, warn, tries, every };
  };

  it('is given up after five tries, and nothing more is logged', async () => {
    const h = await stuck();
    await h.every(61, 65);
    expect(h.tries()).toBe(5);
    expect(h.warn).toHaveBeenCalledTimes(5);
    // Also when the next attack takes over.
    h.post('ballistic_launch', 100);
    await h.every(100, 102);
    expect(h.tries()).toBe(5);
    expect(h.warn).toHaveBeenCalledTimes(5);
    h.warn.mockRestore();
  });

  it('stays given up over a restart', async () => {
    const first = await stuck();
    await first.every(61, 65);
    const h = setup({
      initialState: JSON.parse(JSON.stringify(first.msgs.state())),
      attackState: JSON.parse(JSON.stringify(first.attack.state())),
    });
    await h.at(66);
    expect(h.edit).not.toHaveBeenCalled();
    first.warn.mockRestore();
  });

  it('does not count against the stand-down that replaces it', async () => {
    const h = await stuck();
    await h.every(61, 63);
    h.post('ballistic_over', 70);
    await h.every(70, 73);
    expect(h.tries()).toBe(10);
    h.warn.mockRestore();
  });
});

describe('a message of the previous attack that arrives late', () => {
  it('is pointed at its successor', async () => {
    const h = setup();
    const held = [];
    h.world.outcome = () => new Promise((resolve) => held.push(resolve));
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.post('ballistic_over', 1);
    await h.at(1);
    h.world.outcome = () => 'sent';
    h.post('ballistic_threat', 2);
    await h.at(2);
    const [first] = h.sent;
    h.deliver(first);
    held[0]('sent');
    await h.at(2.2);
    const edit = h.edits.find((e) => e.messageId === first.id);
    expect(edit.text).toContain('Далі — у новішому повідомленні нижче.');
  });
});

describe('the signature of data from Kontur', () => {
  const SIGNED = '<i>Оновлено: 02:11 · КОНТУР, неофіційні дані</i>';
  const lastLine = (text) => text.split('\n').at(-1);

  it.each([
    ['a target', (h) => { h.world.threats = [h.missile('a', 'Київ', 0)]; }],
    ['a BallisticAlert', (h) => h.post('ballistic_threat', 0, { channel: 'КОНТУР', origin: 'Крим' })],
  ])('stands in the last line with %s', async (_, happen) => {
    const h = setup();
    happen(h);
    await h.at(0);
    expect(lastLine(h.sent[0].text)).toBe(SIGNED);
    // It changes nothing by itself.
    await h.at(0.5);
    expect(h.edits).toEqual([]);
  });

  it('is not put on what the channels alone said', async () => {
    const h = setup();
    h.post('ballistic_launch', 0, { regions: ['c:київ'] });
    await h.at(0);
    expect(lastLine(h.sent[0].text)).toBe('<i>Оновлено: 02:11</i>');
  });

  it('survives a restart', async () => {
    const first = setup();
    first.post('ballistic_threat', 0, { channel: 'КОНТУР', origin: 'Крим' });
    const h = setup({ attackState: JSON.parse(JSON.stringify(first.attack.state())) });
    await h.at(0);
    expect(lastLine(h.sent[0].text)).toBe(SIGNED);
  });
});

describe('our clock ahead of Kontur\'s', () => {
  it('tells of a missile that is fresh by Kontur\'s clock', async () => {
    const h = setup();
    h.world.skewMs = 4 * MIN;
    // The first read after Kontur was missing, where only a fresh report is news.
    h.world.missing = ['ballistic-missiles'];
    await h.at(0);
    h.world.missing = [];
    h.world.threats = [h.missile('a', 'Київ', -4)];
    await h.at(1 / 60);
    expect(h.sounds()).toHaveLength(1);
  });
});

describe('a chat that subscribes in the middle of an attack', () => {
  it('gets its first message with sound when a threat has been heard', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    h.world.threats = [h.missile('a', 'Київ', 0.1)];
    await h.at(0.1);
    h.world.chats.set('2', [region('львів')]);
    await h.at(0.5);
    expect(h.sounds('2')).toHaveLength(1);
    expect(h.quiet('2')).toHaveLength(0);
  });
});

describe('settings and failures', () => {
  it('respects «Балістика» off', async () => {
    const h = setup();
    h.world.settings['1'] = { ballistic: false };
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect(h.sent).toHaveLength(0);
  });

  it('switched off in the middle: no new message, the old one still ends', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.world.settings['1'] = { ballistic: false };
    h.world.threats = [h.missile('a', 'Київ', 1)];
    await h.at(1);
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1).text).toContain('ціль — Київ');
    h.post('ballistic_over', 2);
    await h.at(2);
    expect(h.sent).toHaveLength(1);
    expect(h.edits.at(-1).text).toContain('Відбій');
  });

  it('one chat\'s failure does not stop the others', async () => {
    const h = setup({
      chats: { 1: ['київ'], 2: ['київ'] },
      getSettings: (chatId) => { if (chatId === '1') throw new Error('broken'); return {}; },
    });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect(h.sent.map((m) => m.chatId)).toEqual(['2']);
  });

  it('does not overlap its checks: two at once send one message', async () => {
    const h = setup();
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await Promise.all([h.msgs.check(), h.msgs.check()]);
    expect(h.sent).toHaveLength(1);
  });

  it('an edit that hangs does not hold up the next warning', async () => {
    const h = setup();
    h.post('ballistic_threat', 0);
    await h.at(0);
    h.edit.mockImplementation(() => new Promise(() => {}));
    h.world.alerts.oblasts = [siren('м. київ')];
    await h.begin(1);
    expect(h.edit).toHaveBeenCalledTimes(1);
    h.world.threats = [h.missile('a', 'Київ', 2)];
    await h.begin(2);
    expect(h.sounds()).toHaveLength(2);
  });

  it('leaves targets alone when told not to watch them', async () => {
    const h = setup({ watchTargets: false });
    h.world.threats = [h.missile('a', 'Київ', 0)];
    await h.at(0);
    expect(h.sent).toHaveLength(0);
  });

  it('escapes place names', async () => {
    const h = setup();
    h.world.threats = [{ ...h.missile('a', 'Київ', 0), locality: '<b>' }];
    await h.at(0);
    expect(h.sent[0].text).toContain('&lt;b&gt;: балістика ×1');
  });
});

describe('the texts', () => {
  const statuses = (alerts) => [
    { region: region('київ'), alertActive: alerts, alertScope: alerts ? 'city' : null,
      alertSince: '2026-12-27T00:11:00Z', alertLevel: 'red', alertUnknown: false },
  ];
  const text = (attack, { alert = false, ...rest } = {}) => formatAttack({
    attack, summary: summarize(attack), regions: [region('київ')], statuses: statuses(alert), geo,
    now: T0 + 3 * MIN, ...rest,
  });
  const target = (id, place, extra = {}) => ({
    id, type: 'ballistic', locality: place, ...PLACES[place], updatedAt: new Date(T0).toISOString(), ...extra,
  });

  it('a target of your own', () => {
    const attack = createBallisticAttack();
    attack.targets([], { known: true }, T0 - MIN);
    attack.targets([
      target('a', 'Київ', { count: 4 }), target('b', 'Київ', { count: 2, subtype: 'zircon' }), target('c', 'Харків'),
    ], { known: true }, T0);
    attack.targets([target('a', 'Київ', { count: 4 }), target('b', 'Київ', { count: 2, subtype: 'zircon' })],
      { known: true }, T0 + MIN);
    expect(text(attack.current(), { alert: true })).toBe(
      '💥 <b>Балістика: ціль — Київ</b>\n\n'
      + '  • Київ: балістика ×4, «Циркон» ×2\n'
      + '  • Також: Харків ×1\n\n'
      + 'За даними моніторингу з 02:11: 7 ракет, з них зараз у даних 6.\n'
      + '🔴 Офіційна тривога: Київ, з 02:11\n'
      + '<i>Оновлено: 02:14 · КОНТУР, неофіційні дані</i>'
    );
  });

  it('a threat', () => {
    const attack = createBallisticAttack();
    attack.post({ kind: 'ballistic_threat', origin: 'Брянськ', at: T0 }, T0);
    expect(text(attack.current())).toBe(
      '⚠️ <b>Загроза балістики</b>\n\n'
      + 'Загроза з боку: Брянськ\n'
      + 'Пуску не зафіксовано.\n'
      + 'Офіційна тривога у ваших регіонах не оголошена.\n'
      + '<i>Оновлено: 02:14</i>'
    );
  });

  it('a launch with no place', () => {
    const attack = createBallisticAttack();
    attack.post({ kind: 'ballistic_launch', at: T0 }, T0);
    expect(text(attack.current())).toBe(
      '💥 <b>Пуск балістики</b>\n\n'
      + 'Куди — ще невідомо.\n'
      + 'Офіційна тривога у ваших регіонах не оголошена.\n'
      + '<i>Оновлено: 02:14</i>'
    );
  });

  it('named by a post only, and one named weapon only', () => {
    const post = createBallisticAttack();
    post.post({ kind: 'ballistic_launch', regions: ['o:київська'], count: 2, at: T0 }, T0);
    expect(text(post.current())).toBe(
      '💥 <b>Балістика: напрямок — Київська область</b>\n\n'
      + 'За даними моніторингу з 02:11: 2 ракети.\n'
      + 'Офіційна тривога у ваших регіонах не оголошена.\n'
      + '<i>Оновлено: 02:14</i>'
    );
    const kinzhal = createBallisticAttack();
    kinzhal.targets([], { known: true }, T0 - MIN);
    kinzhal.targets([target('a', 'Київ', { subtype: 'kinzhal' })], { known: true }, T0);
    expect(text(kinzhal.current()).split('\n')[0]).toBe('💥 <b>«Кинджал»: ціль — Київ</b>');
  });

  it('the stand-down in place of the time', () => {
    const attack = createBallisticAttack();
    attack.post({ kind: 'ballistic_launch', at: T0 }, T0);
    attack.post({ kind: 'ballistic_over', channel: '@kpszsu', at: T0 + 39 * MIN }, T0 + 39 * MIN);
    expect(text(attack.current(), { final: true }).split('\n').at(-1))
      .toBe('⚪️ Відбій загрози балістики — @kpszsu, 02:50.');
  });
});

describe('the saved state', () => {
  it('survives a restart through its file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attack-'));
    process.env.ATTACK_STATE_FILE = path.join(dir, 'attackState.json');
    try {
      __resetAttackState();
      expect(await loadAttackState()).toBeNull();
      await recordAttackState({ chats: { 1: { attack: 'a' } } });
      await flushAttackState();
      __resetAttackState();
      await loadAttackState();
      expect(getAttackState()).toEqual({ chats: { 1: { attack: 'a' } } });
    } finally {
      delete process.env.ATTACK_STATE_FILE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
