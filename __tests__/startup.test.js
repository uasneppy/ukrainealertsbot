/**
 * Bringing the live side up. The map needs a browser and the boundary files;
 * the warnings must not wait for either. With the old sequence a Chromium that
 * would not start left the bot answering commands and never warning anyone.
 */
import { describe, it, expect, vi } from 'vitest';

import { startLiveServices } from '../bot.js';

function make(overrides = {}) {
  const order = [];
  const step = (name, result) => vi.fn(async () => { order.push(name); return result; });
  const deps = {
    warmBrowser: step('browser'),
    startStream: vi.fn(() => { order.push('stream'); }),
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
  it('starts the stream and the watchers when the browser will not start', async () => {
    const { deps } = make({ warmBrowser: vi.fn(async () => { throw new Error('no chromium'); }) });
    await startLiveServices(deps);
    expect(deps.startStream).toHaveBeenCalledTimes(1);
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
