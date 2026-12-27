/**
 * Six endpoints on their own clocks. A limit broken costs the key two hours, and
 * a silent endpoint read as an empty one costs a warning.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { KONTUR_ENDPOINTS } from '../sources/konturApi.js';
import { createKonturPoller } from '../sources/konturPoller.js';
import { SourceError } from '../sources/sourceError.js';

const quiet = { warn() {}, error: vi.fn() };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);

const refusal = (status, retryAfterMs = null) => new SourceError(`HTTP ${status}`, { status, retryAfterMs });

let poller;
let began;
/** endpoint → times it was asked, ms since the test began */
let asked;

/** `reply(endpoint, n)` answers the n-th request to that endpoint. */
function start(reply = () => ({ threats: [], generatedAt: null }), options = {}) {
  poller = createKonturPoller({
    apiKey: 'key',
    log: quiet,
    ...options,
    fetchEndpoint: async (endpoint, { apiKey }) => {
      expect(apiKey).toBe('key');
      asked[endpoint].push(Date.now() - began);
      return reply(endpoint, asked[endpoint].length);
    },
  });
  poller.start();
  return poller;
}

const gaps = (times) => times.slice(1).map((t, i) => t - times[i]);
const empty = { threats: [], generatedAt: null };

beforeEach(() => {
  vi.useFakeTimers();
  began = Date.now();
  asked = Object.fromEntries(KONTUR_ENDPOINTS.map((e) => [e, []]));
  quiet.error.mockClear();
});
afterEach(() => {
  poller?.stop();
  poller = null;
  vi.useRealTimers();
});

describe('createKonturPoller pace', () => {
  it('asks ballistics every 3 s and the rest every 5 s', async () => {
    start();
    await tick(MINUTE - 1);
    for (const endpoint of KONTUR_ENDPOINTS) {
      expect(asked[endpoint].length, endpoint).toBe(endpoint === 'ballistic-missiles' ? 20 : 12);
    }
  });

  it('never has two requests to one endpoint in flight', async () => {
    const open = {};
    let most = 0;
    start(async (endpoint) => {
      open[endpoint] = (open[endpoint] ?? 0) + 1;
      most = Math.max(most, open[endpoint]);
      await after(12 * SECOND);
      open[endpoint] -= 1;
      return empty;
    });
    await tick(MINUTE);
    expect(most).toBe(1);
    expect(asked.drones.length).toBeGreaterThan(3);
  });

  it('waits out a 429, and the other endpoints keep their pace', async () => {
    start((endpoint, n) => {
      if (endpoint === 'drones' && n === 1) throw refusal(429, 40 * SECOND);
      if (endpoint === 'guided-bombs' && n === 1) throw refusal(429);
      return empty;
    });
    await tick(2 * MINUTE);
    expect(asked.drones[1]).toBe(40 * SECOND);
    expect(asked.drones[2]).toBe(45 * SECOND);
    expect(asked['guided-bombs'][1]).toBe(120 * SECOND);
    expect(asked['cruise-missiles'].length).toBe(25);
  });

  it('slows an endpoint down after a second 429 within an hour, and recovers an hour after the last', async () => {
    // Every limit broken is answered with a one-second block, so the gaps that
    // follow show the pace itself.
    const limited = new Set([1, 3, 5, 7, 9]);
    start((endpoint, n) => {
      if (endpoint === 'drones' && limited.has(n)) throw refusal(429, SECOND);
      return empty;
    });
    await tick(5 * MINUTE);
    // Each odd request is the 429 itself; the gap after it is the new interval.
    expect(gaps(asked.drones).slice(0, 10).map((g) => g / SECOND)).toEqual([5, 5, 10, 10, 20, 20, 40, 40, 40, 40]);
    expect(poller.stats().drones.slowed).toBe(true);
    expect(poller.stats()['cruise-missiles'].slowed).toBe(false);

    const lastLimit = asked.drones[8];
    await tick(lastLimit + 60 * MINUTE - (Date.now() - began) - 1);
    expect(poller.stats().drones.slowed).toBe(true);
    await tick(2 * MINUTE);
    expect(poller.stats().drones.slowed).toBe(false);
    expect(gaps(asked.drones).at(-1)).toBe(5 * SECOND);
  });

  it('counts a 429 an hour after the last as a first one', async () => {
    let limit = true;
    start((endpoint) => {
      if (endpoint === 'drones' && limit) {
        limit = false;
        throw refusal(429, SECOND);
      }
      return empty;
    });
    await tick(61 * MINUTE);
    limit = true;
    await tick(MINUTE);
    expect(poller.stats().drones.slowed).toBe(false);
    expect(gaps(asked.drones).at(-1)).toBe(5 * SECOND);
  });

  it('tries a rejected key every five minutes', async () => {
    start((endpoint) => {
      if (endpoint === 'drones') throw refusal(401);
      if (endpoint === 'drone-launches') throw refusal(403);
      return empty;
    });
    await tick(11 * MINUTE);
    expect(asked.drones).toEqual([0, 5 * MINUTE, 10 * MINUTE]);
    expect(asked['drone-launches']).toEqual([0, 5 * MINUTE, 10 * MINUTE]);
  });

  it('asks again on the next turn after any other failure', async () => {
    start((endpoint) => {
      if (endpoint === 'drones') throw refusal(500);
      return empty;
    });
    await tick(10 * SECOND);
    expect(asked.drones).toEqual([0, 5 * SECOND, 10 * SECOND]);
  });
});

describe('createKonturPoller state', () => {
  it('is missing after 60 s without a good answer and back with the next one', async () => {
    let down = false;
    const onChange = vi.fn();
    start((endpoint) => {
      if (endpoint === 'drones' && down) throw refusal(500);
      return empty;
    }, { onChange });
    await tick(SECOND);
    expect(poller.missing()).toEqual([]);
    onChange.mockClear();

    down = true;
    await tick(59 * SECOND - 1);
    expect(poller.missing()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
    // The last good answer was at 0 s.
    await tick(1);
    expect(poller.missing()).toEqual(['drones']);
    expect(poller.stats().drones).toMatchObject({ missing: true, lastError: 'HTTP 500' });
    expect(onChange.mock.calls).toEqual([['drones']]);

    down = false;
    onChange.mockClear();
    // The same answer as before the silence is still news: the endpoint is back.
    await tick(5 * SECOND);
    expect(poller.missing()).toEqual([]);
    expect(onChange.mock.calls).toEqual([['drones']]);
  });

  it('goes missing while it is not even asking', async () => {
    const onChange = vi.fn();
    start((endpoint, n) => {
      if (endpoint === 'drones' && n > 1) throw refusal(429, 600 * SECOND);
      return empty;
    }, { onChange });
    await tick(SECOND);
    onChange.mockClear();
    await tick(59 * SECOND);
    expect(asked.drones.length).toBe(2);
    expect(poller.missing()).toEqual(['drones']);
    expect(onChange.mock.calls).toEqual([['drones']]);
  });

  it('an endpoint that never answered is missing', async () => {
    const onChange = vi.fn();
    start((endpoint) => {
      if (endpoint === 'drones') throw refusal(500);
      return empty;
    }, { onChange });
    expect(poller.missing()).toEqual(KONTUR_ENDPOINTS);
    await tick(2 * MINUTE);
    expect(poller.missing()).toEqual(['drones']);
    expect(poller.stats().drones.lastOkAt).toBeNull();
    expect(onChange).not.toHaveBeenCalledWith('drones');
  });

  it('asks for nothing without a key and says why', async () => {
    const fetchEndpoint = vi.fn();
    poller = createKonturPoller({ fetchEndpoint, log: quiet });
    poller.start();
    await poller.ready();
    await tick(2 * MINUTE);

    expect(fetchEndpoint).not.toHaveBeenCalled();
    expect(poller.missing()).toEqual(KONTUR_ENDPOINTS);
    expect(poller.okAt()).toBeNull();
    for (const endpoint of KONTUR_ENDPOINTS) {
      expect(poller.stats()[endpoint]).toEqual({
        lastOkAt: null, lastError: 'немає KONTUR_API_KEY', missing: true, slowed: false,
      });
    }
  });

  it('hands every good answer on, and calls a change only when it differs', async () => {
    const onAnswer = vi.fn();
    const onChange = vi.fn();
    start((endpoint, n) => ({ threats: endpoint === 'drones' && n > 2 ? [{ threat_id: 'a' }] : [], generatedAt: null }),
      { onAnswer, onChange });
    await tick(20 * SECOND);

    const answers = onAnswer.mock.calls.filter(([e]) => e === 'drones');
    expect(answers.map(([, threats]) => threats.length)).toEqual([0, 0, 1, 1, 1]);
    expect(answers[1][2]).toBe(began + 5 * SECOND);
    // Once for appearing, once for the target that turned up.
    expect(onChange.mock.calls.filter(([e]) => e === 'drones')).toHaveLength(2);
    expect(onChange.mock.calls.filter(([e]) => e === 'guided-bombs')).toHaveLength(1);
  });

  it('keeps polling when a listener throws', async () => {
    start(undefined, {
      onAnswer: () => { throw new Error('boom'); },
      onChange: () => { throw new Error('boom'); },
    });
    await tick(10 * SECOND);
    expect(asked.drones.length).toBe(3);
    expect(poller.missing()).toEqual([]);
    expect(poller.stats().drones.lastError).toBeNull();
    expect(quiet.error).toHaveBeenCalled();
  });

  it('dates itself by the oldest answer among the endpoints it still has', async () => {
    start((endpoint, n) => {
      if (endpoint === 'drones') throw refusal(500);
      if (endpoint === 'guided-bombs' && n > 1) throw refusal(500);
      return empty;
    });
    expect(poller.okAt()).toBeNull();
    await tick(30 * SECOND);
    expect(poller.okAt()).toBe(began);
    await tick(MINUTE);
    expect(poller.okAt()).toBe(began + 90 * SECOND);
  });

  it('keeps the newest generation time with the moment it arrived', async () => {
    start(async (endpoint, n) => {
      if (endpoint === 'ballistic-missiles') return { threats: [], generatedAt: 1_000 * n };
      return empty;
    });
    expect(poller.generatedAt()).toBeNull();
    await tick(11 * SECOND);
    // Ballistics last answered at 9 s; the rest answered at 10 s, naming no time.
    expect(poller.generatedAt()).toEqual({ at: 4_000, receivedAt: began + 9 * SECOND });
  });

  it('a repeated copy is not a new answer', async () => {
    // Kontur's cache handing out the same snapshot, then an older one.
    let stuck = false;
    const onAnswer = vi.fn();
    const onChange = vi.fn();
    start((endpoint, n) => {
      if (endpoint !== 'drones') return empty;
      if (!stuck) return { threats: [], generatedAt: 1_000 * n };
      return { threats: [{ threat_id: 'old' }], generatedAt: n % 2 ? 1_000 : 2_000 };
    }, { onAnswer, onChange });
    await tick(6 * SECOND);
    stuck = true;
    onAnswer.mockClear();
    onChange.mockClear();
    const heard = (mock) => mock.mock.calls.filter(([e]) => e === 'drones').length;

    await tick(58 * SECOND);
    expect(poller.missing()).toEqual([]);
    expect(poller.stats().drones).toMatchObject({ lastOkAt: began + 5 * SECOND, lastError: null });
    expect(heard(onAnswer)).toBe(0);
    expect(heard(onChange)).toBe(0);
    expect(poller.generatedAt().at).not.toBe(1_000);

    await tick(SECOND);
    expect(poller.missing()).toEqual(['drones']);
    expect(poller.stats().drones.lastError).toBe('КОНТУР повторює старий знімок');
    expect(heard(onChange)).toBe(1);

    stuck = false;
    onChange.mockClear();
    await tick(5 * SECOND);
    expect(poller.missing()).toEqual([]);
    expect(poller.stats().drones.lastError).toBeNull();
    // The same targets as before the cache stuck are still news: it is back.
    expect(heard(onChange)).toBe(1);
    expect(heard(onAnswer)).toBe(1);
  });

  it('counts an answer that names no time, as before', async () => {
    start((endpoint, n) => ({ threats: [], generatedAt: n === 1 ? 5_000 : null }));
    await tick(2 * MINUTE);
    expect(poller.missing()).toEqual([]);
    expect(poller.stats().drones.lastOkAt).toBe(began + 120 * SECOND);
  });

  it('is ready once every endpoint has been tried', async () => {
    let ready = false;
    start(async (endpoint) => {
      if (endpoint === 'ballistic-alerts') await after(4 * SECOND);
      throw refusal(500);
    });
    poller.ready().then(() => { ready = true; });
    await tick(3 * SECOND);
    expect(ready).toBe(false);
    await tick(SECOND);
    expect(ready).toBe(true);
  });

  it('is silent after stop, also about a request that was still out', async () => {
    const onAnswer = vi.fn();
    const onChange = vi.fn();
    start(async () => {
      await after(SECOND);
      return empty;
    }, { onAnswer, onChange });
    poller.stop();
    await tick(2 * MINUTE);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what the log says about an endpoint that stands still', () => {
  const lines = (log) => log.warn.mock.calls.concat(log.log.mock.calls).map((c) => c.join(' ')).filter((l) => l.includes('drones ') || l.includes('drones:'));

  it('says once that it went missing, with the reason, and once that it is back', async () => {
    const log = { warn: vi.fn(), log: vi.fn(), error: vi.fn() };
    let down = false;
    start((endpoint) => {
      if (down && endpoint === 'drones') throw refusal(500);
      return empty;
    }, { log });
    await tick(10 * SECOND);
    down = true;
    await tick(5 * MINUTE);
    const missing = lines(log).filter((l) => l.includes('missing'));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('HTTP 500');
    down = false;
    await tick(10 * SECOND);
    expect(lines(log).filter((l) => l.includes('back'))).toHaveLength(1);
  });

  it('says it of one that never answered, and of one stuck on an old snapshot', async () => {
    const log = { warn: vi.fn(), log: vi.fn(), error: vi.fn() };
    start((endpoint) => {
      if (endpoint === 'drones') throw refusal(401);
      return { threats: [], generatedAt: endpoint === 'guided-bombs' ? 1_000 : null };
    }, { log });
    await tick(5 * MINUTE);
    const all = log.warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('missing'));
    expect(all.filter((l) => l.includes('drones '))).toEqual([expect.stringContaining('HTTP 401')]);
    expect(all.filter((l) => l.includes('guided-bombs'))).toEqual([expect.stringContaining('повторює старий знімок')]);
  });
});
