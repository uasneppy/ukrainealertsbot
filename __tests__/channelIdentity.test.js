/**
 * On 22 December 2026 NEPTUN's feed carried the Air Force channel as
 * «Повітряні Сили ЗСУ» and Rozvidka Neba as «Розвідка неба». The trusted list
 * held their handles, so nothing either channel wrote could become a push.
 */
import { describe, it, expect, vi } from 'vitest';

import { createChannelDirectory } from '../neptun/channelIdentity.js';
import { createEventWatcher, DEFAULT_EVENT_CHANNELS } from '../neptun/eventWatcher.js';
import { formatStatusReport } from '../neptun/statusReport.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const quiet = { warn() {}, error() {}, info() {} };
const SOURCES = [
  { handle: '@kpszsu', title: 'Повітряні Сили ЗСУ' },
  { handle: '@Radar_Dnipra', title: 'Радар Дніпра' },
  { handle: '@war_monitor', title: '@war_monitor' },
];

describe('channel names', () => {
  it('knows the trusted channels by title without asking anyone', () => {
    const dir = createChannelDirectory();
    expect(dir.canonical('Повітряні Сили ЗСУ')).toBe('@kpszsu');
    expect(dir.canonical(' розвідка   неба ')).toBe('@rozvidkaneba');
  });

  it('writes every handle one way', () => {
    const dir = createChannelDirectory();
    expect(dir.canonical('@Ukrainian_Intelligence')).toBe('@ukrainian_intelligence');
    expect(dir.canonical('KPSZSU')).toBe('@kpszsu');
    expect(dir.canonical('')).toBe('');
  });

  it('learns other titles from the directory, and leaves an unknown one alone', async () => {
    const dir = createChannelDirectory({ fetchSources: async () => SOURCES });
    expect(dir.canonical('Радар Дніпра')).toBe('радар дніпра');
    await dir.refresh();
    expect(dir.canonical('Радар Дніпра')).toBe('@radar_dnipra');
    expect(dir.canonical('Свеса△INFО')).toBe('свеса△infо');
  });

  it('a directory entry cannot take over a trusted title', async () => {
    const dir = createChannelDirectory({ fetchSources: async () => [{ handle: '@impostor', title: 'Повітряні Сили ЗСУ' }] });
    await dir.refresh();
    expect(dir.canonical('Повітряні Сили ЗСУ')).toBe('@kpszsu');
  });

  it('keeps what it knew when a refresh fails', async () => {
    let fail = false;
    const dir = createChannelDirectory({ fetchSources: async () => { if (fail) throw new Error('503'); return SOURCES; }, log: quiet });
    await dir.refresh();
    fail = true;
    await dir.refresh();
    expect(dir.canonical('Радар Дніпра')).toBe('@radar_dnipra');
  });

  it('refreshes in the background, never making the posts in hand wait', async () => {
    let clock = 0;
    const fetchSources = vi.fn(() => new Promise(() => {})); // never answers
    const dir = createChannelDirectory({ fetchSources, now: () => clock, log: quiet });
    const posts = [{ channel: 'Повітряні Сили ЗСУ', text: 'x' }, { channel: '@a', text: 'y' }];
    const out = dir.canonicalize(posts);
    expect(out.map((p) => p.channel)).toEqual(['@kpszsu', '@a']);
    expect(out[1]).toBe(posts[1]);
    clock += 20_000;
    dir.canonicalize(posts);
    await Promise.resolve();
    expect(fetchSources).toHaveBeenCalledTimes(1);
  });
});

describe('the event watcher hears a channel under either name', () => {
  const T0 = Date.parse('2026-12-22T16:00:00Z');
  async function hear(channel, options = {}) {
    const box = { messages: [] };
    const notify = vi.fn();
    const onMessages = vi.fn();
    let clock = T0;
    const watcher = createEventWatcher({ fetchMessages: async () => box.messages, notify, onMessages, now: () => clock, log: quiet, ...options });
    await watcher.tick();
    box.messages = [{ channel, text: 'Зліт 3 бортів Ту-95МС з аеродрому «Українка»', date: new Date(T0 + 10_000).toISOString() }];
    clock += 20_000;
    await watcher.tick();
    return { notify, watcher, onMessages };
  }

  it('announces a take-off filed under the display title, naming the handle', async () => {
    const { notify, onMessages } = await hear('Повітряні Сили ЗСУ');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: 'strategic_takeoff', channel: '@kpszsu' });
    // The night log and «чому тривога» look the Air Force up by handle too.
    expect(onMessages.mock.calls.at(-1)[0][0].channel).toBe('@kpszsu');
  });

  it('EVENT_CHANNELS may be written with titles', async () => {
    const { notify } = await hear('Повітряні Сили ЗСУ', { channels: ['повітряні сили зсу', 'розвідка неба'] });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('…also with a title only the directory knows, before and after it is read', async () => {
    const posts = [];
    const notify = vi.fn();
    let clock = T0;
    let answer;
    const directory = createChannelDirectory({ fetchSources: () => new Promise((resolve) => { answer = resolve; }), now: () => clock, log: quiet });
    const watcher = createEventWatcher({ fetchMessages: async () => posts, notify, directory, channels: ['Радар Дніпра'], now: () => clock, log: quiet });
    const post = async (text) => {
      clock += 40 * 60_000;
      posts.push({ channel: 'Радар Дніпра', text, date: new Date(clock).toISOString() });
      await watcher.tick();
    };
    await watcher.tick();
    await post('Зліт 3 бортів Ту-95МС');
    expect(notify).toHaveBeenCalledTimes(1);
    answer(SOURCES);
    await new Promise((resolve) => setImmediate(resolve));
    await post('Зліт 5 бортів Ту-160');
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0].channel).toBe('@radar_dnipra');
    expect(watcher.stats().channels).toEqual([{ channel: '@radar_dnipra', lastPostAt: clock }]);
  });

  it('an untrusted title is still untrusted', async () => {
    const { notify } = await hear('Радар Дніпра');
    expect(notify).not.toHaveBeenCalled();
  });

  it('@war_monitor is trusted by default', () => {
    expect(DEFAULT_EVENT_CHANNELS).toContain('@war_monitor');
  });

  it('tells /status which trusted channels it has heard', async () => {
    const { watcher } = await hear('Повітряні Сили ЗСУ');
    const { channels } = watcher.stats();
    expect(channels.find((c) => c.channel === '@kpszsu').lastPostAt).toBe(T0 + 10_000);
    expect(channels.find((c) => c.channel === '@rozvidkaneba').lastPostAt).toBe(0);
  });
});

describe('/status', () => {
  const now = Date.parse('2026-12-22T16:00:00Z');
  const report = (channels) => stripHtml(formatStatusReport({
    now, eventFeed: { lastPollAt: now, lastOkAt: now, startedAt: now - 48 * 3_600_000, channels },
  }));

  it('names a trusted channel that went quiet, and says when each was heard', () => {
    const text = report([
      { channel: '@kpszsu', lastPostAt: now - 3 * 60_000 },
      { channel: '@rozvidkaneba', lastPostAt: 0 },
      { channel: '@war_monitor', lastPostAt: now - 30 * 3_600_000 },
    ]);
    expect(text).toContain('@kpszsu: 3 хв тому');
    expect(text).toMatch(/🟠.*@rozvidkaneba.*жодного допису/u);
    expect(text).toMatch(/🟠.*@war_monitor.*30 год тому/u);
  });

  it('does not call a channel silent minutes after a start', () => {
    const text = stripHtml(formatStatusReport({
      now, eventFeed: { lastPollAt: now, lastOkAt: now, startedAt: now - 5 * 60_000, channels: [{ channel: '@rozvidkaneba', lastPostAt: 0 }] },
    }));
    expect(text).not.toContain('🟠 Канал');
    expect(text).toContain('@rozvidkaneba: ще не чути');
  });
});
