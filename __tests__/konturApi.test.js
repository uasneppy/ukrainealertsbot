/**
 * One request to Kontur: what counts as an answer, what the poller is told
 * about a refusal, and that the key goes nowhere but its header.
 */
import { describe, it, expect, vi } from 'vitest';

import { KONTUR_ENDPOINTS, fetchKontur } from '../sources/konturApi.js';
import { SourceError, retryAfterMsOf } from '../sources/sourceError.js';

const KEY = 'kontur_test_secret';

const answer = (body, { status = 200, headers = {} } = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

const failure = (fetchFn, apiKey = KEY) =>
  fetchKontur('drones', { apiKey, fetchFn }).then(
    () => { throw new Error('expected a failure'); },
    (err) => err
  );

describe('fetchKontur', () => {
  it('knows the six endpoints', () => {
    expect(KONTUR_ENDPOINTS).toEqual([
      'drones', 'drone-launches', 'cruise-missiles', 'guided-bombs', 'ballistic-missiles', 'ballistic-alerts',
    ]);
  });

  it('sends the key in X-Api-Key to the endpoint asked for', async () => {
    const fetchFn = vi.fn(async () => answer({ threats: [{ threat_id: 'a' }], generated_at: '2026-12-27T01:02:03Z' }));

    await expect(fetchKontur('drones', { apiKey: KEY, fetchFn })).resolves.toEqual({
      threats: [{ threat_id: 'a' }],
      generatedAt: Date.parse('2026-12-27T01:02:03Z'),
    });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://kontur.systems/api/public/v1/drones');
    expect(init.headers['X-Api-Key']).toBe(KEY);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('has no generation time when the answer names none', async () => {
    const fetchFn = async () => answer({ threats: [] });
    await expect(fetchKontur('drones', { apiKey: KEY, fetchFn })).resolves.toEqual({ threats: [], generatedAt: null });
  });

  it('an answer without a threats array is an error, not an empty sky', async () => {
    for (const body of [{}, { threats: null }, [], '<html>maintenance</html>', 'null']) {
      const err = await failure(async () => answer(body));
      expect(err, JSON.stringify(body)).toBeInstanceOf(SourceError);
      expect(err.status).toBe(200);
    }
  });

  it('carries the status and Retry-After of a refusal, JSON or HTML', async () => {
    const limited = await failure(async () => answer('<html>429</html>', { status: 429, headers: { 'Retry-After': '40' } }));
    expect(limited).toMatchObject({ status: 429, retryAfterMs: 40_000 });

    const rejected = await failure(async () => answer({ error: 'bad key' }, { status: 401 }));
    expect(rejected).toMatchObject({ status: 401, retryAfterMs: null });
  });

  it('turns a network failure into a SourceError without a status', async () => {
    const err = await failure(async () => { throw new TypeError('fetch failed'); });
    expect(err).toBeInstanceOf(SourceError);
    expect(err.status).toBeNull();
    expect(err.message).toContain('fetch failed');
  });

  it('never puts the key in an error message', async () => {
    const echo = async (url, init) => { throw new TypeError(`bad header "${init.headers['X-Api-Key']}"`); };
    for (const key of [KEY, `${KEY}\n`]) {
      const err = await failure(echo, key);
      expect(err.message).not.toContain(KEY);
      expect(err.cause).toBeUndefined();
    }
    // What fetch itself says about a key it cannot put in a header.
    const unsendable = await failure(undefined, `${KEY}\nx`);
    expect(unsendable.message).not.toContain(KEY);

    const body = await failure(async () => answer(`no such key ${KEY}`, { status: 403 }));
    expect(body.message).not.toContain(KEY);
  });
});

describe('retryAfterMsOf', () => {
  const of = (value) => retryAfterMsOf(answer('', { headers: value == null ? {} : { 'Retry-After': value } }));

  it('reads seconds and HTTP dates', () => {
    expect(of('40')).toBe(40_000);
    vi.useFakeTimers({ now: Date.parse('2026-12-27T00:00:00Z') });
    try {
      expect(of('Sun, 27 Dec 2026 02:00:00 GMT')).toBe(7_200_000);
      expect(of('Sat, 26 Dec 2026 02:00:00 GMT')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is null without a header it can read', () => {
    expect(of(null)).toBeNull();
    expect(of('soon')).toBeNull();
    expect(of('-5')).toBeNull();
    expect(retryAfterMsOf({})).toBeNull();
  });
});
