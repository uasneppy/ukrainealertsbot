/**
 * The clock both pollers run on: when the next request goes out, and that a
 * failure or a slow answer never stops it or doubles it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createPollLoop } from '../sources/pollLoop.js';

const quiet = { warn: vi.fn(), error: vi.fn() };
const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A loop whose poll records when it was asked, in ms since the test began. */
function loopOf({ poll = async () => {}, ...options } = {}) {
  const began = Date.now();
  const at = [];
  const loop = createPollLoop({
    name: 'test',
    intervalMs: 10_000,
    log: quiet,
    ...options,
    poll: () => {
      at.push(Date.now() - began);
      return poll(at.length);
    },
  });
  return { loop, at };
}

beforeEach(() => {
  vi.useFakeTimers();
  quiet.warn.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('createPollLoop', () => {
  it('counts the interval from the start of one request to the start of the next', async () => {
    const { loop, at } = loopOf({ poll: () => after(4_000) });
    loop.start();
    loop.start();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(at).toEqual([0, 10_000, 20_000]);
    loop.stop();
  });

  it('asks again at once after a request longer than the interval, never alongside it', async () => {
    const { loop, at } = loopOf({ poll: () => after(12_000) });
    loop.start();
    await vi.advanceTimersByTimeAsync(30_000);
    // In whole seconds: a fake timer of 0 ms fires 1 ms later.
    expect(at.map((t) => Math.round(t / 1000))).toEqual([0, 12, 24]);
    loop.stop();
  });

  it('joins a running request instead of starting a second', async () => {
    const { loop, at } = loopOf({ poll: () => after(1_000) });
    loop.start();
    const joined = loop.poll();
    await vi.advanceTimersByTimeAsync(1_000);
    await joined;
    expect(at).toEqual([0]);
    loop.stop();
  });

  it('reads the interval again before each turn', async () => {
    let every = 10_000;
    const { loop, at } = loopOf({ intervalMs: () => every });
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    every = 3_000;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(at).toEqual([0, 10_000, 13_000, 16_000]);
    loop.stop();
  });

  it('waits as long as the error asks, counted from the answer', async () => {
    const { loop, at } = loopOf({
      poll: async (n) => {
        await after(2_000);
        if (n === 1) throw Object.assign(new Error('busy'), { wait: 40_000 });
      },
      delayAfterError: (err) => err.wait,
    });
    loop.start();
    await vi.advanceTimersByTimeAsync(52_000);
    expect(at).toEqual([0, 42_000, 52_000]);
    loop.stop();
  });

  it('keeps its pace after an error that asks for nothing, and says it once', async () => {
    const { loop, at } = loopOf({
      poll: async () => { throw new Error('HTTP 500'); },
      delayAfterError: () => null,
    });
    loop.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(at).toEqual([0, 10_000, 20_000]);
    expect(quiet.warn).toHaveBeenCalledTimes(1);
    expect(loop.state()).toMatchObject({ lastOkAt: null, lastError: 'HTTP 500' });
    loop.stop();
  });

  it('does not let a huge wait wrap round into no wait at all', async () => {
    const { loop, at } = loopOf({
      poll: async () => { throw new Error('busy'); },
      delayAfterError: () => 10_000_000_000,
    });
    loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0]);
    loop.stop();
  });

  it('is ready after the first attempt, even a failed one', async () => {
    const { loop } = loopOf({ poll: async () => { await after(1_000); throw new Error('down'); } });
    let ready = false;
    loop.ready().then(() => { ready = true; });
    loop.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    loop.stop();
  });

  it('reports when it last tried, last succeeded and will try next', async () => {
    const { loop } = loopOf();
    const began = Date.now();
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.state()).toEqual({ lastTryAt: began, lastOkAt: began, lastError: null, nextAt: began + 10_000 });
    loop.stop();
    expect(loop.state().nextAt).toBeNull();
  });

  it('stops for good, also when a request is still out', async () => {
    const { loop, at } = loopOf({ poll: () => after(1_000) });
    loop.start();
    loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not keep the process alive on its own', async () => {
    const unref = vi.fn();
    const { loop } = loopOf({ setTimer: () => ({ unref }), clearTimer: () => {} });
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(unref).toHaveBeenCalled();
    loop.stop();
  });
});
