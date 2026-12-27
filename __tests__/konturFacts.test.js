/**
 * What reaches the watcher from outside the channel posts (Kontur's launches,
 * ballistic alerts and MiG-31K), and where the ballistic kinds go instead of
 * being announced: to the one attack going on.
 */
import { describe, it, expect, vi } from 'vitest';

import { createEventWatcher } from '../neptun/eventWatcher.js';
import { createKonturMapper } from '../sources/konturThreats.js';
import { formatEventNotification } from '../neptun/eventDetector.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const T0 = Date.parse('2026-12-26T20:00:00Z');
const MIN = 60_000;
const iso = (min) => new Date(T0 + min * MIN).toISOString();

const launch = (id, place, count, min = 0) => ({ id, kind: 'uav_launch', at: iso(min), place, count });
const alert = (id, place, min = 0) => ({ id, kind: 'ballistic_threat', at: iso(min), place, count: null });
const mig = (id) => ({ id, type: 'mig31k', advisory: true, lat: null, lon: null, updatedAt: iso(0) });
const snap = (facts = [], extra = {}) => ({ facts, threats: [], missing: [], ...extra });

function run({ attack = false, running = () => false, ...options } = {}) {
  const notify = vi.fn();
  const heard = vi.fn();
  const box = { snapshot: snap(), posts: [] };
  let clock = T0;
  const states = [];
  const watcher = createEventWatcher({
    fetchMessages: async () => box.posts.filter((p) => clock - Date.parse(p.date) < 10 * MIN),
    getSnapshot: async () => box.snapshot,
    notify,
    ...(attack ? { onBallistic: heard, ballisticRunning: running } : {}),
    onState: (state) => states.push(JSON.parse(JSON.stringify(state))),
    now: () => clock,
    log: { warn() {}, error() {}, info() {} },
    ...options,
  });
  const h = {
    watcher,
    notify,
    heard,
    box,
    states,
    sent: () => notify.mock.calls.map(([e]) => e),
    kinds: () => notify.mock.calls.map(([e]) => e.kind),
    posts: () => heard.mock.calls.map(([p]) => p),
    setClock(min) { clock = T0 + min * MIN; },
    /** Facts and MiG as the snapshot lists them at minute `min`. */
    async facts(min, facts, extra) {
      h.setClock(min);
      box.snapshot = snap(facts, extra);
      await watcher.tickFacts();
    },
    async post(min, text, channel = '@war_monitor', date = iso(min)) {
      h.setClock(min);
      box.posts.push({ channel, text, date });
      await watcher.tick();
    },
  };
  return h;
}
/** Both sources have answered once. */
async function running(options) {
  const h = run(options);
  await h.watcher.tick();
  return h;
}

describe('launches from Kontur', () => {
  it('launches of one poll are one event', async () => {
    const h = await running();
    await h.facts(1, [launch('a', 'Курськ', 8, 1), launch('b', 'Приморсько-Ахтарськ', 5, 1)]);

    expect(h.sent()).toEqual([expect.objectContaining({
      kind: 'uav_launch', category: 'uav', count: 13, channel: 'КОНТУР', scope: 'all', regions: [], date: iso(1),
    })]);
    expect(h.sent()[0].quote).toBe('Курськ ×8, Приморсько-Ахтарськ ×5');
  });

  it('ids listed on the first read are not news', async () => {
    const h = run();
    await h.facts(0, [launch('a', 'Курськ', 8)]);
    await h.facts(1, [launch('a', 'Курськ', 8)]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['a launch', launch('new', 'Курськ', 8, 3)],
    ['a ballistic alert', alert('new', 'Крим', 3)],
  ])('%s a minute old by Kontur\'s clock is news with ours 16 min ahead', async (_, fact) => {
    const h = await running();
    await h.facts(20, [fact], { skewMs: 16 * MIN });
    expect(h.sent()).toHaveLength(1);
  });

  it('a launch old by Kontur\'s clock is not news with ours behind', async () => {
    const h = await running();
    await h.facts(20, [launch('old', 'Курськ', 8, 16)], { skewMs: -12 * MIN });
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('a launch older than a quarter of an hour is not news', async () => {
    const h = await running();
    await h.facts(20, [launch('old', 'Курськ', 8, 4)]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('known ids survive a restart, and are forgotten an hour after they were last listed', async () => {
    const h = await running();
    await h.facts(1, [launch('a', 'Курськ', 8, 1)]);
    expect(h.notify).toHaveBeenCalledTimes(1);

    const next = run({ initialState: h.states.at(-1) });
    await next.facts(30, [launch('a', 'Курськ', 8, 25)]);
    expect(next.notify).not.toHaveBeenCalled();
    // What appeared while the bot was down is told.
    await next.facts(31, [launch('a', 'Курськ', 8, 25), launch('b', 'Орел', 4, 28)]);
    expect(next.notify).toHaveBeenCalledTimes(1);
    await next.facts(92, []);
    await next.facts(93, [launch('a', 'Курськ', 8, 92)]);
    expect(next.notify).toHaveBeenCalledTimes(2);
  });

  it('a missing endpoint is no first read, and proves nothing gone', async () => {
    const h = run();
    await h.facts(0, [], { missing: ['drone-launches'] });
    await h.facts(1, [launch('a', 'Курськ', 8, 1)]); // its first answer
    expect(h.notify).not.toHaveBeenCalled();

    await h.facts(2, [], { missing: ['drone-launches'] });
    await h.facts(90, [], { missing: ['drone-launches'] });
    await h.facts(91, [launch('a', 'Курськ', 8, 90)]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('the first answer of one endpoint does not wait for the other', async () => {
    const h = run();
    await h.facts(0, [], { missing: ['drone-launches'] });
    await h.facts(1, [alert('x', 'Крим', 1)], { missing: ['drone-launches'] });
    expect(h.kinds()).toEqual(['ballistic_threat']);
  });

  it('no snapshot is nothing', async () => {
    const h = run();
    h.box.snapshot = null;
    await h.watcher.tickFacts();
    await h.facts(1, [launch('a', 'Курськ', 8, 1)]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('says a drone launch once whoever says it first', async () => {
    const h = await running();
    await h.post(1, 'Пуск 20 шахедів з Курська', '@kpszsu');
    await h.facts(2, [launch('a', 'Курськ', 8, 2)]);
    expect(h.kinds()).toEqual(['uav_launch']);
  });

  it('a fact that disappears is not a stand-down', async () => {
    const h = await running({ attack: true, running: () => true });
    await h.facts(1, [alert('x', 'Крим', 1), launch('a', 'Курськ', 8, 1)]);
    const before = h.notify.mock.calls.length;
    await h.facts(2, []);
    expect(h.notify.mock.calls.length).toBe(before);
    expect(h.posts().map((p) => p.kind)).toEqual(['ballistic_threat']);
  });

  it('a chat reads who the data is from', () => {
    const text = stripHtml(formatEventNotification({ kind: 'uav_launch', count: 13, quote: 'Курськ ×8', channel: 'КОНТУР', date: iso(0) }));
    expect(text).toContain('КОНТУР, неофіційні дані');
    expect(stripHtml(formatEventNotification({ kind: 'uav_launch', quote: 'x', channel: '@kpszsu' }))).not.toContain('неофіційні');
  });
});

describe('a ballistic alert from Kontur', () => {
  const POST = 'Загроза балістики з Криму.';

  it('is where the threat comes from, never a region at risk', async () => {
    const h = await running();
    await h.facts(1, [alert('x', 'Крим', 1)]);
    expect(h.sent()).toEqual([expect.objectContaining({
      kind: 'ballistic_threat', category: 'ballistic', regions: [], channel: 'КОНТУР', quote: 'Загроза з боку: Крим',
    })]);
  });

  it('is not said again after a channel said it', async () => {
    const h = await running();
    await h.post(1, POST, '@kpszsu');
    await h.facts(2, [alert('x', 'Крим', 2)]);
    expect(h.kinds()).toEqual(['ballistic_threat']);
  });

  it('…and a channel after it says nothing more', async () => {
    const h = await running();
    await h.facts(1, [alert('x', 'Крим', 1)]);
    await h.post(2, POST, '@kpszsu');
    expect(h.kinds()).toEqual(['ballistic_threat']);
  });

  it('holds no stand-down back, and the all-clear is said for what it announced', async () => {
    const h = await running();
    await h.facts(1, [alert('x', 'Крим', 1)]);
    await h.post(5, 'Відбій загрози балістики.', '@war_monitor');
    expect(h.kinds()).toEqual(['ballistic_threat', 'ballistic_over']);
  });

  it('goes to the attack as an origin', async () => {
    const h = await running({ attack: true });
    await h.facts(1, [alert('x', 'Крим', 1)]);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.posts()).toEqual([{ kind: 'ballistic_threat', count: null, regions: [], origin: 'Крим', channel: 'КОНТУР', at: T0 + MIN }]);
  });
});

describe('MiG-31K from Kontur', () => {
  it('is signed Kontur and is no voice against a stand-down', async () => {
    const h = await running();
    await h.facts(1, [], { threats: [mig('m')] });
    expect(h.sent()).toEqual([expect.objectContaining({ kind: 'mig31k_takeoff', channel: 'КОНТУР' })]);
    await h.post(5, 'Відбій загрози МіГ-31К.', '@war_monitor');
    expect(h.kinds()).toEqual(['mig31k_takeoff', 'mig31k_over']);
  });

  it('a missing list is neither a first read nor a landing', async () => {
    const h = run();
    await h.facts(0, [], { missing: ['ballistic-alerts'] });
    await h.facts(1, [], { threats: [mig('m')] }); // first answer
    await h.facts(2, [], { missing: ['ballistic-alerts'] });
    await h.facts(90, [], { threats: [mig('m')] });
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe('tickFacts beside a channel poll', () => {
  it('neither announces twice nor saves posts as read before they are', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = await running({
      detect: async (text) => {
        await gate;
        return [{ kind: 'uav_launch', count: 20, sentence: text }];
      },
    });
    h.setClock(1);
    h.box.posts.push({ channel: '@kpszsu', text: 'Пуск шахедів', date: iso(1) });
    const poll = h.watcher.tick();
    await new Promise((resolve) => setImmediate(resolve));
    h.box.snapshot = snap([launch('a', 'Курськ', 8, 1)]);
    await Promise.all([h.watcher.tickFacts(), h.watcher.tickFacts()]);
    expect(Object.keys(h.states.at(-1).seen)).toEqual([]);
    release();
    await poll;
    // The second is a larger count inside the window's first two minutes: no news.
    expect(h.kinds()).toEqual(['uav_launch']);
  });

  it('a state saved before the channels were ever read still only seeds them', async () => {
    const h = run();
    await h.facts(0, []);
    const next = run({ initialState: h.states.at(-1) });
    next.setClock(1);
    next.box.posts.push({ channel: '@kpszsu', text: 'Пуск 20 шахедів з Курська', date: iso(0) });
    await next.watcher.tick();
    expect(next.notify).not.toHaveBeenCalled();
  });
});

describe('ballistic kinds go to the attack and nowhere else', () => {
  it('each post once, also within the repeat window of its kind', async () => {
    const h = await running({ attack: true });
    await h.post(1, '❗ 6х балістичних ракет на Київ.', '@kpszsu');
    await h.post(2, '❗ 6х балістичних ракет на Київ!', '@monitorwarr');
    await h.post(3, 'Київ — спуск балістики!', '@war_monitor');
    await h.watcher.tick();

    expect(h.notify).not.toHaveBeenCalled();
    expect(h.posts().map((p) => p.channel)).toEqual(['@kpszsu', '@monitorwarr', '@war_monitor']);
    expect(h.posts()[0]).toEqual({
      kind: 'ballistic_launch', count: 6, regions: ['c:київ'], origin: null, channel: '@kpszsu', at: T0 + MIN,
    });
  });

  it('a post read late carries the time it was written', async () => {
    const h = await running({ attack: true });
    await h.post(9, 'Пуск балістики на Харків', '@kpszsu', iso(2));
    expect(h.posts()[0].at).toBe(T0 + 2 * MIN);
  });

  it('the four announced by nobody else, and a stand-down, reach it', async () => {
    const h = await running({ attack: true });
    const posts = [
      'Загроза балістики.', 'Пуск балістики на Харків', 'Загроза Цирконів з Криму.', 'Пуск Циркону на Київ.', 'Відбій загрози балістики.',
    ];
    for (const [n, text] of posts.entries()) await h.post(n + 1, text, '@kpszsu');
    expect(h.posts().map((p) => p.kind)).toEqual([
      'ballistic_threat', 'ballistic_launch', 'zircon_threat', 'zircon_launch', 'ballistic_over',
    ]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('recent() still knows them, and a stand-down clears them', async () => {
    const h = await running({ attack: true });
    await h.post(1, 'Пуск балістики на Харків', '@kpszsu');
    expect(h.watcher.recent().map((e) => e.kind)).toEqual(['ballistic_launch']);
    await h.post(2, 'Відбій загрози балістики.', '@kpszsu');
    expect(h.watcher.recent()).toEqual([]);
  });

  it('kinzhal_launch goes there and is announced as well, marked', async () => {
    const h = await running({ attack: true });
    await h.post(1, 'Пуск «Кинджала» на Київ!', '@kpszsu');
    expect(h.posts().map((p) => p.kind)).toEqual(['kinzhal_launch']);
    expect(h.sent()).toEqual([expect.objectContaining({ kind: 'kinzhal_launch', attack: true })]);
  });

  it('without an attack to go to, everything is announced as before and nothing is marked', async () => {
    const h = await running();
    await h.post(1, 'Пуск «Кинджала» на Київ!', '@kpszsu');
    await h.post(2, 'Пуск балістики на Харків', '@kpszsu');
    expect(h.kinds()).toEqual(['kinzhal_launch', 'ballistic_launch']);
    expect(h.sent().some((e) => 'attack' in e)).toBe(false);
  });

  it.each([
    ['з Брянська', 'Брянськ'],
    ['із Курська', 'Курськ'],
    ['з району Бєлгорода', 'Бєлгород'],
    ['з боку Воронежа', 'Воронеж'],
    ['з Криму', 'Крим'],
    ['зі Ростова', 'Ростов'],
    ['від Таганрога', 'Таганрог'],
    ['з півночі', null],
    ['з Брянщини', null],
    ['з Курської області', null],
    ['на Криму', null],
  ])('origin of «%s» is %s', async (where, origin) => {
    const h = await running({ attack: true });
    await h.post(1, `Загроза балістики ${where}.`, '@kpszsu');
    expect(h.posts()[0].origin).toBe(origin);
  });

  it('a failing attack costs neither the other posts nor the announcements', async () => {
    const h = await running({ attack: true });
    h.heard.mockImplementationOnce(() => { throw new Error('boom'); });
    await h.post(1, 'Пуск балістики на Харків. Пуск 30 шахедів з Курська.', '@kpszsu');
    await h.post(2, 'Пуск балістики на Дніпро', '@kpszsu');
    expect(h.heard).toHaveBeenCalledTimes(2);
    expect(h.kinds()).toEqual(['uav_launch']);
  });

  it('a launch posted first, a rejected AI verdict and an old post reach it as they reach announcements', async () => {
    const rejected = await running({ attack: true, detect: async () => [] });
    await rejected.post(1, 'Пуск балістики на Харків', '@kpszsu');
    expect(rejected.heard).not.toHaveBeenCalled();

    const old = await running({ attack: true });
    await old.post(30, 'Пуск балістики на Харків', '@kpszsu', iso(10));
    expect(old.heard).not.toHaveBeenCalled();

    const repost = await running({ attack: true });
    await repost.post(1, 'О 22:01 пуск балістики на Харків', '@kpszsu');
    await repost.post(20, 'О 22:01 пуск балістики на Харків', '@monitorwarr');
    expect(repost.heard).toHaveBeenCalledTimes(1);

    const seeded = run({ attack: true });
    seeded.box.posts.push({ channel: '@kpszsu', text: 'Пуск балістики на Харків', date: iso(0) });
    await seeded.watcher.tick();
    expect(seeded.heard).not.toHaveBeenCalled();
  });
});

describe('who can end an attack', () => {
  const OVER = 'Відбій загрози балістики.';
  const overs = (h) => h.posts().filter((p) => p.kind === 'ballistic_over');

  it('@kpszsu at once', async () => {
    const h = await running({ attack: true });
    await h.post(1, 'Загроза балістики.', '@monitorwarr');
    await h.post(2, OVER, '@kpszsu');
    expect(overs(h)).toEqual([expect.objectContaining({ channel: '@kpszsu', at: T0 + 2 * MIN })]);
  });

  it('@war_monitor not while @monitorwarr stands by its threat, then when that runs out', async () => {
    const h = await running({ attack: true, running: () => true });
    await h.post(1, 'Загроза балістики.', '@monitorwarr');
    await h.post(20, OVER, '@war_monitor');
    expect(overs(h)).toEqual([]);
    await h.post(40, `⚪️ ${OVER}`, '@war_monitor');
    expect(overs(h)).toHaveLength(1);
  });

  it('any channel when only Kontur saw it, and Kontur\'s own alert holds nothing back', async () => {
    for (const channel of ['@kpszsu', '@monitorwarr', '@war_monitor']) {
      const h = await running({ attack: true, running: () => true });
      await h.facts(1, [alert('x', 'Крим', 1)]);
      await h.post(2, OVER, channel);
      expect(overs(h)).toHaveLength(1);
    }
  });

  it('nobody but the official channel when nothing is going on', async () => {
    const h = await running({ attack: true });
    await h.post(2, OVER, '@war_monitor');
    expect(overs(h)).toEqual([]);
    await h.post(3, `⚪️ ${OVER}`, '@kpszsu');
    expect(overs(h)).toHaveLength(1);
  });
});

describe('the channels', () => {
  it('are told by handle; a list with none in it falls back to the three, with a warning', async () => {
    const warn = vi.fn();
    const h = run({ channels: ['all', 'Повітряні Сили ЗСУ'], log: { warn, error() {} } });
    expect(warn).toHaveBeenCalled();
    expect(h.watcher.stats().channels.map((c) => c.channel)).toEqual(['@kpszsu', '@monitorwarr', '@war_monitor']);
  });
});

describe('a MiG-31K, which the snapshot lists as a threat and as a fact', () => {
  const fact = (id, min) => ({ id, kind: 'mig31k_takeoff', at: iso(min), since: iso(min), place: '', count: null });

  it.each([['no attack', {}], ['an attack running', { attack: true, running: () => true }]])(
    'is announced once and never enters the attack (%s)', async (_, options) => {
      const h = await running(options);
      await h.facts(1, [fact('m', 1)], { threats: [mig('m')] });
      await h.facts(2, [fact('m', 1)], { threats: [mig('m')] });
      expect(h.kinds()).toEqual(['mig31k_takeoff']);
      expect(h.heard).not.toHaveBeenCalled();
    });

  it('is not announced again when only the fact is left', async () => {
    const h = await running();
    await h.facts(1, [fact('m', 1)], { threats: [mig('m')] });
    await h.facts(40, [fact('m', 1)]);
    expect(h.kinds()).toEqual(['mig31k_takeoff']);
  });
});

describe('a count Kontur did not state', () => {
  /** The notification for launches as Kontur lists them, `[site, count]` each. */
  async function push(...sites) {
    const h = await running();
    const mapper = createKonturMapper();
    mapper.observe('drone-launches', sites.map(([name, count], n) => ({
      threat_id: `l${n}`, threat_type: 'Launch', timestamp: iso(1), count, launch_site: { name },
    })), T0 + MIN);
    await h.facts(1, mapper.view({}).facts);
    const [event] = h.sent();
    return { event, text: stripHtml(formatEventNotification(event)) };
  }

  it('is not added up into a number', async () => {
    const { event, text } = await push(['Орел', 1], ['Брянськ', 1], ['Курськ', 1]);
    expect(event.count).toBeNull();
    expect(event.quote).toBe('Орел, Брянськ, Курськ');
    expect(text).not.toContain('≈');
    expect(text).not.toContain('×1');
  });

  it('keeps a total that would read as exact out of the headline', async () => {
    const { event, text } = await push(['Орел', 3], ['Брянськ', 1]);
    expect(event.count).toBeNull();
    expect(event.quote).toBe('Орел ×3, Брянськ');
    expect(text).not.toContain('≈');
  });

  it('gives no number to a site where one of its launches has none', async () => {
    const { event } = await push(['Орел', 3], ['Орел', 1], ['Курськ', 4]);
    expect(event.quote).toBe('Орел, Курськ ×4');
    expect(event.count).toBeNull();
  });

  it('gives the total when every launch states one', async () => {
    const { event, text } = await push(['Орел', 3], ['Брянськ', 5]);
    expect(event.count).toBe(8);
    expect(text).toContain('≈8');
  });
});
