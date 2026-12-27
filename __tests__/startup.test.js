/**
 * Bringing the live side up. The map needs a browser and the boundary files;
 * the warnings must not wait for either. With the old sequence a Chromium that
 * would not start left the bot answering commands and never warning anyone.
 */
import { describe, it, expect, vi } from 'vitest';

import { startLiveServices, readSourceKeys } from '../bot.js';
import { createLiveSnapshot } from '../sources/liveSnapshot.js';

function make(overrides = {}) {
  const order = [];
  const step = (name, result) => vi.fn(async () => { order.push(name); return result; });
  const deps = {
    warmBrowser: step('browser'),
    startPolling: vi.fn(() => { order.push('stream'); }),
    loadGeo: step('geo'),
    loadState: step('state'),
    firstTick: step('tick'),
    restoreOutbox: step('outbox'),
    startWatchers: vi.fn(() => { order.push('watchers'); }),
    warmUp: vi.fn(() => { order.push('warm'); }),
    log: vi.fn(),
    ...overrides,
  };
  return { deps, order };
}

describe('startLiveServices', () => {
  it('starts the polling and the watchers when the browser will not start', async () => {
    const { deps } = make({ warmBrowser: vi.fn(async () => { throw new Error('no chromium'); }) });
    await startLiveServices(deps);
    expect(deps.startPolling).toHaveBeenCalledTimes(1);
    expect(deps.startWatchers).toHaveBeenCalledTimes(1);
    expect(deps.log.mock.calls.flat().join(' ')).toContain('no chromium');
  });

  it('does not wait for a browser that hangs while starting', async () => {
    const { deps } = make({ warmBrowser: vi.fn(() => new Promise(() => {})) });
    await startLiveServices(deps);
    expect(deps.startWatchers).toHaveBeenCalledTimes(1);
    expect(deps.warmUp).not.toHaveBeenCalled();
  });

  it('starts the watchers when the boundaries cannot be downloaded', async () => {
    const { deps } = make({ loadGeo: vi.fn(async () => { throw new Error('geo down'); }) });
    await startLiveServices(deps);
    expect(deps.startWatchers).toHaveBeenCalledTimes(1);
    expect(deps.log.mock.calls.flat().join(' ')).toContain('geo down');
  });

  it('starts the watchers when the first look or the outbox fails', async () => {
    const { deps } = make({
      firstTick: vi.fn(async () => { throw new Error('tick'); }),
      restoreOutbox: vi.fn(async () => { throw new Error('outbox'); }),
    });
    await startLiveServices(deps);
    expect(deps.startWatchers).toHaveBeenCalledTimes(1);
  });

  it('looks at the world with the saved state loaded, and replays the queue only after that look', async () => {
    const { deps, order } = make();
    await startLiveServices(deps);
    const at = (name) => order.indexOf(name);
    expect(at('state')).toBeLessThan(at('tick'));
    expect(at('tick')).toBeLessThan(at('outbox'));
    expect(at('outbox')).toBeLessThan(at('watchers'));
  });

  it('warms the map up once the browser is there', async () => {
    const { deps } = make();
    await startLiveServices(deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.warmUp).toHaveBeenCalledTimes(1);
  });

  it('a warm-up that throws is logged, not thrown', async () => {
    const { deps } = make({ warmUp: vi.fn(() => { throw new Error('warm'); }) });
    await startLiveServices(deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.log.mock.calls.flat().join(' ')).toContain('warm');
  });
});

describe('starts without keys', () => {
  it('runs every step, and the snapshot reports both sources as missing', async () => {
    const keys = readSourceKeys({ KONTUR_API_KEY: '  ' });
    expect(keys).toEqual({ konturKey: '', alertsToken: '', unset: ['KONTUR_API_KEY', 'ALERTS_IN_UA_TOKEN'] });
    const quiet = { log() {}, warn() {}, error() {} };
    const live = createLiveSnapshot({ ...keys, getGeo: async () => ({}), log: quiet });
    const { deps, order } = make();
    deps.startPolling = () => { order.push('polling'); live.start(); };
    deps.firstTick = async () => { await live.get().catch(() => {}); order.push('tick'); };
    try {
      await startLiveServices(deps);
      expect(order).toEqual(expect.arrayContaining(['polling', 'geo', 'state', 'tick', 'outbox', 'watchers']));
      const { kontur, alerts } = live.stats();
      expect(alerts.missing).toBe(true);
      expect(Object.values(kontur).map((e) => e.missing)).toEqual(Array(6).fill(true));
      await expect(live.get()).rejects.toThrow();
      expect(await live.getOrNull()).toBeNull();
    } finally {
      live.stop();
    }
  });

  it('takes a key with the blanks around it off', () => {
    expect(readSourceKeys({ KONTUR_API_KEY: ' k \n', ALERTS_IN_UA_TOKEN: 't ' })).toEqual({ konturKey: 'k', alertsToken: 't', unset: [] });
  });
});
