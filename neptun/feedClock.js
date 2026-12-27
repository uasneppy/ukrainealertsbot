/**
 * How far our clock is from NEPTUN's.
 *
 * Every age the bot works with is "our now minus a NEPTUN timestamp": how long
 * a track has been quiet, how old a REST answer is. If the server's clock runs
 * ahead, live targets look old — they fade, and a faded target is not
 * announced; past 90 s every API answer is thrown away as stale. If it runs
 * behind, gone targets linger. Nothing told anyone; the data simply looked
 * different from what NEPTUN's own map showed.
 *
 * The API stamps each answer with `serverTime`, NEPTUN's own clock. The gap
 * between receiving an answer and that stamp is the clock difference plus
 * however long the copy sat in the CDN, so the smallest gap seen recently is
 * the best estimate — and it can only err towards "our clock is further ahead
 * than it is", which makes targets look younger, never older. Hiding a target
 * that is still inbound is the failure to avoid; showing one a few seconds
 * longer is not.
 *
 * One trap: when the origin is down the CDN repeats its last copy, and the gap
 * then grows by itself. Taken as a clock difference it would make a picture of
 * the past pass for "now" — exactly what the age limit on an answer (sources/konturPoller.js) exists
 * to prevent. So an answer only counts when its `serverTime` is later than the
 * previous one's: proof the origin is alive and stamping new answers. The very
 * first answer therefore teaches nothing.
 */

/** Long enough to ride out a burst of cached copies, short enough that a clock
 * corrected by NTP is noticed within the half hour. */
export const DEFAULT_CLOCK_WINDOW_MS = 30 * 60_000;

export function createFeedClock({ windowMs = DEFAULT_CLOCK_WINDOW_MS } = {}) {
  let lastServerTime = null;
  /** @type {Array<{at: number, gap: number}>} */
  let samples = [];

  /**
   * @param {number} serverTimeMs NEPTUN's stamp on an answer, epoch ms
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

  /** Our clock minus NEPTUN's, ms; null until the feed has been seen to move. */
  function skewMs() {
    if (!samples.length) return null;
    return samples.reduce((min, s) => Math.min(min, s.gap), Infinity);
  }

  return { observe, skewMs };
}
