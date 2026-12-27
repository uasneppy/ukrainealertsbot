/**
 * How far our clock is from Kontur's.
 *
 * Every age the bot works with is "our now minus a source's timestamp", above
 * all how long a target has gone without a report. If the server's clock runs
 * ahead, live targets look old — they fade, a faded target is not announced,
 * and in the end it is dropped. If it runs behind, gone targets linger. Nothing
 * else would say so.
 *
 * Kontur stamps each answer with `generated_at`, its own clock. The gap between
 * receiving an answer and that stamp is the clock difference plus however long
 * the copy sat in Kontur's cache, so the smallest gap seen recently is the best
 * estimate — and it can only err towards "our clock is further ahead than it
 * is", which makes targets look younger, never older. Hiding a target that is
 * still inbound is the failure to avoid; showing one a few seconds longer is
 * not.
 *
 * One trap: a cache that is stuck repeats its last copy, and the gap then grows
 * by itself. Taken as a clock difference it would make a picture of the past
 * pass for "now". So an answer only counts when its stamp is later than the
 * previous one's: proof that Kontur is stamping new answers. The very first
 * answer therefore teaches nothing.
 */

/** Long enough to ride out a burst of cached copies, short enough that a clock
 * corrected by NTP is noticed within the half hour. */
export const DEFAULT_CLOCK_WINDOW_MS = 30 * 60_000;

export function createFeedClock({ windowMs = DEFAULT_CLOCK_WINDOW_MS } = {}) {
  let lastServerTime = null;
  /** @type {Array<{at: number, gap: number}>} */
  let samples = [];

  /**
   * @param {number} serverTimeMs Kontur's stamp on an answer, epoch ms
   * @param {number} receivedAt   our clock when it arrived, epoch ms
   */
  function observe(serverTimeMs, receivedAt) {
    if (!Number.isFinite(serverTimeMs) || !Number.isFinite(receivedAt)) return;
    const advanced = lastServerTime != null && serverTimeMs > lastServerTime;
    if (lastServerTime == null || serverTimeMs > lastServerTime) lastServerTime = serverTimeMs;
    if (!advanced) return;
    samples.push({ at: receivedAt, gap: receivedAt - serverTimeMs });
    samples = samples.filter((s) => receivedAt - s.at <= windowMs);
  }

  /** Our clock minus Kontur's, ms; null until its stamps have been seen to move. */
  function skewMs() {
    if (!samples.length) return null;
    return samples.reduce((min, s) => Math.min(min, s.gap), Infinity);
  }

  return { observe, skewMs };
}
