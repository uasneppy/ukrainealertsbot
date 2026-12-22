/**
 * What the channels last said is in the air, for whoever asks «що летить».
 * The map often lacks a missile the channels already report. A post that has
 * been overtaken is worse than none: a ballistic missile from half an hour ago
 * has long since landed, and one called off is not flying.
 */
import { describe, it, expect } from 'vitest';

import { createEventWatcher } from '../neptun/eventWatcher.js';
import { postsForRegion } from '../neptun/etaBoard.js';
import { resolveRegion } from '../neptun/regionResolver.js';

const T0 = Date.parse('2026-12-10T18:00:00Z');
const MIN = 60_000;

async function running() {
  const posts = [];
  let clock = T0;
  const watcher = createEventWatcher({
    fetchMessages: async () => posts.filter((p) => clock - Date.parse(p.date) < 10 * MIN),
    notify: () => {},
    now: () => clock,
    log: { warn() {}, error() {}, info() {} },
  });
  await watcher.tick();
  return {
    watcher,
    kinds: () => watcher.recent().map((e) => e.kind),
    async post(min, text, channel = '@war_monitor') {
      clock = T0 + min * MIN;
      posts.push({ channel, text, date: new Date(clock).toISOString() });
      await watcher.tick();
    },
    at(min) {
      clock = T0 + min * MIN;
    },
  };
}

const LAUNCH = 'Пуски крилатих ракет Х-101 з бортів Ту-95МС.';
const BALLISTIC = 'Київ — спуск балістики!';

describe('eventWatcher.recent()', () => {
  it('remembers what was reported, newest first', async () => {
    const h = await running();
    await h.post(1, LAUNCH);
    await h.post(3, BALLISTIC);
    expect(h.kinds()).toEqual(['ballistic_launch', 'cruise_launch']);
    expect(h.watcher.recent()[0]).toMatchObject({ channel: '@war_monitor', date: '2026-12-10T18:03:00.000Z' });
  });

  it('forgets a ballistic missile long before a cruise missile', async () => {
    const h = await running();
    await h.post(1, LAUNCH);
    await h.post(3, BALLISTIC);
    h.at(20);
    expect(h.kinds()).toEqual(['cruise_launch']);
    h.at(120);
    expect(h.kinds()).toEqual([]);
  });

  it('a stand-down takes back what it ends, and only that', async () => {
    const h = await running();
    await h.post(1, LAUNCH);
    await h.post(3, BALLISTIC, '@kpszsu');
    await h.post(6, 'Відбій загрози балістики.', '@kpszsu');
    expect(h.kinds()).toEqual(['cruise_launch']);
  });

  it('keeps one line per kind of missile: the latest', async () => {
    const h = await running();
    await h.post(1, LAUNCH);
    await h.post(20, '6 груп КР Х-101 на Черкаси.');
    await h.post(24, '4 групи КР Х-101 на Вінницю.');
    const inbound = h.watcher.recent().filter((e) => e.kind === 'cruise_inbound');
    expect(inbound).toHaveLength(1);
    expect(inbound[0].quote).toContain('Вінницю');
  });

  it('drones and ships at sea are not missiles in the air', async () => {
    const h = await running();
    await h.post(1, 'Пуск 30 шахедів з Приморсько-Ахтарська.');
    await h.post(2, 'Два носії Калібрів у Чорному морі.', '@kpszsu');
    expect(h.kinds()).toEqual([]);
  });
});

describe('postsForRegion', () => {
  const post = (regions) => ({ kind: 'cruise_inbound', quote: 'x', regions });
  it('keeps what names the region or no region at all', () => {
    const kyiv = resolveRegion('київ');
    const [own, oblast, other, none] = [post(['c:київ']), post(['o:київська']), post(['c:львів']), post([])];
    expect(postsForRegion([own, oblast, other, none], kyiv)).toEqual([own, oblast, none]);
    expect(postsForRegion([other], null)).toEqual([other]);
  });
});
