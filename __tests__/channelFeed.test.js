import { describe, it, expect, vi } from 'vitest';

import { DEFAULT_CHANNELS, canonicalChannel, chooseChannels, createChannelFeed } from '../sources/channelFeed.js';
import { fetchChannelFeed } from '../channelMessages.js';
import { SourceError } from '../sources/sourceError.js';

const post = (name, number, minute = number) => ({
  id: `${name}/${number}`,
  channel: `@${name}`,
  text: `допис ${number}`,
  date: `2026-12-26T00:${String(minute).padStart(2, '0')}:00.000Z`,
});

const quiet = { warn: () => {} };

/** A feed on a hand-turned clock; `pages[handle]` answers, an Error is thrown. */
function setup(pages, options = {}) {
  let at = 1_000_000;
  const fetchChannel = vi.fn(async (handle) => {
    const answer = pages[handle];
    if (answer instanceof Error) throw answer;
    return answer ?? [];
  });
  const feed = createChannelFeed({
    channels: Object.keys(pages), fetchChannel, now: () => at, log: quiet, ...options,
  });
  return {
    feed,
    fetchChannel,
    pass: (ms) => { at += ms; },
    now: () => at,
    triesOf: (handle) => fetchChannel.mock.calls.filter(([h]) => h === handle).length,
  };
}

describe('canonicalChannel', () => {
  it('reads a handle with or without the @', () => {
    expect(canonicalChannel(' KPSZSU ')).toBe('@kpszsu');
    expect(canonicalChannel('@War_Monitor')).toBe('@war_monitor');
  });

  it('has nothing for a title or for «all»', () => {
    expect(canonicalChannel('Повітряні Сили ЗСУ')).toBeNull();
    expect(canonicalChannel('all')).toBeNull();
    expect(canonicalChannel(undefined)).toBeNull();
  });
});

describe('chooseChannels', () => {
  it('falls back to the defaults', () => {
    expect(chooseChannels(['all'])).toEqual({ channels: DEFAULT_CHANNELS, ignored: ['all'] });
    expect(chooseChannels(['Повітряні Сили ЗСУ'])).toEqual({
      channels: DEFAULT_CHANNELS, ignored: ['Повітряні Сили ЗСУ'],
    });
    expect(chooseChannels(undefined)).toEqual({ channels: DEFAULT_CHANNELS, ignored: [] });
  });

  it('keeps the usable handles, once each', () => {
    expect(chooseChannels(['@kpszsu', 'Розвідка неба', 'KPSZSU'])).toEqual({
      channels: ['@kpszsu'], ignored: ['Розвідка неба'],
    });
  });

  it('leaves an empty list empty, which is what «none» becomes', () => {
    expect(chooseChannels([])).toEqual({ channels: [], ignored: [] });
  });
});

describe('createChannelFeed', () => {
  it('says which names it could not use', () => {
    const log = { warn: vi.fn() };
    const feed = createChannelFeed({ channels: ['all'], log });
    expect(Object.keys(feed.stats())).toEqual(DEFAULT_CHANNELS);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('all'));
  });

  it('gives the posts of all channels in one list, oldest first', async () => {
    const { feed } = setup({
      '@kpszsu': [post('kpszsu', 1, 1), post('kpszsu', 2, 5)],
      '@war_monitor': [post('War_Monitor', 9, 3)],
    });
    const posts = await feed.fetchAll();
    expect(posts.map((p) => [p.id, p.channel])).toEqual([
      ['kpszsu/1', '@kpszsu'],
      ['War_Monitor/9', '@war_monitor'],
      ['kpszsu/2', '@kpszsu'],
    ]);
  });

  it('asks for a full page first and only for newer posts after', async () => {
    const pages = { '@kpszsu': [post('kpszsu', 7), post('kpszsu', 8)], '@war_monitor': [post('war_monitor', 30)] };
    const { feed, fetchChannel } = setup(pages);
    await feed.fetchAll();
    // t.me repeats an album whose later parts are numbered above its post.
    pages['@kpszsu'] = [post('kpszsu', 8), post('kpszsu', 9)];
    expect((await feed.fetchAll()).map((p) => p.id)).toEqual(['kpszsu/9']);
    expect((await feed.fetchAll())).toEqual([]);
    expect(fetchChannel.mock.calls.filter(([h]) => h === '@kpszsu').map(([, o]) => o.after))
      .toEqual([undefined, 8, 9]);
    expect(fetchChannel.mock.calls.filter(([h]) => h === '@war_monitor').map(([, o]) => o.after))
      .toEqual([undefined, 30, 30]);
  });

  it('one dead channel does not cost the others', async () => {
    const { feed, now } = setup({
      '@kpszsu': [post('kpszsu', 1)],
      '@monitorwarr': new Error('refused'),
      '@war_monitor': [post('war_monitor', 2)],
    });
    expect((await feed.fetchAll()).map((p) => p.id)).toEqual(['kpszsu/1', 'war_monitor/2']);
    expect(feed.stats()['@monitorwarr']).toEqual({ lastOkAt: null, lastError: 'refused' });
    expect(feed.stats()['@kpszsu']).toEqual({ lastOkAt: now(), lastError: null });
  });

  it('counts an unreadable page as a failure and backs off', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '<html></html>' });
    const { feed, pass } = setup({ '@kpszsu': [] }, {
      fetchChannel: (handle, options) => fetchChannelFeed(handle, { ...options, fetchFn }),
    });
    await expect(feed.fetchAll()).rejects.toThrow('not a channel page');
    expect(feed.stats()['@kpszsu']).toMatchObject({ lastOkAt: null, lastError: expect.stringContaining('not a channel page') });
    pass(19_999);
    await expect(feed.fetchAll()).rejects.toThrow(/waiting/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    pass(1);
    await expect(feed.fetchAll()).rejects.toThrow('not a channel page');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('reads the channels side by side', async () => {
    const fetchChannel = vi.fn(() => new Promise(() => {}));
    createChannelFeed({ channels: DEFAULT_CHANNELS, fetchChannel, log: quiet }).fetchAll();
    await Promise.resolve();
    expect(fetchChannel).toHaveBeenCalledTimes(3);
  });

  it('a call made during a read joins it', async () => {
    const { feed, fetchChannel } = setup({ '@kpszsu': [post('kpszsu', 1)] });
    const [first, second] = await Promise.all([feed.fetchAll(), feed.fetchAll()]);
    expect(second).toBe(first);
    expect(fetchChannel).toHaveBeenCalledTimes(1);
  });

  it('fails only when every channel fails', async () => {
    const pages = { '@kpszsu': new Error('down'), '@war_monitor': [] };
    const one = setup(pages);
    await expect(one.feed.fetchAll()).resolves.toEqual([]);

    const all = setup({ '@kpszsu': new Error('down'), '@war_monitor': new Error('gone') });
    await expect(all.feed.fetchAll()).rejects.toThrow(/@kpszsu: down.*@war_monitor: gone/);
  });

  it('rejects when every channel is waiting, since nothing was read', async () => {
    const { feed, fetchChannel, pass } = setup({ '@kpszsu': new Error('down') });
    await expect(feed.fetchAll()).rejects.toThrow('down');
    pass(10_000);
    await expect(feed.fetchAll()).rejects.toThrow(/waiting/);
    expect(fetchChannel).toHaveBeenCalledTimes(1);
  });

  it('backs off a failing channel', async () => {
    const pages = { '@kpszsu': [], '@war_monitor': new Error('down') };
    const { feed, pass, triesOf } = setup(pages);
    await feed.fetchAll();
    for (const [wait, tries] of [[20_000, 2], [40_000, 3], [80_000, 4], [120_000, 5], [120_000, 6]]) {
      pass(wait - 1);
      await feed.fetchAll();
      expect(triesOf('@war_monitor')).toBe(tries - 1);
      pass(1);
      await feed.fetchAll();
      expect(triesOf('@war_monitor')).toBe(tries);
    }

    // A success starts the count again.
    pages['@war_monitor'] = [];
    pass(120_000);
    await feed.fetchAll();
    expect(feed.stats()['@war_monitor'].lastError).toBeNull();
    pages['@war_monitor'] = new Error('down');
    await feed.fetchAll();
    pass(20_000);
    await feed.fetchAll();
    expect(triesOf('@war_monitor')).toBe(9);
  });

  it('a 429 waits its Retry-After', async () => {
    const pages = { '@kpszsu': new SourceError('limited', { status: 429, retryAfterMs: 300_000 }) };
    const { feed, fetchChannel, pass } = setup(pages);
    await expect(feed.fetchAll()).rejects.toThrow('limited');
    pass(299_999);
    await expect(feed.fetchAll()).rejects.toThrow(/waiting/);
    pass(1);
    await expect(feed.fetchAll()).rejects.toThrow('limited');
    expect(fetchChannel).toHaveBeenCalledTimes(2);
  });

  it('does not wait out a channel that is backing off', async () => {
    const { feed, fetchChannel } = setup({ '@kpszsu': [post('kpszsu', 1)], '@war_monitor': new Error('down') });
    await feed.fetchAll();
    await expect(feed.fetchAll()).resolves.toEqual([]);
    expect(fetchChannel).toHaveBeenCalledTimes(3);
  });

  it('logs a failure once, not every time it repeats', async () => {
    const log = { warn: vi.fn() };
    const { feed, pass } = setup({ '@kpszsu': new Error('down') }, { log });
    await expect(feed.fetchAll()).rejects.toThrow();
    pass(120_000);
    await expect(feed.fetchAll()).rejects.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
