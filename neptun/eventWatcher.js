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
 *  1. The first poll of a new installation only seeds. After a restart the
 *     saved state says which posts were already read (see eventState.js), so
 *     what arrived while the bot was down is still announced, with its age,
 *     and nothing is said twice.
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
 *  5. An attack is followed through. Preparation, take-off, readiness, launch
 *     and missiles in our airspace are separate kinds, so an earlier stage
 *     never swallows a later one. Once missiles are flying, a channel posts
 *     every turn they take: the first word of a weapon goes to everyone, each
 *     later one only to the chats whose own region it names (`scope`).
 *  6. A stand-down ends what it names. It is said when the official channel
 *     says it, or when no channel that raised the threat in the last half hour
 *     still stands by it — and it makes the next threat news again.
 */

import {
  detectEvents, leadingEvents, quoteMessage, normalizeText, mentionsSubject, namesWeapon, EVENT_KINDS, CLOSES,
} from './eventDetector.js';
import { mentionedRegions, targetRegions } from './regionMentions.js';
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
const LAUNCH_KINDS = new Set([
  'ballistic_launch', 'cruise_launch', 'kalibr_launch', 'kinzhal_launch', 'uav_launch', 'kh22_launch', 'zircon_launch',
]);
/** Preparation is hours ahead, and the channels come back to it all evening. */
export const DEFAULT_PREPARE_COOLDOWN_MS = 3 * 60 * 60 * 1000;
/**
 * «Крилаті ракети в повітряному просторі» lasts as long as the posts about it
 * do, so its window runs from the last mention, not from the announcement.
 */
const ONGOING_KINDS = new Set(['cruise_inbound']);
const CLOCK_TIME_RE = /(?<!\d)\d{1,2}:\d{2}(?!\d)/u;
const REPOST_WINDOW_MS = 12 * 60 * 60 * 1000;

/** Over within minutes of the launch, so the same words later mean another one. */
const SHORT_FLIGHT_KINDS = new Set(['ballistic_launch', 'zircon_launch', 'kinzhal_launch', 'kh22_launch']);

/** Goes only to the chats of the city it names, first word or not. */
const REGIONAL_KINDS = new Set(['missile_local']);
/**
 * A stage that has been overtaken: «загроза балістики триває» after the launch
 * is not a new threat.
 */
const OVERTAKES = {
  strategic_takeoff: ['strike_prepare'],
  cruise_launch: ['strike_prepare', 'cruise_threat'],
  ballistic_launch: ['ballistic_threat'],
  zircon_launch: ['zircon_threat'],
};
/** kind → the stand-down that would end it. */
const CLOSED_BY = Object.fromEntries(Object.entries(CLOSES).flatMap(([over, kinds]) => kinds.map((k) => [k, over])));
/** The Air Force's own channel: its stand-down needs nobody's agreement. */
export const DEFAULT_OFFICIAL_CHANNELS = ['@kpszsu'];
/**
 * How long a channel's warning speaks for it. Some never post a stand-down at
 * all, and one of those must not keep everyone else's from being told.
 */
export const DEFAULT_ASSERTION_MS = 30 * 60 * 1000;

const MIN_MS = 60_000;
/**
 * How long a report says something about what is in the air now, for whoever
 * asks (`recent()`). A ballistic missile lands within ten minutes of its
 * launch; a cruise missile can be up for an hour or two. Kinds not listed are
 * not missiles in the air.
 */
const AIRBORNE_MS = {
  strategic_takeoff: 90 * MIN_MS,
  mig31k_takeoff: 60 * MIN_MS,
  cruise_launch: 60 * MIN_MS,
  kalibr_launch: 60 * MIN_MS,
  cruise_inbound: 30 * MIN_MS,
  missile_local: 10 * MIN_MS,
  kh22_launch: 15 * MIN_MS,
  kinzhal_launch: 15 * MIN_MS,
  ballistic_launch: 10 * MIN_MS,
  zircon_launch: 10 * MIN_MS,
};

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
  prepareCooldownMs = DEFAULT_PREPARE_COOLDOWN_MS,
  waveGapMs = DEFAULT_WAVE_GAP_MS,
  countRepeatMs = DEFAULT_COUNT_REPEAT_MS,
  intervalMs = DEFAULT_EVENT_POLL_MS,
  maxMessageAgeMs = DEFAULT_MAX_MESSAGE_AGE_MS,
  officialChannels = DEFAULT_OFFICIAL_CHANNELS,
  assertionMs = DEFAULT_ASSERTION_MS,
  // () => what onState last received, read at the first poll (the file is
  // still being loaded when the watcher is made). Null: a new installation.
  initialState = null,
  onState = null,        // (plain object) => void, after a poll that changed it
  detect = detectEvents,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof fetchMessages !== 'function') throw new Error('fetchMessages is required');
  if (typeof notify !== 'function') throw new Error('notify is required');

  const allowAll = channels === 'all' || (Array.isArray(channels) && channels.includes('all'));
  // Resolved anew on every poll: a title only NEPTUN's directory knows becomes
  // a handle once that is read, and the posts change their name with it. Fixed
  // at the start, the list went deaf to that channel minutes later.
  const channelNames = (Array.isArray(channels) ? channels : []).filter((c) => c !== 'all' && directory.canonical(c));
  const trusted = () => new Set(channelNames.map(directory.canonical));

  const seenMessages = new Map(); // key → seen-at (pruned by age)
  // kind → { announcedAt, lastSeenAt, count, regions, sigs } — the event as
  // last announced, and everything the channels have said about it since.
  const waves = new Map();
  // Posts that carry a clock time of their own («від 09:10 очікуємо…») → when
  // read. Seen again hours later, such a post is a repost: its time is over.
  const dated = new Map();
  // stand-down kind → { told, voices: channel → last warned at, withdrawn:
  // channels that called it off while others had not }.
  const open = new Map();
  // Kinds a stand-down ended: the next one is news even inside the per-chat
  // repeat window, which knows nothing about stand-downs.
  const rearmed = new Set();
  const official = new Set(officialChannels.map(directory.canonical));
  // kind → the latest event of that kind in AIRBORNE_MS, for recent().
  const airborne = new Map();
  let knownMigIds = new Set();
  let seeded = false;
  let migSeeded = false;
  let timer = null;
  let ticking = false;
  // When each trusted channel was last heard. A channel the feed stopped
  // carrying, or renamed, looks exactly like a quiet night; /status shows it.
  const heard = new Map(channelNames.map((name) => [name, 0]));
  const startedAt = now();
  const stats = { lastPollAt: 0, lastOkAt: 0, lastEventAt: 0, announced: 0, lastError: null };

  const messageKey = (m) => `${m.channel}|${m.date ?? ''}|${String(m.text).slice(0, 200)}`;
  const cooldownFor = (kind) => {
    if (kind === 'uav_launch') return uavCooldownMs;
    return kind === 'strike_prepare' ? prepareCooldownMs : cooldownMs;
  };
  const expired = (kind, wave, t) =>
    t - (ONGOING_KINDS.has(kind) ? wave.lastSeenAt : wave.announcedAt) >= cooldownFor(kind);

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
    const wave = waves.get(kind);
    return !wave || expired(kind, wave, t);
  }

  /**
   * Where this kind of missile is, by the lines of the post that are about it.
   * A line that names no weapon goes on about the one above it («Далі
   * Кам'янський район»), or about the first one named after it.
   */
  function regionsOf(kind, text) {
    let mine = true;
    const lines = String(text).split('\n').filter((line) => {
      if (mentionsSubject(kind, line)) mine = true;
      else if (namesWeapon(line)) mine = false;
      return mine;
    });
    const keys = targetRegions(lines.join('\n'));
    return keys.size ? keys : targetRegions(text);
  }

  /**
   * The same words again. A «спуск балістики!» twenty minutes after the last is
   * another missile, whatever it copies; one flight takes minutes. Cruise
   * missiles fly for hours, and there the same post is a reminder.
   */
  function isRepeat(kind, prev, sig, channel, track, t) {
    const said = prev.sigs.get(sig);
    if (!said) return false;
    if (!track && !SHORT_FLIGHT_KINDS.has(kind)) return true;
    return t - said.at < (said.channel === channel ? waveGapMs : maxMessageAgeMs);
  }

  /**
   * Decides whether a detected event is news, and records it either way.
   * @returns {null | { wave: boolean, scope: 'all' | 'regions' }} null when it
   *   repeats what was announced
   */
  function judge(kind, { count = null, regions = new Set(), sig = '', channel = '', track = false, reopened = false }, t) {
    if (REGIONAL_KINDS.has(kind)) return { wave: false, scope: 'regions' };
    const prev = waves.get(kind);
    if (!prev || expired(kind, prev, t)) {
      waves.set(kind, { announcedAt: t, lastSeenAt: t, count, regions: new Set(regions), sigs: new Map([[sig, { at: t, channel }]]) });
      return { wave: rearmed.delete(kind), scope: 'all' };
    }

    const repeat = isRepeat(kind, prev, sig, channel, track, t);
    const launch = LAUNCH_KINDS.has(kind);
    const newDirection = launch && [...regions].some((r) => !prev.regions.has(r));
    const moreCount =
      count != null &&
      (prev.count != null ? count > prev.count : kind === 'uav_launch') &&
      t - prev.announcedAt >= countRepeatMs;
    const afterQuiet = launch && t - prev.lastSeenAt >= waveGapMs;
    const news = reopened || (!repeat && !track && (newDirection || moreCount || afterQuiet));

    prev.lastSeenAt = t;
    if (!repeat) prev.sigs.set(sig, { at: t, channel });
    for (const r of regions) prev.regions.add(r);
    if (track) return repeat ? null : { wave: false, scope: 'regions' };
    if (count != null && (prev.count == null || count > prev.count)) prev.count = count;
    if (!news) return null;
    prev.announcedAt = t;
    return { wave: true, scope: 'all' };
  }

  /**
   * A channel warned of something that can be called off.
   * @returns {boolean} true when this channel had called it off and now warns
   *   again, while others never did — news, though the window is still open
   */
  function assertThreat(over, channel, t) {
    let entry = open.get(over);
    if (!entry) open.set(over, (entry = { told: false, voices: new Map(), withdrawn: new Set() }));
    entry.voices.set(channel, t);
    if (!entry.withdrawn.has(channel)) return false;
    entry.withdrawn.clear(); // the others that called it off are not news on top
    return true;
  }

  /** @returns {boolean} true when the stand-down is to be told now */
  function standDown(over, channel, t) {
    const entry = open.get(over);
    if (!entry) return false;
    entry.voices.delete(channel);
    for (const [c, at] of entry.voices) if (t - at >= assertionMs) entry.voices.delete(c);
    if (entry.voices.size && !official.has(channel)) {
      entry.withdrawn.add(channel);
      return false;
    }
    open.delete(over);
    for (const kind of CLOSES[over]) airborne.delete(kind);
    for (const kind of CLOSES[over]) if (waves.delete(kind)) rearmed.add(kind);
    // Nobody was warned (muted feed, or a threat from before the bot knew):
    // an all-clear out of nowhere only puzzles.
    return entry.told;
  }

  function noteAirborne(event, t) {
    if (!AIRBORNE_MS[event.kind]) return;
    const postedAt = Date.parse(event.date ?? '');
    airborne.set(event.kind, { ...event, at: Number.isFinite(postedAt) ? postedAt : t });
  }

  /** True when this very post, with its own clock time in it, was read before. */
  function isRepost(m, t) {
    if (!CLOCK_TIME_RE.test(m.text)) return false;
    const key = normalizeText(m.text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const known = dated.has(key);
    dated.set(key, t);
    for (const [k, at] of dated) if (t - at >= REPOST_WINDOW_MS) dated.delete(k);
    return known;
  }

  function judgePost(event, m, t) {
    const { kind, count = null, sentence, track = false } = event;
    if (CLOSES[kind]) return standDown(kind, m.channel, t) ? { wave: true, scope: 'all' } : null;
    const over = CLOSED_BY[kind];
    const reopened = over ? assertThreat(over, m.channel, t) : false;
    // «… спуск балістики! 13та» and «… 14та» are two missiles in one sentence's
    // words: while they fall, the post is told by all of it, digits included.
    const sig = track ? normalizeText(m.text) : signature(sentence ?? m.text);
    const verdict = judge(kind, { count, regions: mentionedRegions(m.text), sig, channel: m.channel, track, reopened }, t);
    if (verdict?.scope === 'all') {
      if (over) open.get(over).told = true;
      for (const earlier of OVERTAKES[kind] ?? []) {
        const wave = waves.get(earlier);
        if (wave) Object.assign(wave, { announcedAt: t, lastSeenAt: t });
        else waves.set(earlier, { announcedAt: t, lastSeenAt: t, count: null, regions: new Set(), sigs: new Map() });
      }
    }
    return verdict;
  }

  // ── What survives a restart ──
  const plainState = () => ({
    seen: Object.fromEntries(seenMessages),
    waves: Object.fromEntries([...waves].map(([kind, w]) => [kind, { ...w, regions: [...w.regions], sigs: Object.fromEntries(w.sigs) }])),
    open: Object.fromEntries([...open].map(([over, e]) => [over, {
      told: e.told, voices: Object.fromEntries(e.voices), withdrawn: [...e.withdrawn],
    }])),
    rearmed: [...rearmed],
    dated: Object.fromEntries(dated),
    migs: migSeeded ? [...knownMigIds] : null,
  });

  const timesIn = (obj) => Object.entries(obj && typeof obj === 'object' ? obj : {}).filter(([, at]) => Number.isFinite(at));
  const list = (value) => (Array.isArray(value) ? value.map(String) : []);

  /** Takes over the saved state. Anything malformed in it is left out. */
  function restore() {
    const saved = typeof initialState === 'function' ? initialState() : initialState;
    if (!saved?.seen || typeof saved.seen !== 'object') return;
    for (const [key, at] of timesIn(saved.seen)) seenMessages.set(key, at);
    for (const [kind, w] of Object.entries(saved.waves ?? {})) {
      if (!EVENT_KINDS[kind] || !Number.isFinite(w?.announcedAt) || !Number.isFinite(w?.lastSeenAt)) continue;
      waves.set(kind, {
        announcedAt: w.announcedAt,
        lastSeenAt: w.lastSeenAt,
        count: Number.isFinite(w.count) ? w.count : null,
        regions: new Set(list(w.regions)),
        sigs: new Map(Object.entries(w.sigs ?? {}).filter(([, said]) => Number.isFinite(said?.at))),
      });
    }
    for (const [over, e] of Object.entries(saved.open ?? {})) {
      if (CLOSES[over] && e) open.set(over, { told: e.told === true, voices: new Map(timesIn(e.voices)), withdrawn: new Set(list(e.withdrawn)) });
    }
    for (const [key, at] of timesIn(saved.dated)) dated.set(key, at);
    for (const kind of list(saved.rearmed)) if (EVENT_KINDS[kind]) rearmed.add(kind);
    if (Array.isArray(saved.migs)) {
      knownMigIds = new Set(saved.migs);
      migSeeded = true;
    }
    seeded = true;
  }
  let restored = false;

  async function runTick() {
    // Nobody to tell → nothing to fetch. Seeding is deferred too, so the first
    // subscriber's first tick seeds rather than replays the feed to them.
    if (!hasAudience()) return { skipped: 'no-subscribers', announced: [] };

    const t = now();
    stats.lastPollAt = t;
    const announced = [];
    let changed = false;
    if (!restored) {
      restored = true;
      try {
        restore();
      } catch (err) {
        log.warn?.('[event-watcher] saved state not usable:', err?.message ?? err);
      }
    }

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
      const channelSet = trusted();
      const nameOf = new Map(channelNames.map((name) => [directory.canonical(name), name]));
      const fresh = messages.filter((m) => {
        const at = Date.parse(m.date ?? '');
        const name = nameOf.get(m.channel);
        if (name && at > heard.get(name)) heard.set(name, at);
        if (!allowAll && !channelSet.has(m.channel)) return false;
        return !Number.isFinite(at) || t - at <= maxMessageAgeMs;
      });
      // Oldest first, so a take-off is announced before the launch that followed it.
      fresh.sort((a, b) => Date.parse(a.date ?? 0) - Date.parse(b.date ?? 0));

      const unseen = fresh.filter((m) => !seenMessages.has(messageKey(m)));
      changed = unseen.length > 0 || !seeded;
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
          if (verdicts[i].length && isRepost(m, t)) continue;
          for (const event of leadingEvents(verdicts[i])) {
            const { kind, sentence } = event;
            if (!EVENT_KINDS[kind]) continue;
            const verdict = judgePost(event, m, t);
            if (!verdict) continue;
            const regions = [...regionsOf(kind, m.text)];
            noteAirborne({ kind, quote: quoteMessage(sentence ? sentence : m.text), channel: m.channel, date: m.date ?? null, regions }, t);
            // On its way somewhere nobody here has a name for: there is no one
            // to tell, and telling everyone is the flood this scope prevents.
            if (verdict.scope === 'regions' && !regions.length) continue;
            const postedAt = Date.parse(m.date ?? '');
            announced.push({
              kind,
              category: EVENT_KINDS[kind].category,
              count: event.count ?? null,
              // Quote the sentence that triggered the event, not the whole post:
              // a long message quoted whole was a truncated wall of bullets.
              quote: quoteMessage(sentence ? sentence : m.text),
              channel: m.channel,
              date: m.date ?? null,
              // A follow-up inside the usual window: the watcher vouches it
              // is a new event, so a per-chat "said this recently" filter
              // downstream must not swallow it.
              wave: verdict.wave,
              scope: verdict.scope,
              regions,
              text: m.text,
              ...(event.track ? { track: true } : {}),
              ...(event.note ? { note: quoteMessage(event.note) } : {}),
              ...(Number.isFinite(postedAt) ? { ageMs: Math.max(0, t - postedAt) } : {}),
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
            const { wave } = judge('mig31k_takeoff', { count: null, sig: `map:${th.id}` }, t);
            // The marker is a voice too, so the channels' «відбій» has
            // something to end; it never withdraws by itself.
            assertThreat(CLOSED_BY.mig31k_takeoff, 'neptun', t);
            open.get(CLOSED_BY.mig31k_takeoff).told = true;
            noteAirborne({
              kind: 'mig31k_takeoff',
              quote: String(th.explanationShort ?? th.title ?? '').trim() || EVENT_KINDS.mig31k_takeoff.title,
              channel: 'NEPTUN',
              date: th.confirmedAt ?? th.updatedAt ?? null,
              regions: [],
            }, t);
            announced.push({
              kind: 'mig31k_takeoff',
              category: EVENT_KINDS.mig31k_takeoff.category,
              count: Number.isFinite(th.count) && th.count > 0 ? th.count : null,
              quote: String(th.explanationShort ?? th.title ?? '').trim(),
              channel: 'NEPTUN',
              date: th.confirmedAt ?? th.updatedAt ?? null,
              wave,
              scope: 'all',
              regions: [],
            });
          }
        }
        changed ||= current.size !== knownMigIds.size || [...current].some((id) => !knownMigIds.has(id));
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

    if (onState && changed) {
      try {
        onState(plainState());
      } catch (err) {
        log.error?.('[event-watcher] state not saved:', err?.message ?? err);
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
    /**
     * What the channels last reported in the air, newest first, one per kind,
     * without what has landed or been called off since.
     * @returns {Array<{ kind, quote, channel, date, regions, at }>}
     */
    recent: () => [...airborne.values()]
      .filter((event) => now() - event.at < AIRBORNE_MS[event.kind])
      .sort((a, b) => b.at - a.at),
    stats() {
      // A channel listed both by handle and by title is still one channel.
      const byChannel = new Map();
      for (const [name, at] of heard) {
        const channel = directory.canonical(name);
        byChannel.set(channel, Math.max(at, byChannel.get(channel) ?? 0));
      }
      return { ...stats, startedAt, channels: [...byChannel].map(([channel, lastPostAt]) => ({ channel, lastPostAt })) };
    },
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
