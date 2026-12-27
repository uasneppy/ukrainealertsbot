/**
 * Watches for nationwide threat events and announces each once.
 *
 * Two sources feed it:
 *   • the posts of a few public channels — the Air Force and monitoring
 *     channels say "зліт стратегічної авіації", "носії Калібрів у морі",
 *     "пуск 30 шахедів"; eventDetector turns those into kinds;
 *   • the live snapshot, for what Kontur says structurally: drone launches and
 *     ballistic alerts (`facts`), and a `mig31k` entry, which is a MiG-31K in
 *     the air.
 *
 * The ballistic kinds are not announced when there is an attack to hand them
 * to (`onBallistic`): it tells each chat in one message of its own.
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
 *  4. A failed poll is a skipped tick, never a guess, and a list that is
 *     missing from the snapshot proves nothing gone.
 *  5. An attack is followed through. Preparation, take-off, readiness, launch
 *     and missiles in our airspace are separate kinds, so an earlier stage
 *     never swallows a later one. Once missiles are flying, a channel posts
 *     every turn they take: the first word of a weapon goes to everyone, each
 *     later one only to the chats whose own region it names (`scope`).
 *  6. A stand-down ends what it names. It is said when the official channel
 *     says it, or when no channel that raised the threat in the last half hour
 *     still stands by it — and it makes the next threat news again. It ends
 *     only what is older than it: posts read after an outage can bring a
 *     stand-down in after a warning that was written later.
 */

import {
  detectEvents, leadingEvents, quoteMessage, normalizeText, mentionsSubject, namesWeapon, EVENT_KINDS, CLOSES,
} from './eventDetector.js';
import { mentionedRegions, targetRegions } from './regionMentions.js';
import { announcedCount } from './ballisticAttack.js';
import { canonicalChannel, chooseChannels, DEFAULT_CHANNELS } from '../sources/channelFeed.js';

/** Channels whose messages may trigger a nationwide event. */
export const DEFAULT_EVENT_CHANNELS = DEFAULT_CHANNELS;
/** A ballistic missile is minutes away from its launch post. */
export const DEFAULT_EVENT_POLL_MS = 10_000;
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

/** What the ballistic attack hears, when there is one. */
const ATTACK_KINDS = new Set([
  'ballistic_threat', 'ballistic_launch', 'zircon_threat', 'zircon_launch', 'kinzhal_launch', 'ballistic_over',
]);

/** Where each kind of fact is listed; a MiG-31K is listed with the alerts. */
const FACT_ENDPOINTS = { uav_launch: 'drone-launches', ballistic_threat: 'ballistic-alerts' };
const MIG_ENDPOINT = 'ballistic-alerts';
const FACT_FORGET_MS = 60 * 60_000;

// A short list on purpose: a direction read out of any «з …» would sooner or
// later be an invented one.
const ORIGINS = [
  ['Брянськ', 'брянськ|брянська'],
  ['Курськ', 'курськ|курська'],
  ['Бєлгород', 'бєлгород|бєлгорода|бєлгороду'],
  ['Воронеж', 'воронеж|воронежа|воронежу'],
  ['Крим', 'крим|криму'],
  ['Ростов', 'ростов|ростова|ростову'],
  ['Таганрог', 'таганрог|таганрога|таганрогу'],
];
const ORIGIN_RE = new RegExp(
  `(?<!\\p{L})(?:з боку|з району|зі|з|із|від)\\s+(?:${ORIGINS.map(([, forms]) => `(${forms})`).join('|')})(?![\\p{L}'])`,
  'u',
);

/** Where a post says it comes from, in the nominative, or null. */
function originOf(text) {
  const match = ORIGIN_RE.exec(normalizeText(text));
  return match ? ORIGINS[match.slice(1).findIndex(Boolean)][0] : null;
}

/** A message older than this on a poll (after an outage) is history, not news. */
export const DEFAULT_MAX_MESSAGE_AGE_MS = 15 * 60 * 1000;

/**
 * @param {object}   options
 * @param {(post: object) => void} [options.onBallistic]  takes the ballistic
 *   kinds, `{ kind, count, regions, origin, channel, at }`, instead of `notify`
 * @param {() => boolean} [options.ballisticRunning]  whether an attack is going on
 */
export function createEventWatcher({
  fetchMessages,
  getSnapshot = null,
  notify,
  onBallistic = null,
  ballisticRunning = () => false,
  onMessages = null,     // (messages) => void — every fetched post, any channel; feeds the night log
  hasAudience = () => true,
  channels = DEFAULT_EVENT_CHANNELS,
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

  const chosen = chooseChannels([].concat(channels));
  if (chosen.ignored.length) {
    log.warn?.(`[event-watcher] not channel handles: ${chosen.ignored.join(', ')}; trusting ${chosen.channels.join(', ')}`);
  }
  const trusted = new Set(chosen.channels);

  const seenMessages = new Map(); // key → seen-at (pruned by age)
  // kind → { announcedAt, lastSeenAt, count, regions, sigs } — the event as
  // last announced, and everything the channels have said about it since.
  const waves = new Map();
  // Posts that carry a clock time of their own («від 09:10 очікуємо…») → when
  // read. Seen again hours later, such a post is a repost: its time is over.
  const dated = new Map();
  // stand-down kind → { told, newsAt: when the newest warning of it was
  // written, voices: channel → last warned at, withdrawn: channels that called
  // it off while others had not }.
  const open = new Map();
  // Kinds a stand-down ended: the next one is news even inside the per-chat
  // repeat window, which knows nothing about stand-downs.
  const rearmed = new Set();
  const official = new Set(officialChannels.map(canonicalChannel));
  // kind → the latest event of that kind in AIRBORNE_MS, for recent().
  const airborne = new Map();
  let knownMigIds = new Set();
  let seeded = false;
  let migSeeded = false;
  // id → { kind, at: last listed }, and the endpoints whose first answer was taken.
  const knownFacts = new Map();
  const factsRead = new Set();
  // One reading of the snapshot at a time, in the order they were asked for.
  let factsQueue = Promise.resolve();
  let timer = null;
  let ticking = false;
  // When each trusted channel was last heard. A channel the feed stopped
  // carrying, or renamed, looks exactly like a quiet night; /status shows it.
  const heard = new Map(chosen.channels.map((name) => [name, 0]));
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
  function assertThreat(over, channel, written, t) {
    let entry = open.get(over);
    if (!entry) open.set(over, (entry = { told: false, newsAt: 0, voices: new Map(), withdrawn: new Set() }));
    entry.newsAt = Math.max(entry.newsAt, written);
    entry.voices.set(channel, t);
    if (!entry.withdrawn.has(channel)) return false;
    entry.withdrawn.clear(); // the others that called it off are not news on top
    return true;
  }

  /** What a stand-down ended is over: not in the air, and news the next time. */
  function close(over) {
    open.delete(over);
    for (const kind of CLOSES[over]) airborne.delete(kind);
    for (const kind of CLOSES[over]) if (waves.delete(kind)) rearmed.add(kind);
  }

  /**
   * @returns the entry it ended; 'stale' when the threat has been raised since it
   *   was written; false when another channel still stands by the threat; null
   *   when there was nothing open to end
   */
  function standDown(over, channel, written, t) {
    const entry = open.get(over);
    if (!entry) return null;
    entry.voices.delete(channel);
    // `airborne` stays as it is: a later post that only restates a take-off
    // does not refresh it, so an older entry may be all that shows the newer one.
    if (written < entry.newsAt) return 'stale';
    for (const [c, at] of entry.voices) if (t - at >= assertionMs) entry.voices.delete(c);
    if (entry.voices.size && !official.has(channel)) {
      entry.withdrawn.add(channel);
      return false;
    }
    close(over);
    return entry;
  }

  function attackRunning() {
    try {
      return ballisticRunning() === true;
    } catch (err) {
      log.warn?.('[event-watcher] ballisticRunning failed:', err?.message ?? err);
      return false;
    }
  }

  /** The attack is not waited for, and its failure costs nothing else. */
  function handOn(post) {
    const failed = (err) => log.error?.(`[event-watcher] onBallistic failed for ${post.kind}:`, err?.message ?? err);
    try {
      onBallistic(post)?.catch?.(failed);
    } catch (err) {
      failed(err);
    }
  }

  /**
   * A post's ballistic event, to the attack. No `judge` here: the windows are
   * about messages, and the attack has to hear every post once.
   */
  function hearBallistic({ kind, sentence }, m, t) {
    if (CLOSES[kind]) {
      const ended = standDown(kind, m.channel, writtenAt(m, t), t);
      // The official channel needs nobody's agreement; anyone may end what only
      // Kontur saw, which no channel stands by. A stale one from anyone else can
      // end nothing there either, and would still call off the posts written
      // before it that are yet to be read.
      const forAttack = ended === null ? attackRunning() : Boolean(ended) && ended !== 'stale';
      if (!forAttack && !official.has(m.channel)) return;
      // A stale one closes nothing here; the attack judges it by its own data.
      if (ended !== 'stale') close(kind);
    } else if (CLOSED_BY[kind] === 'ballistic_over') {
      assertThreat(CLOSED_BY[kind], m.channel, writtenAt(m, t), t);
    }
    const regions = [...regionsOf(kind, m.text)];
    if (!CLOSES[kind]) {
      noteAirborne({ kind, quote: quoteMessage(sentence ? sentence : m.text), channel: m.channel, date: m.date ?? null, regions }, t);
    }
    handOn({
      kind,
      count: announcedCount(m.text),
      regions,
      origin: originOf(m.text),
      channel: m.channel,
      at: writtenAt(m, t),
    });
  }

  /** When a post was written; when it was read, for one that carries no date. */
  function writtenAt(m, t) {
    const at = Date.parse(m.date ?? '');
    return Number.isFinite(at) ? at : t;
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
    // Nobody was warned (muted feed, or a threat from before the bot knew):
    // an all-clear out of nowhere only puzzles.
    if (CLOSES[kind]) {
      return standDown(kind, m.channel, writtenAt(m, t), t)?.told ? { wave: true, scope: 'all' } : null;
    }
    const over = CLOSED_BY[kind];
    const reopened = over ? assertThreat(over, m.channel, writtenAt(m, t), t) : false;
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
    // Null until the channels were read: an empty list would pass for «read,
    // nothing there», and the next start would announce the whole feed.
    seen: seeded ? Object.fromEntries(seenMessages) : null,
    waves: Object.fromEntries([...waves].map(([kind, w]) => [kind, { ...w, regions: [...w.regions], sigs: Object.fromEntries(w.sigs) }])),
    open: Object.fromEntries([...open].map(([over, e]) => [over, {
      told: e.told, newsAt: e.newsAt, voices: Object.fromEntries(e.voices), withdrawn: [...e.withdrawn],
    }])),
    rearmed: [...rearmed],
    dated: Object.fromEntries(dated),
    migs: migSeeded ? [...knownMigIds] : null,
    facts: Object.fromEntries(knownFacts),
    factsRead: [...factsRead],
  });

  const timesIn = (obj) => Object.entries(obj && typeof obj === 'object' ? obj : {}).filter(([, at]) => Number.isFinite(at));
  const list = (value) => (Array.isArray(value) ? value.map(String) : []);

  /** Takes over the saved state. Anything malformed in it is left out. */
  function restore() {
    const saved = typeof initialState === 'function' ? initialState() : initialState;
    if (!saved || typeof saved !== 'object') return;
    if (saved.seen && typeof saved.seen === 'object') {
      for (const [key, at] of timesIn(saved.seen)) seenMessages.set(key, at);
      seeded = true;
    }
    for (const [id, fact] of Object.entries(saved.facts ?? {})) {
      if (FACT_ENDPOINTS[fact?.kind] && Number.isFinite(fact.at)) knownFacts.set(id, { kind: fact.kind, at: fact.at });
    }
    for (const endpoint of list(saved.factsRead)) factsRead.add(endpoint);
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
      if (!CLOSES[over] || !e) continue;
      const voices = new Map(timesIn(e.voices));
      // Written before the news was timed: a warning is read no earlier than it
      // was written, so the latest reading errs towards keeping it open.
      const newsAt = Number.isFinite(e.newsAt) ? e.newsAt : Math.max(0, ...voices.values());
      open.set(over, { told: e.told === true, newsAt, voices, withdrawn: new Set(list(e.withdrawn)) });
    }
    for (const [key, at] of timesIn(saved.dated)) dated.set(key, at);
    for (const kind of list(saved.rearmed)) if (EVENT_KINDS[kind]) rearmed.add(kind);
    if (Array.isArray(saved.migs)) {
      knownMigIds = new Set(saved.migs);
      migSeeded = true;
    }
  }
  let restored = false;

  function ensureRestored() {
    if (restored) return;
    restored = true;
    try {
      restore();
    } catch (err) {
      log.warn?.('[event-watcher] saved state not usable:', err?.message ?? err);
    }
  }

  // ── What the snapshot says ──
  const konturEvent = (kind, { quote, count = null, date, wave }, t) => {
    const postedAt = Date.parse(date ?? '');
    return {
      kind,
      category: EVENT_KINDS[kind].category,
      count,
      quote,
      channel: 'КОНТУР',
      date: date ?? null,
      wave,
      scope: 'all',
      regions: [],
      ...(Number.isFinite(postedAt) ? { ageMs: Math.max(0, t - postedAt) } : {}),
    };
  };

  /** The facts not handed on before; an endpoint's first answer is only noted. */
  function newFacts(snapshot, missing, t) {
    const fresh = [];
    let changed = false;
    if (!Array.isArray(snapshot.facts)) return { fresh, changed };
    // A fact's age is measured by Kontur's clock, which wrote its time.
    const feedNow = t - (Number.isFinite(snapshot.skewMs) ? snapshot.skewMs : 0);
    for (const [kind, endpoint] of Object.entries(FACT_ENDPOINTS)) {
      if (missing.has(endpoint)) continue;
      const first = !factsRead.has(endpoint);
      factsRead.add(endpoint);
      changed ||= first;
      for (const fact of snapshot.facts) {
        if (fact?.kind !== kind || !fact.id) continue;
        const known = knownFacts.has(fact.id);
        knownFacts.set(fact.id, { kind, at: t });
        if (known) continue;
        changed = true;
        const age = feedNow - Date.parse(fact.at);
        if (!first && !(age > maxMessageAgeMs)) fresh.push(fact);
      }
    }
    for (const [id, { kind, at }] of knownFacts) {
      if (t - at >= FACT_FORGET_MS && !missing.has(FACT_ENDPOINTS[kind])) {
        knownFacts.delete(id);
        changed = true;
      }
    }
    return { fresh, changed };
  }

  /** One drone-launch event for all the launches of one reading. */
  function droneLaunches(facts, t) {
    if (!facts.length) return [];
    // Null for a site, or the batch, as soon as one launch in it states no
    // number: a sum of the others would read as the whole.
    const add = (sum, count) => (sum === null || !count ? null : sum + count);
    const sites = new Map();
    let total = 0;
    let stated = 0;
    for (const { place, count } of facts) {
      sites.set(place, add(sites.has(place) ? sites.get(place) : 0, count));
      total = add(total, count);
      stated += count ?? 0;
    }
    // At least this many are up, which is what tells a grown wave from a repeat.
    const verdict = judge('uav_launch', { count: stated || null, sig: `kontur:${facts.map((f) => f.id).join()}` }, t);
    if (!verdict) return [];
    const quote = [...sites].filter(([place]) => place).map(([place, n]) => (n ? `${place} ×${n}` : place)).join(', ');
    const date = facts.map((f) => f.at).sort().at(-1);
    return [konturEvent('uav_launch', { quote, count: total, date, wave: verdict.wave }, t)];
  }

  /**
   * Kontur's place is where the threat was detected: an origin, never a region
   * at risk.
   */
  function ballisticAlerts(facts, t) {
    if (!facts.length) return [];
    if (onBallistic) {
      for (const fact of facts) {
        const at = Date.parse(fact.at);
        handOn({
          kind: 'ballistic_threat',
          count: fact.count ?? null,
          regions: [],
          origin: fact.place || null,
          channel: 'КОНТУР',
          at: Number.isFinite(at) ? at : t,
        });
      }
      return [];
    }
    const verdict = judge('ballistic_threat', { sig: `kontur:${facts.map((f) => f.id).join()}` }, t);
    if (!verdict) return [];
    markTold(CLOSED_BY.ballistic_threat);
    const places = [...new Set(facts.map((f) => f.place).filter(Boolean))];
    const quote = places.length ? `Загроза з боку: ${places.join(', ')}` : '';
    return [konturEvent('ballistic_threat', { quote, date: facts[0].at, wave: verdict.wave }, t)];
  }

  /**
   * Something Kontur alone raised was told, so a stand-down has something to
   * end. Kontur is no voice in it: it never calls anything off, and must not
   * keep a channel from doing so.
   */
  function markTold(over) {
    const entry = open.get(over);
    if (entry) entry.told = true;
    else open.set(over, { told: true, newsAt: 0, voices: new Map(), withdrawn: new Set() });
  }

  function migTakeoffs(snapshot, missing, t) {
    const events = [];
    if (missing.has(MIG_ENDPOINT)) return { events, changed: false };
    const migs = (snapshot.threats ?? []).filter((th) => th?.id && String(th.type).toLowerCase() === 'mig31k');
    const current = new Set(migs.map((th) => th.id));
    if (!migSeeded) {
      migSeeded = true;
    } else {
      for (const th of migs) {
        if (knownMigIds.has(th.id)) continue;
        const date = th.confirmedAt ?? th.updatedAt ?? null;
        const tookOff = writtenAt({ date }, t);
        // A second aircraft inside the window is not told again, and is newer
        // than a stand-down written before it all the same.
        const already = open.get(CLOSED_BY.mig31k_takeoff);
        if (already) already.newsAt = Math.max(already.newsAt, tookOff);
        if (!announceable('mig31k_takeoff', t)) continue;
        const { wave } = judge('mig31k_takeoff', { count: null, sig: `map:${th.id}` }, t);
        markTold(CLOSED_BY.mig31k_takeoff);
        const entry = open.get(CLOSED_BY.mig31k_takeoff);
        entry.newsAt = Math.max(entry.newsAt, tookOff);
        const said = String(th.explanationShort ?? th.title ?? '').trim();
        noteAirborne({
          kind: 'mig31k_takeoff',
          quote: said || EVENT_KINDS.mig31k_takeoff.title,
          channel: 'КОНТУР',
          date,
          regions: [],
        }, t);
        events.push(konturEvent('mig31k_takeoff', {
          quote: said,
          count: Number.isFinite(th.count) && th.count > 0 ? th.count : null,
          date,
          wave,
        }, t));
      }
    }
    const changed = current.size !== knownMigIds.size || [...current].some((id) => !knownMigIds.has(id));
    knownMigIds = current;
    return { events, changed };
  }

  /** Reads the snapshot and decides; nothing is sent from here. */
  async function readSnapshot() {
    let snapshot = null;
    try {
      snapshot = await getSnapshot();
    } catch (err) {
      log.warn?.('[event-watcher] snapshot failed:', err?.message ?? err);
    }
    if (!snapshot) return { events: [], changed: false };
    // From here to the end without waiting, so that a channel poll going on
    // beside this one never sees the state half changed.
    ensureRestored();
    const t = now();
    const missing = new Set(snapshot.missing ?? []);
    const { fresh, changed } = newFacts(snapshot, missing, t);
    const mig = migTakeoffs(snapshot, missing, t);
    return {
      events: [
        ...droneLaunches(fresh.filter((f) => f.kind === 'uav_launch'), t),
        ...ballisticAlerts(fresh.filter((f) => f.kind === 'ballistic_threat'), t),
        ...mig.events,
      ],
      changed: changed || mig.changed,
    };
  }

  function takeSnapshot() {
    if (!getSnapshot) return Promise.resolve({ events: [], changed: false });
    const reading = factsQueue.then(readSnapshot);
    factsQueue = reading.catch(() => {});
    return reading;
  }

  async function publish(events) {
    for (const event of events) {
      stats.announced += 1;
      stats.lastEventAt = now();
      try {
        await notify(event);
      } catch (err) {
        log.error?.(`[event-watcher] notify failed for ${event.kind}:`, err?.message ?? err);
      }
    }
  }

  function save() {
    if (!onState) return;
    try {
      onState(plainState());
    } catch (err) {
      log.error?.('[event-watcher] state not saved:', err?.message ?? err);
    }
  }

  async function runTick() {
    // Nobody to tell → nothing to fetch. Seeding is deferred too, so the first
    // subscriber's first tick seeds rather than replays the feed to them.
    if (!hasAudience()) return { skipped: 'no-subscribers', announced: [] };

    const t = now();
    stats.lastPollAt = t;
    const announced = [];
    let changed = false;
    ensureRestored();

    // ── Channel feed ──
    let messages;
    try {
      messages = (await fetchMessages()).map((m) => {
        const handle = canonicalChannel(m.channel);
        return handle && handle !== m.channel ? { ...m, channel: handle } : m;
      });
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
        if (!trusted.has(m.channel)) return false;
        if (at > heard.get(m.channel)) heard.set(m.channel, at);
        return !Number.isFinite(at) || t - at <= maxMessageAgeMs;
      });
      // Oldest first, so a take-off is announced before the launch that followed it.
      fresh.sort((a, b) => Date.parse(a.date ?? 0) - Date.parse(b.date ?? 0));

      const unseen = fresh.filter((m) => !seenMessages.has(messageKey(m)));
      changed = unseen.length > 0 || !seeded;
      // All posts of one poll are read side by side — a reader that asks
      // a model must not make the third post wait for the first two — and
      // then judged in feed order. Whatever was in the feed before the first
      // poll of all is not news.
      const verdicts = seeded ? await Promise.all(unseen.map(read)) : null;
      // Noted only once read: a state saved while the reader is still at work
      // must not call these posts done.
      for (const m of fresh) seenMessages.set(messageKey(m), t);
      for (const [key, at] of seenMessages) if (t - at > maxMessageAgeMs * 2) seenMessages.delete(key);

      if (!verdicts) {
        seeded = true;
      } else {
        for (const [i, m] of unseen.entries()) {
          if (verdicts[i].length && isRepost(m, t)) continue;
          for (const event of leadingEvents(verdicts[i])) {
            const { kind, sentence } = event;
            if (!EVENT_KINDS[kind]) continue;
            const attack = Boolean(onBallistic) && ATTACK_KINDS.has(kind);
            if (attack) {
              hearBallistic(event, m, t);
              // A «Кинджал» is announced too, for the chats the attack leaves out.
              if (kind !== 'kinzhal_launch') continue;
            }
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
              ...(attack ? { attack: true } : {}),
              ...(event.track ? { track: true } : {}),
              ...(event.note ? { note: quoteMessage(event.note) } : {}),
              ...(Number.isFinite(postedAt) ? { ageMs: Math.max(0, t - postedAt) } : {}),
            });
          }
        }
      }
    }

    // Before the snapshot is read: a launch must not wait for it.
    await publish(announced);

    const facts = await takeSnapshot();
    await publish(facts.events);
    if (changed || facts.changed) save();

    return { skipped: messages ? null : 'fetch-failed', announced: [...announced, ...facts.events] };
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

  /** The snapshot alone, for whenever it changes: no channel is fetched. */
  async function tickFacts() {
    if (!hasAudience()) return;
    const { events, changed } = await takeSnapshot();
    await publish(events);
    if (changed) save();
  }

  return {
    tick,
    tickFacts,
    /**
     * What the channels last reported in the air, newest first, one per kind,
     * without what has landed or been called off since.
     * @returns {Array<{ kind, quote, channel, date, regions, at }>}
     */
    recent: () => [...airborne.values()]
      .filter((event) => now() - event.at < AIRBORNE_MS[event.kind])
      .sort((a, b) => b.at - a.at),
    stats() {
      return { ...stats, startedAt, channels: [...heard].map(([channel, lastPostAt]) => ({ channel, lastPostAt })) };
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
