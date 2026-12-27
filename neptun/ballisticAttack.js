/**
 * The one ballistic attack going on. Eight missiles used to be dozens of
 * messages; this is the single record one message per chat is written from. It
 * sends nothing and knows no chats.
 *
 * A stand-down ends only what is older than it: posts are read late after an
 * outage or a restart, and by then a new missile may be flying.
 *
 * Fed by Kontur's targets and by classified posts. Pure: no timers, and the
 * whole state goes through JSON so a restart carries on the same attack.
 */

import { identifyWeapon } from './weapons.js';
import { threatNature } from './threatMeta.js';

/** An id is remembered this long after it was last listed. */
const SEEN_KEEP_MS = 60 * 60_000;
/** A stand-down this late after a quiet end is still about that attack. */
const LATE_STAND_DOWN_MS = 60 * 60_000;

const THREAT_KINDS = new Set(['ballistic_threat', 'zircon_threat']);
const LAUNCH_KINDS = new Set(['ballistic_launch', 'zircon_launch', 'kinzhal_launch']);
const STAND_DOWN = 'ballistic_over';

const ORDINALS = new Map([
  'перша', 'друга', 'третя', 'четверта', 'п\'ята', 'шоста', 'сьома', 'восьма', 'дев\'ята', 'десята',
  'одинадцята', 'дванадцята', 'тринадцята', 'чотирнадцята', 'п\'ятнадцята', 'шістнадцята',
  'сімнадцята', 'вісімнадцята', 'дев\'ятнадцята', 'двадцята',
].map((word, i) => [word, i + 1]));
for (const [word, tens] of [['двадцят', 20], ['тридцят', 30]]) {
  for (let unit = 1; unit <= 9; unit++) ORDINALS.set(`${word}ь ${[...ORDINALS.keys()][unit - 1]}`, tens + unit);
}
ORDINALS.set('тридцята', 30).set('сорокова', 40);

// An ordinal counts a missile only when it is all its part of the sentence
// says: «Друга хвиля», «Восьма година» count something else.
const PART_SPLIT_RE = /[.!?,;:\n()]+|\s[—–-]\s/u;
const EDGES_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const NUMERIC_ORDINAL_RE = /^(\d{1,2})-?(?:ша|га|тя|та|ма)$/u;
// «С-400», «02:30», «5-6»: the lookbehind keeps a piece of those from counting.
// The noun must follow at once, so «О 2 ночі балістика» gives nothing.
const CARDINAL_RE = /(?<![\p{L}\p{N}.,:/-])(\d{1,2})\s*[хx×]?\s*(?=балістик|балістичн)/gu;
// An estimate, a clock time or the far end of a range is not a count.
const NOT_A_COUNT_RE = /(?:(?<!\p{L})(?:о|об|до|близько|понад|приблизно|орієнтовно)|~|\d\s*[—–-])\s*$/u;

/**
 * The number of missiles a post states. It is told to people as missiles, so
 * anything doubtful, two different numbers included, is null.
 *
 * @returns {number|null} 1–40
 */
export function announcedCount(text) {
  const norm = String(text ?? '').normalize('NFC').toLowerCase().replace(/[’ʼ]/gu, '\'');
  const found = new Set();
  for (const part of norm.split(PART_SPLIT_RE)) {
    const word = part.replace(EDGES_RE, '');
    const n = ORDINALS.get(word) ?? Number(NUMERIC_ORDINAL_RE.exec(word)?.[1]);
    if (n) found.add(n);
  }
  for (const match of norm.matchAll(CARDINAL_RE)) {
    if (!NOT_A_COUNT_RE.test(norm.slice(0, match.index))) found.add(Number(match[1]));
  }
  const [n] = found;
  return found.size === 1 && n >= 1 && n <= 40 ? n : null;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const listOf = (v) => (Array.isArray(v) ? v : []);
const copy = (v) => structuredClone(v);

/** A saved attack with whatever is malformed in it left out; null if it is no attack. */
function restoredAttack(saved) {
  if (!isObject(saved) || typeof saved.id !== 'string' || !Number.isFinite(saved.startedAt)) return null;
  const { ended } = saved;
  return {
    id: saved.id,
    startedAt: saved.startedAt,
    step: saved.step === 'threat' ? 'threat' : 'launch',
    // Written before this was kept, an attack still at «threat» had one.
    threatHeard: saved.threatHeard ?? saved.step === 'threat',
    newsAt: Number.isFinite(saved.newsAt) ? saved.newsAt : null,
    kontur: saved.kontur === true,
    origins: listOf(saved.origins).filter((o) => typeof o === 'string'),
    targets: listOf(saved.targets)
      .filter((t) => isObject(t) && typeof t.id === 'string' && Number.isFinite(t.firstAt))
      .map((t) => ({ ...t, count: t.count > 0 ? t.count : 1 })),
    posts: listOf(saved.posts)
      .filter((p) => isObject(p) && Number.isFinite(p.at))
      .map((p) => ({ at: p.at, count: p.count ?? null, regions: listOf(p.regions) })),
    ended: isObject(ended) && Number.isFinite(ended.at)
      ? {
          at: ended.at,
          reason: ended.reason === 'over' ? 'over' : 'quiet',
          channel: ended.channel ?? null,
          ...(Number.isFinite(ended.saidAt) ? { saidAt: ended.saidAt } : {}),
        }
      : null,
  };
}

/** What a target is aimed at; the point stands in when it has no name. */
const aimOf = (threat) => `${threat.areaOnly === true}|${threat.locality || `${threat.lat},${threat.lon}`}`;

/**
 * @param {object} [options]
 * @param {number} [options.gapMs]  quiet time that ends an attack with a launch
 * @param {number} [options.threatMaxMs]  the same for a bare threat, and for any
 *   attack while Kontur cannot say what is still in the air
 * @param {number} [options.threatRepeatMs]  how long after a quiet end «загроза
 *   триває» is still about that attack: it opens one that never got past a
 *   threat again, and says nothing about one that had a launch
 * @param {number} [options.freshMs]  oldest report that is news on a first read
 * @param {object|null} [options.initialState]  what `state()` returned earlier
 * @param {() => number} [options.now]
 */
export function createBallisticAttack({
  gapMs = 600_000,
  threatMaxMs = 3_600_000,
  threatRepeatMs = 1_800_000,
  freshMs = 180_000,
  initialState = null,
  now = () => Date.now(),
} = {}) {
  const saved = isObject(initialState) ? initialState : {};
  let attack = restoredAttack(saved.attack);
  /** When the running attack last had something new or a listed target. */
  let quietSince = Number.isFinite(saved.quietSince) ? saved.quietSince : attack?.startedAt ?? 0;
  // Written before the news was timed: everything it holds is no newer than
  // this, so a stand-down is taken for old rather than for an all-clear.
  if (attack && saved.attack.newsAt === undefined) attack.newsAt = quietSince;
  let serial = Number.isInteger(saved.serial) ? saved.serial : 0;
  /**
   * id → { at: last listed, aim, told: it was in an attack, count: the most of
   * it that attacks have told }
   */
  const seen = new Map(Object.entries(isObject(saved.seen) ? saved.seen : {})
    .filter(([, entry]) => Number.isFinite(entry?.at)));
  /** The own time of the last stand-down that was acted on. */
  let stoodDownAt = Number.isFinite(saved.stoodDownAt) ? saved.stoodDownAt : null;
  // Neither is saved: after a restart nothing is known until the first read.
  let known = false;
  let firstRead = true;

  const running = () => attack !== null && attack.ended === null;

  function start(startedAt, step) {
    serial += 1;
    attack = { id: `${startedAt.toString(36)}-${serial}`, startedAt, step, threatHeard: false, newsAt: null, kontur: false, origins: [], targets: [], posts: [], ended: null };
    quietSince = startedAt;
  }

  function end(t, reason) {
    attack.ended = { at: t, reason, channel: null };
  }

  /**
   * Notes the time of the newest thing a stand-down has to be newer than: a
   * missile that appeared or grew, or what a channel wrote. A missile merely
   * listed again is not news, and Kontur's alert is not noted, as Kontur never
   * calls anything off.
   */
  function noteNews(at) {
    if (attack) attack.newsAt = Math.max(attack.newsAt ?? at, at);
  }

  /** Ends an attack that has been quiet long enough. */
  function expire(t, { authoritative = known, relisted = false } = {}) {
    if (!running()) return;
    if (authoritative && (relisted || attack.targets.some((target) => target.listed))) return;
    const limit = authoritative && attack.step === 'launch' ? gapMs : threatMaxMs;
    if (t - quietSince >= limit) end(t, 'quiet');
  }

  function describe(threat) {
    return {
      weapon: identifyWeapon(threat)?.name ?? null,
      place: threat.locality || threat.region || '',
      lat: threat.lat ?? null,
      lon: threat.lon ?? null,
      area: threat.areaOnly === true,
      region: threat.region ?? null,
      listed: true,
    };
  }

  function update(target, threat, aim, t) {
    const count = (threat.count ?? 1) - (target.base ?? 0);
    // Kept on the target: `seen` forgets an id that stayed away for an hour.
    const moved = target.aim !== aim;
    // The city it now goes to has to hear of it as new.
    if (moved) target.firstAt = t;
    if (moved || count > target.count) {
      target.newAt = t;
      noteNews(t);
    }
    const fields = describe(threat);
    Object.assign(target, fields, { aim, weapon: fields.weapon ?? target.weapon, count: Math.max(count, target.count) });
    quietSince = t;
  }

  function hear(threat, t, cautious, skew) {
    const id = String(threat.id);
    const aim = aimOf(threat);
    const count = threat.count ?? 1;
    const before = seen.get(id);
    const target = running() ? attack.targets.find((one) => one.id === id) : undefined;
    if (target) {
      update(target, threat, aim, t);
      seen.set(id, { at: t, aim, told: true, count: (target.base ?? 0) + target.count });
      return;
    }
    // Kontur's time, moved to our clock, which everything here runs on.
    const reported = Date.parse(threat.updatedAt) + skew;
    const fresh = t - reported <= freshMs;
    const moved = before?.told && before.aim !== aim;
    // Of one told before, only the missiles added since are news; of one never
    // told, all of them, wherever it is aimed.
    const base = before?.told && !moved ? before.count ?? 1 : 0;
    const isNew = before
      ? fresh && (moved || count > base)
      : !cautious || fresh;
    if (!isNew && (before || !running())) {
      // What was told stays as it was, so that a fresher report can still differ from it.
      seen.set(id, before ? { ...before, at: t } : { at: t, aim, told: false, count });
      return;
    }
    if (!running()) start(t, 'launch');
    const firstAt = isNew || !Number.isFinite(reported) ? t : reported;
    attack.step = 'launch';
    attack.targets.push({ id, ...describe(threat), aim, base, count: count - base, firstAt, newAt: firstAt });
    noteNews(firstAt);
    quietSince = t;
    seen.set(id, { at: t, aim, told: true, count });
  }

  return {
    /**
     * The live snapshot's whole list; `known: false` when Kontur's ballistic one
     * is missing. `skewMs` is our clock minus Kontur's, as the snapshot says.
     */
    targets(threats, { known: listKnown, skewMs }, t = now()) {
      const ballistic = listOf(threats)
        .filter((threat) => threat?.id != null && threat.type === 'ballistic' && threatNature(threat) !== 'advisory');
      const ids = new Set(ballistic.map((threat) => String(threat.id)));
      expire(t, { authoritative: listKnown, relisted: running() && attack.targets.some((one) => ids.has(one.id)) });
      const cautious = firstRead || !listKnown;
      known = listKnown;
      firstRead = !listKnown;
      const skew = Number.isFinite(skewMs) ? skewMs : 0;
      for (const threat of ballistic) hear(threat, t, cautious, skew);
      if (!listKnown) return;
      for (const target of running() ? attack.targets : []) {
        if (!ids.has(target.id)) target.listed = false;
      }
      for (const [id, entry] of seen) {
        if (t - entry.at >= SEEN_KEEP_MS) seen.delete(id);
      }
    },

    post(post, t = now()) {
      const { kind, channel = null } = post ?? {};
      const standDown = kind === STAND_DOWN;
      const launch = LAUNCH_KINDS.has(kind);
      if (!standDown && !launch && !THREAT_KINDS.has(kind)) return;
      expire(t);
      const stamp = typeof post.at === 'number' ? post.at : Date.parse(post.at);
      const at = Number.isFinite(stamp) ? Math.min(stamp, t) : t;

      if (standDown) {
        const late = attack?.ended?.reason === 'quiet' && t - attack.ended.at <= LATE_STAND_DOWN_MS;
        if (!running() && !late) return;
        // Whether or not it ends the attack, posts older than it stay called off.
        stoodDownAt = Math.max(stoodDownAt ?? at, at);
        // One written before the attack began calls off an earlier one, and one
        // older than the news leaves what came after it in the air.
        if (at < Math.max(attack.startedAt, attack.newsAt ?? attack.startedAt)) return;
        attack.ended = { at: t, reason: 'over', channel, saidAt: at };
        return;
      }

      // Channels are read in turn: what was written before the all-clear can
      // arrive after it, and is about what was called off.
      if (stoodDownAt !== null && at <= stoodDownAt) return;
      // Kontur's place is where it saw the threat, not a channel's word.
      const byChannel = channel !== 'КОНТУР';

      if (!running()) {
        // Older than the silence that ends an attack: it would be over before
        // anyone heard of it, and would swallow the threat that follows.
        if (t - at >= (launch ? gapMs : threatMaxMs)) return;
        const goesOn = !launch && attack?.ended.reason === 'quiet' && t - attack.ended.at < threatRepeatMs;
        if (!goesOn) {
          start(at, launch ? 'launch' : 'threat');
        } else if (attack.step === 'threat') {
          // Open again, or its message would go on saying nothing new has come.
          // The quiet is counted from this post, below.
          attack.ended = null;
        } else {
          // Nothing starts, but a stand-down older than this is not the last word.
          if (byChannel) noteNews(at);
          return;
        }
      }
      // Its own time, not ours: an alert handed in twice is not news twice.
      quietSince = Math.max(quietSince, at);
      attack.startedAt = Math.min(attack.startedAt, at);
      if (post.origin && !attack.origins.includes(post.origin)) attack.origins.push(post.origin);
      if (byChannel) noteNews(at);
      // A BallisticAlert is in it, so what is told of it is signed for Kontur.
      else attack.kontur = true;
      if (!launch) {
        // Kept beside the step, which does not go back: whoever has heard only
        // of the launch, without sound, is still owed the threat.
        attack.threatHeard = true;
        return;
      }
      attack.step = 'launch';
      attack.posts.push({ at, count: post.count ?? null, regions: [...listOf(post.regions)] });
    },

    tick(t = now()) {
      expire(t);
    },

    /** An ended attack stays current until the next one starts. */
    current: () => (attack ? copy(attack) : null),
    running,
    state: () => copy({ attack, quietSince, serial, stoodDownAt, seen: Object.fromEntries(seen) }),
  };
}

const sum = (targets) => targets.reduce((n, target) => n + target.count, 0);

/**
 * What an attack amounts to from `since` on, so that a chat can count a wave of
 * its own.
 */
export function summarize(attack, { since = attack.startedAt } = {}) {
  const targets = attack.targets.filter((target) => target.firstAt >= since);
  const posts = attack.posts.filter((post) => post.at >= since);

  const groups = new Map();
  for (const target of targets) {
    const key = `${target.area}|${target.place}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(target);
  }
  const places = [...groups.values()].map((group) => {
    const weapons = new Map();
    for (const { weapon, count } of group) {
      const name = weapon ?? 'балістика';
      weapons.set(name, (weapons.get(name) ?? 0) + count);
    }
    const { place, lat, lon, area, region } = group.at(-1);
    return {
      place, lat, lon, area, region,
      total: sum(group),
      listed: sum(group.filter((target) => target.listed)),
      lastNewAt: Math.max(...group.map((target) => target.newAt ?? target.firstAt)),
      weapons: [...weapons].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    };
  }).sort((a, b) => b.total - a.total || b.lastNewAt - a.lastNewAt);

  const named = new Map();
  for (const post of posts) {
    for (const key of post.regions) named.set(key, Math.max(named.get(key) ?? post.at, post.at));
  }

  // The two count the same missiles, so never their sum.
  const numbers = [sum(targets), ...posts.map((post) => post.count)].filter((n) => n > 0);

  return {
    since,
    places,
    named: [...named].map(([key, lastAt]) => ({ key, lastAt })).sort((a, b) => b.lastAt - a.lastAt),
    total: numbers.length ? Math.max(...numbers) : null,
    listed: sum(targets.filter((target) => target.listed)),
  };
}
