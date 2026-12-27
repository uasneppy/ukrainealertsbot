/**
 * On 22 December 2026 the feed carried the Air Force channel under its title,
 * and nothing it wrote could become a push. Channels are now read and trusted
 * by handle.
 */
import { describe, it, expect, vi } from 'vitest';

import { createEventWatcher, DEFAULT_EVENT_CHANNELS } from '../neptun/eventWatcher.js';

const quiet = { warn() {}, error() {}, info() {} };

describe('the event watcher knows a channel by its handle', () => {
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

  it('announces a take-off, naming the handle', async () => {
    const { notify } = await hear('@KPSZSU');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: 'strategic_takeoff', channel: '@kpszsu' });
  });

  it('a title is not a handle: a list of titles means the default channels', async () => {
    const { notify } = await hear('@kpszsu', { channels: ['повітряні сили зсу', 'розвідка неба'] });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a channel outside the list is still untrusted', async () => {
    const { notify } = await hear('@radar_dnipra');
    expect(notify).not.toHaveBeenCalled();
  });

  it('@monitorwarr and @war_monitor are trusted by default', () => {
    expect(DEFAULT_EVENT_CHANNELS).toEqual(['@kpszsu', '@monitorwarr', '@war_monitor']);
  });

  it('tells /status which trusted channels it has heard', async () => {
    const { watcher } = await hear('@kpszsu');
    const { channels } = watcher.stats();
    expect(channels.find((c) => c.channel === '@kpszsu').lastPostAt).toBe(T0 + 10_000);
    expect(channels.find((c) => c.channel === '@monitorwarr').lastPostAt).toBe(0);
  });
});
