/**
 * Every age in the bot is "our clock minus NEPTUN's timestamp". When the
 * server's clock runs ahead, live targets look old, go "stale" and are not
 * announced; when it runs behind, gone ones linger. The offset can be learnt
 * from the API's own `serverTime` — but only from answers that are provably
 * fresh, or a CDN copy of the past would be taken for a clock difference.
 */
import { describe, it, expect } from 'vitest';

import { createFeedClock } from '../neptun/feedClock.js';

const T0 = Date.parse('2026-12-17T20:00:00Z');

describe('createFeedClock', () => {
  it('knows nothing before it has seen the feed move', () => {
    const clock = createFeedClock();
    expect(clock.skewMs()).toBeNull();
    clock.observe(T0, T0 + 180_000);
    // One answer alone could be three minutes of skew or a three-minute-old
    // copy; there is no telling which.
    expect(clock.skewMs()).toBeNull();
  });

  it('takes the smallest gap between receipt and serverTime as the offset', () => {
    const clock = createFeedClock();
    clock.observe(T0, T0 + 180_000);
    clock.observe(T0 + 5_000, T0 + 5_000 + 195_000); // a copy the CDN held for 15 s
    clock.observe(T0 + 10_000, T0 + 10_000 + 181_000);
    expect(clock.skewMs()).toBe(181_000);
  });

  it('reads a server clock that runs behind as a negative offset', () => {
    const clock = createFeedClock();
    clock.observe(T0, T0 - 60_000);
    clock.observe(T0 + 5_000, T0 + 5_000 - 59_000);
    expect(clock.skewMs()).toBe(-59_000);
  });

  it('learns nothing from an answer whose serverTime did not advance', () => {
    // The origin is down and the CDN repeats its last copy: the gap grows by
    // itself and says nothing about the clocks.
    const clock = createFeedClock();
    clock.observe(T0, T0 + 2_000);
    clock.observe(T0 + 5_000, T0 + 6_000);
    clock.observe(T0 + 5_000, T0 + 6_500);
    clock.observe(T0 + 5_000, T0 + 300_000);
    expect(clock.skewMs()).toBe(1_000);
  });

  it('forgets samples older than its window, so a corrected clock is noticed', () => {
    const clock = createFeedClock({ windowMs: 60_000 });
    clock.observe(T0, T0);
    clock.observe(T0 + 5_000, T0 + 5_000 + 1_000);
    expect(clock.skewMs()).toBe(1_000);
    // NTP stepped our clock two minutes forward.
    clock.observe(T0 + 100_000, T0 + 100_000 + 120_000);
    expect(clock.skewMs()).toBe(120_000);
  });

  it('ignores times it cannot read', () => {
    const clock = createFeedClock();
    clock.observe(NaN, T0);
    clock.observe(T0, T0);
    clock.observe(undefined, T0 + 1);
    expect(clock.skewMs()).toBeNull();
  });
});
