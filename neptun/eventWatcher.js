/**
 * Watches for nationwide threat events and announces each once.
 *
 * Two sources feed it:
 *   • the channel feed NEPTUN aggregates (/api/v1/messages) — the Air Force
 *     and intelligence channels say "зліт стратегічної авіації", "носії
 *     Калібрів у морі", "пуск 30 шахедів"; eventDetector turns those into
 *     kinds;
 *   • the threat map, for the one nationwide event it carries structurally:
 *     a `mig31k` marker is a MiG-31K in the air.
 *
 * The rules mirror the alert watcher's, for the same reasons:
 *  1. The first poll only seeds. After a restart, whatever is in the last ten
 *     minutes of the feed was already announced (or is history) — it must not
 *     be re-blasted to every chat.
 *  2. One announcement per event, and an event is told by its content. Channels
 *     repeat and rephrase the same take-off for an hour; the second message
 *     is not a second take-off. But a second ballistic launch eight minutes
 *     after the first is a second launch, and a fixed thirty-minute silence
 *     per kind swallowed it. So inside the window a post is still announced
 *     when it names a new direction, a larger count, or — for launches — comes
 *     after the channels had gone quiet about the previous one.
 *  3. Only the configured channels count. Hyperlocal channels narrate every
 *     rumour; a nationwide warning to every subscriber needs an official or
 *     intelligence source behind it.
 *  4. A failed poll is a skipped tick, never a guess.
 */

import { detectEvents, quoteMessage, normalizeText, EVENT_KINDS } from './eventDetector.js';
import { mentionedRegions } from './regionMentions.js';
import { createChannelDirectory } from './channelIdentity.js';

/**
 * Channels whose messages may trigger a nationwide event: NEPTUN's official
 * and intelligence tier, and @war_monitor, which reports launches and missiles
 * in flight the other three often leave out. Its nightly outlooks and
 * after-action tallies are turned away by the detector, not here.
 */
export const DEFAULT_EVENT_CHANNELS = ['@kpszsu', '@rozvidkaneba', '@ukrainian_intelligence', '@war_monitor'];
/** The feed holds ~10 minutes; polling well inside that never misses a message. */
export const DEFAULT_EVENT_POLL_MS = 20_000;
/** Same take-off is re-reported for the better part of an hour. */
export const DEFAULT_EVENT_COOLDOWN_MS = 30 * 60 * 1000;
/**
 * Drone launches come in waves ten to twenty minutes apart and the count is
 * the news, so they get a shorter window than a take-off.
 */
export const DEFAULT_UAV_COOLDOWN_MS = 10 * 60 * 1000;
/**
 * How long the channels must have been silent about a launch before another
 * launch post counts as a new one. Reposts of one launch arrive within a
 * minute or two of each other; five quiet minutes and then «пуск» again is
 * a second salvo.
 */
export const DEFAULT_WAVE_GAP_MS = 5 * 60 * 1000;
/** A growing count is news, but not every increment of it. */
export const DEFAULT_COUNT_REPEAT_MS = 2 * 60 * 1000;
/**
 * Kinds that are discrete acts: each launch is its own event. The rest are
 * states (aircraft airborne, carriers at sea, a standing threat) that the
 * channels restate for as long as they last.
 */
const LAUNCH_KINDS = new Set(['ballistic_launch', 'cruise_launch', 'kalibr_launch', 'kinzhal_launch', 'uav_launch']);

/** A message older than this on a poll (after an outage) is history, not news. */
export const DEFAULT_MAX_MESSAGE_AGE_MS = 15 * 60 * 1000;

export function createEventWatcher({
  fetchMessages,
  getSnapshot = null,
  notify,
  onMessages = null,     // (messages) => void — every fetched post, any channel; feeds the night log
  hasAudience = () => true,
  channels = DEFAULT_EVENT_CHANNELS,
  directory = createChannelDirectory(), // handle ↔ title; see channelIdentity.js
  cooldownMs = DEFAULT_EVENT_COOLDOWN_MS,
  uavCooldownMs = DEFAULT_UAV_COOLDOWN_MS,
  waveGapMs = DEFAULT_WAVE_GAP_MS,
  countRepeatMs = DEFAULT_COUNT_REPEAT_MS,
  intervalMs = DEFAULT_EVENT_POLL_MS,
  maxMessageAgeMs = DEFAULT_MAX_MESSAGE_AGE_MS,
  detect = detectEvents,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof fetchMessages !== 'function') throw new Error('fetchMessages is required');
  if (typeof notify !== 'function') throw new Error('notify is required');

  const allowAll = channels === 'all' || (Array.isArray(channels) && channels.includes('all'));
  const channelSet = new Set((Array.isArray(channels) ? channels : []).filter((c) => c !== 'all').map(directory.canonical).filter(Boolean));

  const seenMessages = new Map(); // key → seen-at (pruned by age)
  // kind → { announcedAt, lastSeenAt, count, regions, sigs } — the event as
  // last announced, and everything the channels have said about it since.
  const waves = new Map();
  let knownMigIds = new Set();
  let seeded = false;
  let migSeeded = false;
  let timer = null;
  let ticking = false;
  // When each trusted channel was last heard. A channel the feed stopped
  // carrying, or renamed, looks exactly like a quiet night; /status shows it.
  const heard = new Map([...channelSet].map((c) => [c, 0]));
  const startedAt = now();
  const stats = { lastPollAt: 0, lastOkAt: 0, lastEventAt: 0, announced: 0, lastError: null };

  const messageKey = (m) => `${m.channel}|${m.date ?? ''}|${String(m.text).slice(0, 200)}`;
  const cooldownFor = (kind) => (kind === 'uav_launch' ? uavCooldownMs : cooldownMs);

  // Wording stripped to its letters: the same sentence reposted with another
  // emoji or timestamp is the same sentence.
  const signature = (sentence) => normalizeText(sentence).replace(/[^\p{L}]+/gu, ' ').trim();

  /**
   * What a post reports. `detect` may be the keyword detector or something
   * slower that asks a model; whatever it is, its failure is not allowed to
   * cost a launch, so the keyword detector answers in its place.
   */
  async function read(m) {
    try {
      const events = await detect(m.text, { channel: m.channel, date: m.date ?? null });
      if (Array.isArray(events)) return events;
      log.warn?.('[event-watcher] detect returned no list — keywords used');
    } catch (err) {
      log.warn?.('[event-watcher] detect failed — keywords used:', err?.message ?? err);
    }
    return detect === detectEvents ? [] : detectEvents(m.text);
  }

  function announceable(kind, t) {
    const last = waves.get(kind)?.announcedAt;
    return last == null || t - last >= cooldownFor(kind);
  }

  /**
   * Decides whether a detected event is news, and records it either way.
   * @returns {null | { wave: boolean }} null when it repeats what was announced
   */
  function judge(kind, { count = null, regions = new Set(), sig = '' }, t) {
    const prev = waves.get(kind);
    if (!prev || t - prev.announcedAt >= cooldownFor(kind)) {
      waves.set(kind, { announcedAt: t, lastSeenAt: t, count, regions: new Set(regions), sigs: new Set([sig]) });
      return { wave: false };
    }

    const repeat = prev.sigs.has(sig);
    const launch = LAUNCH_KINDS.has(kind);
    const newDirection = launch && [...regions].some((r) => !prev.regions.has(r));
    const moreCount =
      count != null &&
      (prev.count != null ? count > prev.count : kind === 'uav_launch') &&
      t - prev.announcedAt >= countRepeatMs;
    const afterQuiet = launch && t - prev.lastSeenAt >= waveGapMs;
    const news = !repeat && (newDirection || moreCount || afterQuiet);

    prev.lastSeenAt = t;
    prev.sigs.add(sig);
    for (const r of regions) prev.regions.add(r);
    if (count != null && (prev.count == null || count > prev.count)) prev.count = count;
    if (!news) return null;
    prev.announcedAt = t;
    return { wave: true };
  }

  async function runTick() {
    // Nobody to tell → nothing to fetch. Seeding is deferred too, so the first
    // subscriber's first tick seeds rather than replays the feed to them.
    if (!hasAudience()) return { skipped: 'no-subscribers', announced: [] };

    const t = now();
    stats.lastPollAt = t;
    const announced = [];

    // ── Channel feed ──
    let messages;
    try {
      messages = directory.canonicalize(await fetchMessages());
      stats.lastOkAt = t;
      stats.lastError = null;
    } catch (err) {
      stats.lastError = err?.message ?? String(err);
      log.warn?.('[event-watcher] feed fetch failed:', stats.lastError);
      messages = null;
    }

    if (messages) {
      if (onMessages) {
        try {
          onMessages(messages);
        } catch (err) {
          log.error?.('[event-watcher] onMessages failed:', err?.message ?? err);
        }
      }
      const fresh = messages.filter((m) => {
        const at = Date.parse(m.date ?? '');
        if (heard.has(m.channel) && at > heard.get(m.channel)) heard.set(m.channel, at);
        if (!allowAll && !channelSet.has(m.channel)) return false;
        return !Number.isFinite(at) || t - at <= maxMessageAgeMs;
      });
      // Oldest first, so a take-off is announced before the launch that followed it.
      fresh.sort((a, b) => Date.parse(a.date ?? 0) - Date.parse(b.date ?? 0));

      const unseen = fresh.filter((m) => !seenMessages.has(messageKey(m)));
      for (const m of fresh) seenMessages.set(messageKey(m), t);
      for (const [key, at] of seenMessages) if (t - at > maxMessageAgeMs * 2) seenMessages.delete(key);

      if (!seeded) {
        seeded = true; // whatever was already in the feed is not news
      } else {
        // All posts of one poll are read side by side — a reader that asks
        // a model must not make the third post wait for the first two — and
        // then judged in feed order.
        const verdicts = await Promise.all(unseen.map(read));
        for (const [i, m] of unseen.entries()) {
          for (const { kind, count, sentence } of verdicts[i]) {
            if (!EVENT_KINDS[kind]) continue;
            const verdict = judge(kind, { count, regions: mentionedRegions(m.text), sig: signature(sentence ?? m.text) }, t);
            if (!verdict) continue;
            // Quote the sentence that triggered the event, not the whole post:
            // a long message quoted whole was a truncated wall of bullets.
            const quote = sentence ? quoteMessage(sentence) : quoteMessage(m.text);
            announced.push({
              kind,
              category: EVENT_KINDS[kind].category,
              count,
              quote,
              channel: m.channel,
              date: m.date ?? null,
              // A follow-up inside the usual window: the watcher vouches it
              // is a new event, so a per-chat "said this recently" filter
              // downstream must not swallow it.
              wave: verdict.wave,
            });
          }
        }
      }
    }

    // ── MiG-31K on the threat map ──
    if (getSnapshot) {
      let snapshot = null;
      try {
        snapshot = await getSnapshot();
      } catch (err) {
        log.warn?.('[event-watcher] snapshot failed:', err?.message ?? err);
      }
      if (snapshot) {
        const migs = (snapshot.threats ?? []).filter((th) => th?.id && String(th.type).toLowerCase() === 'mig31k');
        const current = new Set(migs.map((th) => th.id));
        if (!migSeeded) {
          migSeeded = true;
        } else {
          for (const th of migs) {
            if (knownMigIds.has(th.id) || !announceable('mig31k_takeoff', t)) continue;
            judge('mig31k_takeoff', { count: null, sig: `map:${th.id}` }, t);
            announced.push({
              kind: 'mig31k_takeoff',
              category: EVENT_KINDS.mig31k_takeoff.category,
              count: Number.isFinite(th.count) && th.count > 0 ? th.count : null,
              quote: String(th.explanationShort ?? th.title ?? '').trim(),
              channel: 'NEPTUN',
              date: th.confirmedAt ?? th.updatedAt ?? null,
              wave: false,
            });
          }
        }
        knownMigIds = current;
      }
    }

    for (const event of announced) {
      stats.announced += 1;
      stats.lastEventAt = t;
      try {
        await notify(event);
      } catch (err) {
        log.error?.(`[event-watcher] notify failed for ${event.kind}:`, err?.message ?? err);
      }
    }

    return { skipped: messages ? null : 'fetch-failed', announced };
  }

  async function tick() {
    if (ticking) return { skipped: 'busy', announced: [] };
    ticking = true;
    try {
      return await runTick();
    } finally {
      ticking = false;
    }
  }

  return {
    tick,
    stats: () => ({
      ...stats,
      startedAt,
      channels: [...heard].map(([channel, lastPostAt]) => ({ channel, lastPostAt })),
    }),
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((err) => log.error?.('[event-watcher] tick failed:', err?.message ?? err));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
