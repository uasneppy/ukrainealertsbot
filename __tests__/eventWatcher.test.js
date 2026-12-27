/**
 * The event watcher fans a nationwide warning out to every subscriber, so its
 * failure modes are the loud ones: re-announcing the last ten minutes of the
 * feed after a restart, saying "take-off" once per channel that repeats it,
 * or trusting a hyperlocal rumour channel with a countrywide alert.
 */
import { describe, it, expect, vi } from 'vitest';

import { createEventWatcher } from '../neptun/eventWatcher.js';

const msg = (text, { channel = '@kpszsu', date = '2026-09-04T19:00:00Z' } = {}) => ({ channel, text, date });
const T0 = Date.parse('2026-09-04T19:00:30Z');

function make({ messages = [], snapshot = null, cooldownMs, uavCooldownMs, channels } = {}) {
  const notify = vi.fn();
  const box = { messages, snapshot };
  let clock = T0;
  const watcher = createEventWatcher({
    fetchMessages: async () => {
      if (box.messages instanceof Error) throw box.messages;
      return box.messages;
    },
    getSnapshot: async () => box.snapshot,
    notify,
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    ...(uavCooldownMs !== undefined ? { uavCooldownMs } : {}),
    ...(channels !== undefined ? { channels } : {}),
    now: () => clock,
    log: { warn() {}, error() {} },
  });
  return { watcher, notify, box, advance: (ms) => { clock += ms; } };
}

const at = (offsetSec) => new Date(Date.parse('2026-09-04T19:00:00Z') + offsetSec * 1000).toISOString();

describe('createEventWatcher', () => {
  it('requires its dependencies', () => {
    expect(() => createEventWatcher()).toThrow('fetchMessages is required');
    expect(() => createEventWatcher({ fetchMessages: async () => [] })).toThrow('notify is required');
  });

  it('only seeds on the first poll — a restart does not re-announce the feed', async () => {
    const { watcher, notify } = make({ messages: [msg('Зліт МіГ-31К з аеродрому Савастлейка')] });

    const result = await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
    expect(result.announced).toHaveLength(0);
    await watcher.tick(); // same message again → still nothing
    expect(notify).not.toHaveBeenCalled();
  });

  it('announces a new message after seeding, with the kind, count and source', async () => {
    const { watcher, notify, box, advance } = make({ messages: [] });
    await watcher.tick();

    box.messages = [msg('Зафіксовано зліт 7 бортів Ту-95МС з аеродрому Оленья', { channel: '@monitorwarr', date: at(20) })];
    advance(20_000);
    const result = await watcher.tick();

    expect(result.announced).toHaveLength(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'strategic_takeoff', category: 'strategic', count: 7, channel: '@monitorwarr',
    }));
  });

  it('quotes the sentence that triggered the event, not the whole post', async () => {
    const { watcher, notify, box, advance } = make({ messages: [] });
    await watcher.tick();

    box.messages = [msg('Дорозвідка.\n🛸 Пуск ~20 шахедів з Курська.\nСтежте за тривогою.\n✙ Підтримати канал ✙', { date: at(10) })];
    advance(10_000);
    await watcher.tick();

    expect(notify.mock.calls[0][0].quote).toBe('Пуск ~20 шахедів з Курська');
  });

  it('says a kind once per cooldown even as channels repeat it', async () => {
    const { watcher, notify, box, advance } = make({ messages: [], cooldownMs: 60_000 });
    await watcher.tick();

    box.messages = [msg('Зліт МіГ-31К!', { date: at(10) })];
    advance(10_000);
    await watcher.tick();
    box.messages = [msg('Зліт МіГ-31К!', { date: at(10) }), msg('МіГ-31К в повітрі', { channel: '@monitorwarr', date: at(20) })];
    advance(10_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    // Past the cooldown, a fresh report is news again.
    box.messages = [msg('Знову зліт МіГ-31К', { date: at(100) })];
    advance(80_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('gives drone launches their own, shorter window', async () => {
    const { watcher, notify, box, advance } = make({ messages: [], cooldownMs: 60_000, uavCooldownMs: 5_000 });
    await watcher.tick();

    box.messages = [msg('Пуск ~20 шахедів з Курська', { date: at(10) })];
    advance(10_000);
    await watcher.tick();
    box.messages = [msg('Пуск ще ~15 шахедів з Приморсько-Ахтарська', { date: at(17) })];
    advance(7_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toMatchObject({ kind: 'uav_launch', count: 15 });
  });

  it('ignores channels outside the trusted set', async () => {
    const { watcher, notify, box, advance } = make({ messages: [] });
    await watcher.tick();

    box.messages = [msg('Зліт стратегічної авіації!', { channel: '@some_hyperlocal', date: at(10) })];
    advance(10_000);
    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
  });

  it('matches handles case-insensitively, and reads «all» as the three default channels', async () => {
    const { watcher, notify, box, advance } = make({ messages: [], channels: ['KPSZSU'] });
    await watcher.tick();
    box.messages = [msg('Пуски Калібрів!', { channel: '@KpSzSu', date: at(10) })];
    advance(10_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);

    const all = make({ messages: [], channels: 'all' });
    await all.watcher.tick();
    all.box.messages = [msg('Пуски Калібрів!', { channel: '@anyone', date: at(10) })];
    all.advance(10_000);
    await all.watcher.tick();
    expect(all.notify).not.toHaveBeenCalled();
    all.box.messages = [msg('Пуски Калібрів!', { channel: '@monitorwarr', date: at(20) })];
    all.advance(10_000);
    await all.watcher.tick();
    expect(all.notify).toHaveBeenCalledTimes(1);
  });

  it('treats a message older than the window as history, not news', async () => {
    const { watcher, notify, box, advance } = make({ messages: [] });
    await watcher.tick();

    box.messages = [msg('Зліт МіГ-31К', { date: '2026-09-04T18:00:00Z' })]; // an hour old
    advance(10_000);
    await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
  });

  it('skips the tick when the feed fails, and reports it', async () => {
    const { watcher, notify, box } = make({ messages: [] });
    await watcher.tick();

    box.messages = new Error('HTTP 503');
    const result = await watcher.tick();

    expect(result.skipped).toBe('fetch-failed');
    expect(notify).not.toHaveBeenCalled();
    expect(watcher.stats().lastError).toBe('HTTP 503');
  });

  it('announces a MiG-31K that appears on the threat map, but not one already there at boot', async () => {
    const mig = (id) => ({ id, type: 'mig31k', title: 'МіГ-31К', lat: 55, lon: 43, count: 2, explanationShort: 'Зліт МіГ-31К' });
    const { watcher, notify, box, advance } = make({ messages: [], snapshot: { threats: [mig('a')] } });
    await watcher.tick(); // seed
    expect(notify).not.toHaveBeenCalled();

    box.snapshot = { threats: [mig('a'), mig('b')] };
    advance(10_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: 'mig31k_takeoff', channel: 'КОНТУР', count: 2 });
  });

  it('deduplicates the same take-off across the map and the channel feed', async () => {
    const { watcher, notify, box, advance } = make({ messages: [], snapshot: { threats: [] } });
    await watcher.tick();

    box.snapshot = { threats: [{ id: 'm', type: 'mig31k', title: 'МіГ-31К', lat: 55, lon: 43 }] };
    box.messages = [msg('Зліт МіГ-31К з Савастлейки', { date: at(10) })];
    advance(10_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('keeps notifying when one notify throws', async () => {
    const notify = vi.fn().mockRejectedValueOnce(new Error('boom'));
    const box = { messages: [] };
    let clock = T0;
    const watcher = createEventWatcher({
      fetchMessages: async () => box.messages, notify, now: () => clock, log: { warn() {}, error() {} },
    });
    await watcher.tick();
    box.messages = [msg('Зліт МіГ-31К. Пуски Калібрів.', { date: at(10) })];
    clock += 10_000;
    const result = await watcher.tick();

    expect(result.announced).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('does no work — and does not seed — while nobody is subscribed', async () => {
    const fetchMessages = vi.fn(async () => [msg('Зліт МіГ-31К', { date: at(0) })]);
    const notify = vi.fn();
    let audience = false;
    let clock = T0;
    const watcher = createEventWatcher({ fetchMessages, notify, hasAudience: () => audience, now: () => clock });

    expect(await watcher.tick()).toMatchObject({ skipped: 'no-subscribers' });
    expect(fetchMessages).not.toHaveBeenCalled();

    // First subscriber: this tick seeds; the message already in the feed is
    // not replayed to them.
    audience = true;
    await watcher.tick();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('start/stop manage the interval', async () => {
    vi.useFakeTimers();
    try {
      const fetchMessages = vi.fn(async () => []);
      const watcher = createEventWatcher({ fetchMessages, notify: vi.fn(), intervalMs: 1_000 });
      watcher.start();
      watcher.start();
      await vi.advanceTimersByTimeAsync(3_500);
      const calls = fetchMessages.mock.calls.length;
      expect(calls).toBeGreaterThanOrEqual(3);
      watcher.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchMessages.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createEventWatcher — a new wave is told by its content, not by a clock', () => {
  async function seeded(opts) {
    const h = make({ messages: [], ...opts });
    await h.watcher.tick();
    return h;
  }

  it('a second ballistic launch at another city is announced inside the window', async () => {
    const { watcher, notify, box, advance } = await seeded();
    box.messages = [msg('Пуск балістики на Харків', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    box.messages = [msg('Пуск балістики на Дніпро', { date: at(90) })];
    advance(80_000);
    await watcher.tick();

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toMatchObject({ kind: 'ballistic_launch', wave: true });
  });

  it('a new launch after a quiet gap is a new wave; the same launch rephrased is not', async () => {
    const { watcher, notify, box, advance } = await seeded();
    box.messages = [msg('Пуск балістики з Курщини', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    // Another channel rephrases it a minute later: still the first launch.
    box.messages = [msg('Балістика з Курської області, пуск', { channel: '@monitorwarr', date: at(70) })];
    advance(60_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    // Six quiet minutes, then a launch again: a second one.
    box.messages = [msg('Повторний пуск балістики з Курщини', { date: at(440) })];
    advance(370_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('chatter keeps a wave alive: the gap is counted from the last post, not the first', async () => {
    const { watcher, notify, box, advance } = await seeded();
    box.messages = [msg('Пуск балістики з Курщини', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    for (let i = 1; i <= 4; i += 1) {
      box.messages = [msg(`Балістика з Курщини, пуск, оновлення ${'!'.repeat(i)} слідкуйте ${['зараз', 'далі', 'уважно', 'ще'][i - 1]}`, { date: at(10 + i * 120) })];
      advance(120_000);
      await watcher.tick();
    }
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a take-off repeated after a quiet gap is still the same take-off', async () => {
    const { watcher, notify, box, advance } = await seeded();
    box.messages = [msg('Зліт МіГ-31К з Саваслейки', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    box.messages = [msg('МіГ-31К досі в повітрі', { channel: '@monitorwarr', date: at(500) })];
    advance(490_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a larger count is news; the same count again is not', async () => {
    const { watcher, notify, box, advance } = await seeded({ uavCooldownMs: 600_000 });
    box.messages = [msg('Пуск ~20 шахедів з Курська', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    box.messages = [msg('Орієнтовно 20 шахедів, пуск з Курська', { channel: '@monitorwarr', date: at(200) })];
    advance(190_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    box.messages = [msg('Вже ~45 шахедів, пуск триває з Курська', { date: at(260) })];
    advance(60_000);
    await watcher.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toMatchObject({ kind: 'uav_launch', count: 45, wave: true });
  });

  it('the first announcement of a kind is not marked as a follow-up wave', async () => {
    const { watcher, notify, box, advance } = await seeded();
    box.messages = [msg('Пуск балістики на Харків', { date: at(10) })];
    advance(20_000);
    await watcher.tick();
    expect(notify.mock.calls[0][0].wave).toBe(false);
  });
});


describe('createEventWatcher — the type of a post may come from a slower, smarter reader', () => {
  function makeWith(detect, messages = []) {
    const notify = vi.fn();
    const box = { messages };
    let clock = T0;
    const watcher = createEventWatcher({
      fetchMessages: async () => box.messages,
      notify,
      detect,
      now: () => clock,
      log: { warn() {}, error() {} },
    });
    return { watcher, notify, box, advance: (ms) => { clock += ms; } };
  }
  const kindsSent = (notify) => notify.mock.calls.map(([e]) => e.kind);

  it('waits for an asynchronous verdict and announces what it says', async () => {
    const detect = vi.fn(async () => [{ kind: 'ballistic_threat', count: null, sentence: 'ризик застосування балістики підвищено' }]);
    const { watcher, notify, box, advance } = makeWith(detect);
    await watcher.tick();

    box.messages = [msg('По балістиці: пуск можливий, ризик застосування балістики підвищено', { channel: '@war_monitor', date: at(20) })];
    advance(20_000);
    await watcher.tick();

    expect(kindsSent(notify)).toEqual(['ballistic_threat']);
    expect(notify.mock.calls[0][0].quote).toBe('ризик застосування балістики підвищено');
  });

  it('tells the reader which channel wrote the post and when', async () => {
    const detect = vi.fn(async () => []);
    const { watcher, box, advance } = makeWith(detect);
    await watcher.tick();

    box.messages = [msg('Пуск балістики з Брянщини', { channel: '@monitorwarr', date: at(20) })];
    advance(20_000);
    await watcher.tick();

    expect(detect).toHaveBeenCalledWith('Пуск балістики з Брянщини', { channel: '@monitorwarr', date: at(20) });
  });

  it('announces nothing for a post the verdict clears', async () => {
    const { watcher, notify, box, advance } = makeWith(async () => []);
    await watcher.tick();

    box.messages = [msg('Балістика — тема сьогоднішнього ефіру', { date: at(20) })];
    advance(20_000);
    const result = await watcher.tick();

    expect(notify).not.toHaveBeenCalled();
    expect(result.announced).toEqual([]);
  });

  it('reads the posts of one poll side by side, and still announces oldest first', async () => {
    let inFlight = 0;
    let peak = 0;
    const detect = async (text) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // The older post is the slower one.
      await new Promise((resolve) => setTimeout(resolve, text.includes('МіГ') ? 30 : 1));
      inFlight -= 1;
      return text.includes('МіГ')
        ? [{ kind: 'mig31k_takeoff', count: null, sentence: text }]
        : [{ kind: 'kinzhal_launch', count: null, sentence: text }];
    };
    const { watcher, notify, box, advance } = makeWith(detect);
    await watcher.tick();

    box.messages = [
      msg('Пуск «Кинджала»!', { date: at(25) }),
      msg('Зліт МіГ-31К з Саваслейки', { date: at(20) }),
    ];
    advance(30_000);
    await watcher.tick();

    expect(peak).toBe(2);
    expect(kindsSent(notify)).toEqual(['mig31k_takeoff', 'kinzhal_launch']);
  });

  it('falls back to the keyword detector when the reader throws — the launch still goes out', async () => {
    const { watcher, notify, box, advance } = makeWith(async () => { throw new Error('classifier exploded'); });
    await watcher.tick();

    box.messages = [msg('Пуск балістики з Брянщини! Курс на Київ', { date: at(20) })];
    advance(20_000);
    await watcher.tick();

    expect(kindsSent(notify)).toEqual(['ballistic_launch']);
  });

  it('falls back to the keyword detector when the reader answers with something that is not a list', async () => {
    const { watcher, notify, box, advance } = makeWith(async () => ({ kind: 'ballistic_launch' }));
    await watcher.tick();

    box.messages = [msg('Пуск балістики з Брянщини! Курс на Київ', { date: at(20) })];
    advance(20_000);
    await watcher.tick();

    expect(kindsSent(notify)).toEqual(['ballistic_launch']);
  });

  it('one post the reader fails on does not cost the others their verdict', async () => {
    const detect = async (text) => {
      if (text.includes('Брянщини')) throw new Error('boom');
      return [];
    };
    const { watcher, notify, box, advance } = makeWith(detect);
    await watcher.tick();

    box.messages = [
      msg('Пуск балістики з Брянщини! Курс на Київ', { date: at(20) }),
      msg('Балістика — тема сьогоднішнього ефіру', { channel: '@monitorwarr', date: at(22) }),
    ];
    advance(25_000);
    await watcher.tick();

    expect(kindsSent(notify)).toEqual(['ballistic_launch']);
  });
});
