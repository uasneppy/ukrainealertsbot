/**
 * One record of the attack going on. What it gets wrong is told to people as
 * missiles, or leaves them without a warning for the next ones.
 */
import { describe, it, expect } from 'vitest';

import { announcedCount, createBallisticAttack, summarize } from '../neptun/ballisticAttack.js';

const T0 = Date.parse('2026-12-27T00:00:00Z');
const MIN = 60_000;
const at = (min) => T0 + min * MIN;
const iso = (min) => new Date(at(min)).toISOString();

const PLACES = {
  'Київ': { lat: 50.45, lon: 30.52, region: 'м. Київ' },
  'Харків': { lat: 49.99, lon: 36.23, region: 'Харківська область' },
};

function missile(id, min, { place = 'Київ', count, ...rest } = {}) {
  return {
    id, type: 'ballistic', locality: place, ...PLACES[place], updatedAt: iso(min),
    ...(count > 1 ? { count } : {}), ...rest,
  };
}

const post = (kind, min, fields = {}) => ({
  kind, count: null, regions: [], origin: null, channel: 'kpszsu', at: at(min), ...fields,
});

/** A module that has had its first, empty read: what appears next is new. */
function started(options) {
  const attack = createBallisticAttack(options);
  attack.targets([], { known: true }, at(-1));
  return attack;
}
const read = (attack, min, threats, known = true) => attack.targets(threats, { known }, at(min));
const send = (attack, kind, min, fields) => attack.post(post(kind, min, fields), at(min));
const total = (attack) => summarize(attack.current()).total;

describe('announcedCount', () => {
  it.each([
    ['‼️ Київ — спуск балістики! Восьма', 8],
    ['‼️ Київ — спуск балістики! П\'ята', 5],
    ['‼️ Київ — спуск балістики! П’ята', 5],
    ['‼️ Київ — спуск балістики! Пʼята', 5],
    ['❗ 6х балістичних ракет на Київ.', 6],
    ['❗ 4х балістичні ракети на Київ.', 4],
    ['2 балістики на Харків', 2],
    ['13та', 13],
    ['‼️ Київ — спуск балістики! 14-та!', 14],
    ['Двадцять перша!', 21],
  ])('%s → %i', (text, n) => {
    expect(announcedCount(text)).toBe(n);
  });

  it.each([
    'Балістика на Київ!',
    'Загроза балістики до 02:30',
    'Іскандер-М, С-400, пуск балістики',
    'Балістика на Київ, підліт 3 хв',
    'О 2 ночі балістика на Київ',
    'Друга хвиля балістики',
    'Циркон на Київ, 120 км',
    'Може бути до 6 балістичних ракет',
    'Очікуємо 5-6 балістичних ракет',
    '45 балістичних ракет',
    '2 балістики на Харків і 3 балістики на Київ',
    '',
  ])('%s → no number', (text) => {
    expect(announcedCount(text)).toBeNull();
  });
});

describe('createBallisticAttack — what is counted', () => {
  it('counts each id once, at its highest', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0, { count: 2 })]);
    read(attack, 1, [missile('a', 1, { count: 3 }), missile('b', 1)]);
    read(attack, 2, [missile('a', 2), missile('b', 2)]);
    expect(total(attack)).toBe(4);
    expect(summarize(attack.current()).listed).toBe(4);
    read(attack, 3, []);
    expect(total(attack)).toBe(4);
    expect(summarize(attack.current()).listed).toBe(0);
    read(attack, 4, [missile('a', 4, { count: 3 })]);
    expect(total(attack)).toBe(4);
  });

  it('takes the larger of Kontur and the channels, never the sum', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0, { count: 3 })]);
    send(attack, 'ballistic_launch', 1, { count: 8 });
    expect(total(attack)).toBe(8);
    send(attack, 'ballistic_launch', 2, { count: 2 });
    expect(total(attack)).toBe(8);
  });

  it('gives no total when nobody gave a number', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    expect(total(attack)).toBeNull();
  });

  it('groups by place, most first', () => {
    const attack = started();
    read(attack, 0, [
      missile('a', 0, { place: 'Харків' }),
      missile('b', 0, { count: 2 }),
      missile('c', 0, { subtype: 'zircon' }),
    ]);
    const { places } = summarize(attack.current());
    expect(places).toEqual([
      {
        place: 'Київ', ...PLACES['Київ'], area: false, total: 3, listed: 3, lastNewAt: at(0),
        weapons: [{ name: 'балістика', count: 2 }, { name: '«Циркон»', count: 1 }],
      },
      {
        place: 'Харків', ...PLACES['Харків'], area: false, total: 1, listed: 1, lastNewAt: at(0),
        weapons: [{ name: 'балістика', count: 1 }],
      },
    ]);
  });

  it('takes ballistic targets only, and no advisory', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0, { advisory: true }), missile('b', 0, { type: 'missile' })]);
    expect(attack.current()).toBeNull();
  });

  it('a post naming a region only as the origin does not name it as a target; a threat names none', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0, { regions: ['c:київ'], origin: 'Брянськ' });
    expect(summarize(attack.current()).named).toEqual([]);
    send(attack, 'ballistic_launch', 1, { origin: 'Крим' });
    send(attack, 'ballistic_launch', 2, { regions: ['c:київ'] });
    send(attack, 'ballistic_launch', 3, { regions: ['c:київ'] });
    expect(summarize(attack.current()).named).toEqual([{ key: 'c:київ', lastAt: at(3) }]);
    expect(attack.current().origins).toEqual(['Брянськ', 'Крим']);
  });

  it('summarize since a later moment leaves out what came before it', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0, { place: 'Харків', count: 5 })]);
    send(attack, 'ballistic_launch', 0, { count: 9, regions: ['c:харків'] });
    read(attack, 5, [missile('b', 5)]);
    const wave = summarize(attack.current(), { since: at(5) });
    expect(wave.total).toBe(1);
    expect(wave.listed).toBe(1);
    expect(wave.places.map((p) => p.place)).toEqual(['Київ']);
    expect(wave.named).toEqual([]);
  });

  it('a target that changes place is new for that city and still one target', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    read(attack, 3, [missile('a', 3, { place: 'Харків' })]);
    expect(attack.current().targets).toEqual([expect.objectContaining({ place: 'Харків', firstAt: at(3) })]);
    expect(total(attack)).toBe(1);
  });

  it('a post written before it was read still counts in the attack it started', () => {
    const attack = started();
    attack.post(post('ballistic_launch', -1, { count: 2 }), at(0));
    expect(total(attack)).toBe(2);
  });

  it('an older post from a slower channel counts too', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    attack.post(post('ballistic_launch', -1, { count: 4 }), at(1));
    expect(total(attack)).toBe(4);
  });

  it('other kinds do nothing', () => {
    const attack = started();
    send(attack, 'cruise_launch', 0);
    send(attack, 'mig31k_over', 0);
    expect(attack.current()).toBeNull();
    expect(attack.running()).toBe(false);
  });
});

describe('createBallisticAttack — when it ends', () => {
  it('a threat turns into a launch in the same attack', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    const { id, step } = attack.current();
    expect(step).toBe('threat');
    send(attack, 'kinzhal_launch', 5);
    expect(attack.current()).toMatchObject({ id, step: 'launch', startedAt: at(0) });
  });

  it('a threat alone ends after 60 min, a launch after 10 quiet minutes', () => {
    const threat = started();
    send(threat, 'zircon_threat', 0);
    threat.tick(at(59));
    expect(threat.running()).toBe(true);
    threat.tick(at(60));
    expect(threat.current().ended).toEqual({ at: at(60), reason: 'quiet', channel: null });

    const launch = started();
    send(launch, 'zircon_launch', 0);
    launch.tick(at(9));
    expect(launch.running()).toBe(true);
    launch.tick(at(10));
    expect(launch.running()).toBe(false);
    expect(launch.current().ended.reason).toBe('quiet');
  });

  it('it does not end while a target is listed, and the quiet starts when it is gone', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    read(attack, 30, [missile('a', 0)]);
    attack.tick(at(30));
    expect(attack.running()).toBe(true);
    read(attack, 31, []);
    attack.tick(at(39));
    expect(attack.running()).toBe(true);
    attack.tick(at(40));
    expect(attack.running()).toBe(false);
  });

  it('a higher count starts the quiet again, a lower one does not', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    read(attack, 0, [missile('a', 0, { count: 2 })]);
    read(attack, 1, []);
    read(attack, 8, [missile('a', 8, { count: 3 })]);
    read(attack, 9, []);
    attack.tick(at(17));
    expect(attack.running()).toBe(true);
    expect(summarize(attack.current()).places[0].lastNewAt).toBe(at(8));
  });

  it('the next launch after that is a new attack', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    const { id } = attack.current();
    send(attack, 'ballistic_launch', 15);
    expect(attack.current().id).not.toBe(id);
    expect(attack.current().startedAt).toBe(at(15));
  });

  it('a stand-down ends it at once, with the channel', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    send(attack, 'ballistic_over', 2, { channel: 'war_monitor' });
    expect(attack.running()).toBe(false);
    expect(attack.current().ended).toEqual({ at: at(2), reason: 'over', channel: 'war_monitor', saidAt: at(2) });
  });

  it('a stand-down written before the attack began is not about it', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 5);
    attack.post(post('ballistic_over', 4), at(6));
    expect(attack.running()).toBe(true);
  });

  it('one within 60 min of a quiet end replaces the reason', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    attack.tick(at(10));
    send(attack, 'ballistic_over', 69);
    expect(attack.current().ended).toEqual({ at: at(69), reason: 'over', channel: 'kpszsu', saidAt: at(69) });

    const late = started();
    send(late, 'ballistic_launch', 0);
    late.tick(at(10));
    send(late, 'ballistic_over', 71);
    expect(late.current().ended.reason).toBe('quiet');
  });

  it('a stand-down with no attack does nothing', () => {
    const attack = started();
    send(attack, 'ballistic_over', 0);
    expect(attack.current()).toBeNull();
  });

  it('«загроза триває» after a quiet end is not a new attack for 30 min', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    attack.tick(at(10));
    const { id } = attack.current();
    send(attack, 'ballistic_threat', 39);
    expect(attack.current().id).toBe(id);
    expect(attack.running()).toBe(false);
    send(attack, 'ballistic_threat', 40);
    expect(attack.current().id).not.toBe(id);
    expect(attack.running()).toBe(true);
  });

  it('after a stand-down a threat is a new attack at once', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    send(attack, 'ballistic_over', 1);
    send(attack, 'ballistic_threat', 2);
    expect(attack.running()).toBe(true);
    expect(attack.current()).toMatchObject({ step: 'threat', startedAt: at(2) });
  });

  it.each([['a launch'], ['a target']])('%s is a new attack at once after a quiet end', (what) => {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    attack.tick(at(10));
    const { id } = attack.current();
    if (what === 'a launch') send(attack, 'ballistic_launch', 11);
    else read(attack, 11, [missile('a', 11)]);
    expect(attack.running()).toBe(true);
    expect(attack.current().id).not.toBe(id);
  });

  it('an id of an earlier attack does not start another', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    send(attack, 'ballistic_over', 1);
    read(attack, 2, [missile('a', 2)]);
    read(attack, 3, []);
    read(attack, 40, [missile('a', 40)]);
    expect(attack.running()).toBe(false);
  });

  it('an id that comes back after an hour away is still the same target', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0), missile('b', 0)]);
    read(attack, 30, [missile('b', 30)]);
    read(attack, 65, [missile('b', 65)]);
    read(attack, 66, [missile('a', 66), missile('b', 66)]);
    expect(attack.current().targets.map((t) => t.firstAt)).toEqual([at(0), at(0)]);
  });

  it('lets an id go once it has not been listed for long', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    read(attack, 1, []);
    read(attack, 30, []);
    expect(Object.keys(attack.state().seen)).toEqual(['a']);
    read(attack, 62, []);
    expect(attack.state().seen).toEqual({});
  });

  it('does not end by silence while Kontur is missing, at most until threatMaxMs', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    read(attack, 1, [], false);
    attack.tick(at(59));
    expect(attack.running()).toBe(true);
    expect(summarize(attack.current()).listed).toBe(1);
    attack.tick(at(60));
    expect(attack.running()).toBe(false);
  });
});

describe('createBallisticAttack — first read and restart', () => {
  it('on the first read only a report under 3 min old starts an attack', () => {
    const old = createBallisticAttack();
    read(old, 0, [missile('a', -4)]);
    read(old, 1, [missile('a', -4)]);
    expect(old.current()).toBeNull();

    const fresh = createBallisticAttack();
    read(fresh, 0, [missile('a', -3)]);
    expect(fresh.current()).toMatchObject({ startedAt: at(0), step: 'launch' });
  });

  it('the same on the first read after Kontur was missing', () => {
    const attack = started();
    read(attack, 0, [], false);
    read(attack, 10, [missile('a', 5)]);
    expect(attack.current()).toBeNull();
    read(attack, 11, [missile('b', 5)]);
    expect(attack.running()).toBe(true);
  });

  it('an old report is counted in a running attack, at its own time', () => {
    const attack = createBallisticAttack();
    attack.post(post('ballistic_launch', -8), at(-8));
    read(attack, 0, [missile('a', -5)]);
    expect(attack.current().targets).toEqual([expect.objectContaining({ id: 'a', firstAt: at(-5) })]);
  });

  it('an old target that turns to another city is heard', () => {
    const attack = createBallisticAttack();
    read(attack, 0, [missile('a', -10)]);
    read(attack, 1, [missile('a', 1, { place: 'Харків' })]);
    expect(attack.running()).toBe(true);
  });

  it('restored from state(), known ids are not new', () => {
    const before = started();
    read(before, 0, [missile('a', 0)]);
    const saved = JSON.parse(JSON.stringify(before.state()));
    const after = createBallisticAttack({ initialState: saved });
    expect(after.current()).toEqual(before.current());
    read(after, 1, [missile('a', 1)]);
    expect(after.current()).toMatchObject({ id: before.current().id, startedAt: at(0) });
    expect(after.current().targets).toEqual([expect.objectContaining({ firstAt: at(0) })]);

    send(after, 'ballistic_over', 2);
    const later = createBallisticAttack({ initialState: JSON.parse(JSON.stringify(after.state())) });
    read(later, 3, [missile('a', 3)]);
    expect(later.running()).toBe(false);
  });

  it('a restored attack is not ended before the first read says what is listed', () => {
    const before = started();
    read(before, 0, [missile('a', 0)]);
    const after = createBallisticAttack({ initialState: before.state() });
    after.tick(at(20));
    expect(after.running()).toBe(true);
  });

  it.each([
    ['text', 'broken'],
    ['an old shape', { attack: { startedAt: 'yesterday' }, seen: ['a'] }],
    ['damaged lists', { attack: { id: 'x', startedAt: T0, step: 'launch', targets: [null, 3], posts: {}, origins: 5 }, seen: { a: null } }],
  ])('does not throw on %s', (_, initialState) => {
    const attack = createBallisticAttack({ initialState });
    read(attack, 0, [missile('a', 0)]);
    attack.tick(at(1));
    expect(summarize(attack.current()).total).toBe(1);
  });
});

describe('createBallisticAttack — a known missile that is news again', () => {
  it('one passed over as old is heard once it is reported afresh, where it was', () => {
    const attack = createBallisticAttack();
    read(attack, 0, [missile('a', -10)]);
    read(attack, 1, [missile('a', 1)]);
    expect(attack.current()).toMatchObject({ startedAt: at(1), step: 'launch' });
    expect(attack.current().targets).toEqual([expect.objectContaining({ id: 'a', firstAt: at(1) })]);
  });

  /** `a` ×2 was in an attack that has been called off. */
  function calledOff() {
    const attack = started();
    read(attack, 0, [missile('a', 0, { count: 2 })]);
    send(attack, 'ballistic_over', 1);
    return attack;
  }
  const throughState = (attack) => createBallisticAttack({ initialState: JSON.parse(JSON.stringify(attack.state())) });

  describe.each([['as it is', (attack) => attack], ['through state()', throughState]])('%s', (_, carry) => {
    it('another city starts a new attack with its whole count', () => {
      const attack = carry(calledOff());
      read(attack, 2, [missile('a', 2, { place: 'Харків', count: 2 })]);
      expect(attack.running()).toBe(true);
      expect(total(attack)).toBe(2);
    });

    it('a higher count starts one with the rise only, counted from the same base', () => {
      const attack = carry(calledOff());
      read(attack, 2, [missile('a', 2, { count: 5 })]);
      expect(attack.running()).toBe(true);
      expect(total(attack)).toBe(3);
      const later = carry(attack);
      read(later, 3, [missile('a', 3, { count: 6 })]);
      expect(total(later)).toBe(4);
      expect(later.current().targets).toHaveLength(1);
    });

    it('the same or a lower count starts nothing, and lowers no base', () => {
      const attack = carry(calledOff());
      read(attack, 2, [missile('a', 2, { count: 2 })]);
      read(attack, 3, [missile('a', 3)]);
      read(attack, 4, [missile('a', 4, { count: 2 })]);
      expect(attack.running()).toBe(false);
    });

    it('an old report starts nothing and is still news when it is reported afresh', () => {
      const attack = carry(calledOff());
      read(attack, 10, [missile('a', 2, { place: 'Харків', count: 5 })]);
      expect(attack.running()).toBe(false);
      read(attack, 11, [missile('a', 11, { place: 'Харків', count: 5 })]);
      expect(total(attack)).toBe(5);
    });
  });

  it('the base follows what the last attack told', () => {
    const attack = calledOff();
    read(attack, 2, [missile('a', 2, { count: 5 })]);
    send(attack, 'ballistic_over', 3);
    read(attack, 4, [missile('a', 4, { count: 5 })]);
    expect(attack.running()).toBe(false);
    read(attack, 5, [missile('a', 5, { count: 6 })]);
    expect(total(attack)).toBe(1);
  });
});

describe('createBallisticAttack — posts read after the stand-down', () => {
  function calledOff() {
    const attack = started();
    send(attack, 'ballistic_launch', 0);
    attack.post(post('ballistic_over', 2), at(3));
    return attack;
  }

  it.each([
    ['ballistic_launch', 1],
    ['ballistic_threat', 2],
  ])('a %s written by then changes nothing', (kind, written) => {
    const attack = calledOff();
    const before = attack.current();
    attack.post(post(kind, written, { count: 4, origin: 'Крим' }), at(4));
    expect(attack.current()).toEqual(before);
  });

  it('one written after it starts a new attack, however soon it is read', () => {
    const attack = calledOff();
    attack.post(post('ballistic_launch', 2.5), at(4));
    expect(attack.running()).toBe(true);
  });

  it('stays out of the attack that started since, after a restart too', () => {
    const before = calledOff();
    send(before, 'ballistic_launch', 4);
    const attack = createBallisticAttack({ initialState: JSON.parse(JSON.stringify(before.state())) });
    attack.post(post('ballistic_launch', 1, { count: 9 }), at(5));
    expect(total(attack)).toBeNull();
  });

  it('a Kontur target is not a post', () => {
    const attack = calledOff();
    read(attack, 4, [missile('b', 1)]);
    expect(attack.running()).toBe(true);
  });
});

describe('createBallisticAttack — whether a threat was heard', () => {
  const heard = (attack) => attack.current().threatHeard;

  it.each([
    ['ballistic_threat'], ['zircon_threat'],
  ])('keeps %s that comes after the launch, which stays a launch', (kind) => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    expect(heard(attack)).toBe(false);
    send(attack, kind, 0.2);
    expect(attack.current()).toMatchObject({ step: 'launch', threatHeard: true });
  });

  it('keeps the one that started the attack, through the launch', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    read(attack, 1, [missile('a', 1)]);
    expect(attack.current()).toMatchObject({ step: 'launch', threatHeard: true });
  });

  it('counts no launch as a threat, from Kontur or from a post', () => {
    const attack = started();
    read(attack, 0, [missile('a', 0)]);
    send(attack, 'ballistic_launch', 0.2, { regions: ['c:київ'] });
    expect(heard(attack)).toBe(false);
  });

  it('starts the next attack without the last one\'s threat', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    send(attack, 'ballistic_over', 1);
    send(attack, 'ballistic_launch', 2);
    expect(heard(attack)).toBe(false);
  });

  it('survives a restart, and a state without the field loads', () => {
    const before = started();
    read(before, 0, [missile('a', 0)]);
    send(before, 'ballistic_threat', 0.2);
    const saved = JSON.parse(JSON.stringify(before.state()));
    expect(heard(createBallisticAttack({ initialState: saved }))).toBe(true);

    delete saved.attack.threatHeard;
    expect(createBallisticAttack({ initialState: saved }).current()).toMatchObject({ step: 'launch', threatHeard: false });
    saved.attack.step = 'threat';
    expect(heard(createBallisticAttack({ initialState: saved }))).toBe(true);
  });
});

describe('createBallisticAttack — a stand-down read late', () => {
  const restored = (attack) => createBallisticAttack({ initialState: JSON.parse(JSON.stringify(attack.state())) });
  /** Written at minute 10, read at minute 14. */
  const standDown = (attack, written = 10, read = 14) => attack.post(post('ballistic_over', written), at(read));
  /** What came at minute 13, after the stand-down was written. */
  const NEWER = {
    'a new target': (attack) => read(attack, 13, [missile('b', 13)]),
    'a launch post': (attack) => send(attack, 'ballistic_launch', 13),
    'a channel\'s threat post': (attack) => send(attack, 'ballistic_threat', 13),
  };

  it.each(Object.keys(NEWER))('leaves the attack running over %s written after it, in both reading orders', (what) => {
    const newerFirst = started();
    send(newerFirst, 'ballistic_threat', 1);
    NEWER[what](newerFirst);
    standDown(newerFirst);
    expect(newerFirst.running()).toBe(true);

    const standDownFirst = started();
    send(standDownFirst, 'ballistic_threat', 1);
    standDown(standDownFirst, 10, 12);
    NEWER[what](standDownFirst);
    expect(standDownFirst.running()).toBe(true);
  });

  it('a count that grew since is newer too', () => {
    const attack = started();
    read(attack, 1, [missile('a', 1)]);
    read(attack, 13, [missile('a', 13, { count: 2 })]);
    standDown(attack);
    expect(attack.running()).toBe(true);
  });

  it('a target listed again and again holds nothing back', () => {
    const attack = started();
    read(attack, 1, [missile('a', 1)]);
    read(attack, 12, [missile('a', 12)]);
    read(attack, 13, [missile('a', 13)]);
    standDown(attack);
    expect(attack.current().ended).toEqual({ at: at(14), reason: 'over', channel: 'kpszsu', saidAt: at(10) });
  });

  it('Kontur\'s own alert holds nothing back', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 1);
    send(attack, 'ballistic_threat', 13, { channel: 'КОНТУР', origin: 'Крим' });
    standDown(attack);
    expect(attack.running()).toBe(false);
  });

  it('one written at the very time of the news ends it', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 10);
    standDown(attack);
    expect(attack.running()).toBe(false);
  });

  it('still calls off the posts older than it', () => {
    const attack = started();
    read(attack, 13, [missile('b', 13)]);
    standDown(attack);
    attack.post(post('ballistic_launch', 9, { count: 7 }), at(15));
    expect(total(attack)).toBe(1);
    // Also when an older stand-down turns up after it.
    standDown(attack, 8, 16);
    attack.post(post('ballistic_launch', 9, { count: 7 }), at(17));
    expect(total(attack)).toBe(1);
  });

  it('one written before the attack began calls off the posts before it too', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 13);
    standDown(attack);
    attack.post(post('ballistic_launch', 9, { count: 7 }), at(15));
    expect(total(attack)).toBeNull();
  });

  it('a late one after a quiet end does not replace the reason over newer news', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 1);
    read(attack, 13, [missile('a', 13)]);
    read(attack, 14, []);
    attack.tick(at(30));
    standDown(attack, 10, 31);
    expect(attack.current().ended.reason).toBe('quiet');
    standDown(attack, 20, 32);
    expect(attack.current().ended).toMatchObject({ reason: 'over', saidAt: at(20) });
  });

  it('a threat that says nothing new after a quiet end still holds it back', () => {
    const attack = started();
    send(attack, 'ballistic_launch', 1);
    attack.tick(at(11));
    send(attack, 'ballistic_threat', 13);
    standDown(attack);
    expect(attack.current().ended.reason).toBe('quiet');
  });

  it('keeps the time of the news through a restart', () => {
    const before = started();
    send(before, 'ballistic_threat', 1);
    send(before, 'ballistic_launch', 13);
    const attack = restored(before);
    standDown(attack);
    expect(attack.running()).toBe(true);
    standDown(attack, 13, 15);
    expect(attack.current().ended.saidAt).toBe(at(13));
    expect(restored(attack).current().ended.saidAt).toBe(at(13));
  });

  it('a state written without it loads, and errs towards going on', () => {
    const before = started();
    read(before, 1, [missile('a', 1)]);
    read(before, 13, [missile('a', 13)]);
    const saved = JSON.parse(JSON.stringify(before.state()));
    delete saved.attack.newsAt;
    const attack = createBallisticAttack({ initialState: saved });
    standDown(attack);
    expect(attack.running()).toBe(true);
    standDown(attack, 13, 15);
    expect(attack.running()).toBe(false);
  });
});

describe('createBallisticAttack — a threat after a quiet end', () => {
  it.each([
    ['ballistic_launch', 10],
    ['ballistic_threat', 60],
    ['zircon_threat', 60],
  ])('a %s read %i minutes after it was written starts nothing', (kind, age) => {
    const late = started();
    late.post(post(kind, 0), at(age));
    expect(late.current()).toBeNull();

    const inTime = started();
    inTime.post(post(kind, 0), at(age - 1));
    expect(inTime.running()).toBe(true);
  });

  it('opens the attack that never got past a threat again, the quiet counted from the post', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    attack.tick(at(60));
    const { id } = attack.current();

    attack.post(post('ballistic_threat', 79, { origin: 'Крим' }), at(80));

    expect(attack.current()).toMatchObject({ id, step: 'threat', ended: null, origins: ['Крим'], startedAt: at(0) });
    attack.tick(at(138));
    expect(attack.running()).toBe(true);
    attack.tick(at(139));
    expect(attack.current().ended.reason).toBe('quiet');
  });

  it('leaves one that had a launch ended', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    send(attack, 'ballistic_launch', 1);
    attack.tick(at(11));
    const before = attack.current();
    send(attack, 'ballistic_threat', 20);
    expect(attack.current().ended).toEqual(before.ended);
    expect(attack.current().id).toBe(before.id);
  });

  it('a threat half an hour after the end is a new attack', () => {
    const attack = started();
    send(attack, 'ballistic_threat', 0);
    attack.tick(at(60));
    const { id } = attack.current();
    send(attack, 'ballistic_threat', 90);
    expect(attack.running()).toBe(true);
    expect(attack.current().id).not.toBe(id);
  });
});

// `updatedAt` is Kontur's clock; `skewMs` is our clock minus Kontur's.
describe('the age of a report when our clock is off', () => {
  /** A first read, with `skewMs` as the snapshot gives it. */
  const first = (attack, min, threats, skewMs) => attack.targets(threats, { known: true, skewMs }, at(min));

  it('hears a fresh report once the skew is known, though the first read did not know it', () => {
    const attack = createBallisticAttack();
    // Our clock is 4 min ahead: Kontur wrote this a few seconds ago.
    const threats = [missile('a', -4)];
    first(attack, 0, threats, 0);
    attack.targets(threats, { known: true, skewMs: 4 * MIN }, at(0.05));
    expect(attack.current()).toMatchObject({ step: 'launch', targets: [{ id: 'a', count: 1, newAt: at(0.05) }] });
  });

  it('does not take a report 5 min old for a fresh one with our clock ahead', () => {
    const attack = createBallisticAttack();
    const threats = [missile('a', -9)];
    first(attack, 0, threats, 0);
    attack.targets(threats, { known: true, skewMs: 4 * MIN }, at(0.05));
    expect(attack.current()).toBeNull();
  });

  it('nor with our clock behind', () => {
    const attack = createBallisticAttack();
    first(attack, 0, [missile('a', -1)], -4 * MIN);
    expect(attack.current()).toBeNull();
  });

  it('keeps the report\'s time on our clock', () => {
    const attack = createBallisticAttack();
    attack.post(post('ballistic_launch', -8), at(-8));
    first(attack, 0, [missile('a', -9)], 4 * MIN);
    expect(attack.current().targets).toEqual([expect.objectContaining({ id: 'a', firstAt: at(-5) })]);
  });

  it.each([undefined, null, Number.NaN])('takes a skew of %s as none', (skewMs) => {
    const attack = createBallisticAttack();
    first(attack, 0, [missile('a', -1)], skewMs);
    expect(attack.current()).not.toBeNull();
  });
});
