/**
 * One ballistic attack, one message per chat.
 *
 * Eight missiles used to give a chat twenty messages: each id, each stage and
 * each route (map, channel posts, advisories) spoke for itself. The attack is
 * now one record (ballisticAttack.js), and this decides for each chat between a
 * new message and a silent edit of the one it has.
 *
 * A chat rings only when something changes for the reader:
 *
 *   - a higher step: threat → launch → one of its regions is the target;
 *   - the first threat, when all it has of the attack came without sound;
 *   - something new aimed at it after `gapMs` with nothing new aimed at it;
 *   - a second of its regions, in another oblast, becomes a target.
 *
 * Everything else (more missiles, other places, the siren, the end) is an edit.
 * A step counts as told when its message is queued, so that two checks do not
 * send it twice, and is taken back if the message never arrives: expired,
 * refused, or withheld as stale with nothing newer behind it. A chat that
 * refuses it is left alone for `retryMs`: asking every check takes the send
 * budget from chats that can still be warned.
 *
 * The rules that keep edits harmless are liveMessages.js's: none while warnings
 * wait, a cap across all chats, a stop when Telegram asks for one, and "no
 * longer in the data" is never worded as an all-clear.
 */

import { summarize } from './ballisticAttack.js';
import {
  buildRegionStatus, findOblastFeature, fmtKyivTime, haversineKm, pointInFeature,
} from './regionContext.js';
import { relevantRegionKeys } from './regionMentions.js';
import { regionFromCacheKey } from './regionResolver.js';
import { sirenLine } from './sourceNotes.js';
import { normalizeAlertKey } from './threatMeta.js';
import { b, esc, i } from './telegramFormat.js';
import { PRIORITY } from '../telegramSender.js';

/** A target this close to a city's centre is aimed at the city, not beside it. */
export const OWN_CITY_KM = 15;

const BALLISTIC_LIST = 'ballistic-missiles';
/** Kyiv is a unit of its own on the map; for one attack it and its oblast are one. */
const KYIV_KEY = 'м. київ';
const RANK = { threat: 1, launch: 2, elsewhere: 2, yours: 3 };
const UNNAMED = 'балістика';
const TTL_MS = 90_000;
/** An older message that cannot be closed, or an ending that will not go in, is
 * let go: nothing depends on it, and each try costs a line in the log. */
const RETIRE_TRIES = 5;

const OLDER = 'Далі — у новішому повідомленні нижче.';
const NO_LONGER_LISTED = 'Ракет більше немає в даних моніторингу. Це не відбій: орієнтуйтесь на офіційну тривогу.';
const LIST_MISSING = 'Дані про балістику недоступні.';
const BLIND_END = `${LIST_MISSING} Це не відбій: орієнтуйтесь на офіційну тривогу.`;
/** A bare threat had no missiles to stop being listed. */
const THREAT_QUIET = 'Нових повідомлень про загрозу немає. Це не відбій: орієнтуйтесь на офіційну тривогу.';
/** What a message says about this minute, not about the attack so far. */
const LISTED_NOW_RE = /, з них зараз у даних \d+(?=\.)/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unique = (list) => [...new Set(list)];
const finiteOrNull = (v) => (Number.isFinite(v) ? v : null);
const nameOfKey = (key) => regionFromCacheKey(key)?.name ?? null;
const placesOnly = (regions) => regions.filter((region) => region.kind !== 'country');

const oblastOf = (region) => {
  const key = region.kind === 'oblast' ? region.geoKey : region.oblastGeoKey;
  return key === KYIV_KEY ? 'київська' : key ?? region.cacheKey;
};

/** How a place Kontur names concerns a region: 'own', 'near' or null. */
function placeHow(place, region, geo) {
  const key = normalizeAlertKey(place.region);
  // A centroid is not a place: an oblast-wide target is matched by name only, as
  // a post naming the oblast is. Nobody knows which of its cities it is for.
  if (place.area) return keyHow(`o:${key}`, region);
  const point = Number.isFinite(place.lat) && Number.isFinite(place.lon);
  if (region.kind === 'city') {
    if (!point) return null;
    const km = haversineKm(region.lat, region.lon, place.lat, place.lon);
    if (km <= OWN_CITY_KM) return 'own';
    return km <= region.radiusKm ? 'near' : null;
  }
  if (region.kind !== 'oblast') return null;
  if (region.geoKey === 'київська' && key === KYIV_KEY) return 'near';
  const feature = point ? findOblastFeature(geo, region.geoKey) : null;
  // Without boundaries the name the point was given is all there is.
  const inside = feature ? pointInFeature(place.lat, place.lon, feature) : key === region.geoKey;
  return inside ? 'own' : null;
}

/** The same question for a region a launch post named. */
function keyHow(key, region) {
  if (region.kind === 'country') return null;
  if (key === region.cacheKey) return 'own';
  return relevantRegionKeys(region).has(key) ? 'near' : null;
}

/** What Kontur and the posts each aim at a region; only Kontur's is a «ціль». */
function matches(summary, region, geo) {
  const kontur = summary.places
    .map((place) => ({ how: placeHow(place, region, geo), place, lastNewAt: place.lastNewAt }))
    .filter((match) => match.how);
  const posts = summary.named
    .map(({ key, lastAt }) => ({ how: keyHow(key, region), key, lastNewAt: lastAt }))
    .filter((match) => match.how);
  return { kontur, posts };
}

/**
 * @returns {null | { how: 'own'|'near', place: string|null, lastNewAt: number }}
 *   whether anything in the summary is aimed at the region, and when it last was
 */
export function aimedAt(summary, region, geo) {
  const { kontur, posts } = matches(summary, region, geo);
  const all = [...kontur, ...posts];
  if (!all.length) return null;
  const how = all.some((match) => match.how === 'own') ? 'own' : 'near';
  const top = kontur.find((match) => match.how === how) ?? posts.find((match) => match.how === how);
  return {
    how,
    place: (top.place ? top.place.place : nameOfKey(top.key)) || null,
    lastNewAt: Math.max(...all.map((match) => match.lastNewAt)),
  };
}

/** @returns {'threat'|'launch'|'elsewhere'|'yours'} what the attack is to a chat with these regions */
export function stepFor(summary, attack, regions, geo) {
  if (attack.step === 'threat') return 'threat';
  const own = placesOnly(regions);
  if (!own.length) return 'launch';
  if (own.some((region) => aimedAt(summary, region, geo))) return 'yours';
  const known = summary.named.length > 0
    || summary.places.some((place) => place.place || Number.isFinite(place.lat));
  return known ? 'elsewhere' : 'launch';
}

const missilesWord = (n) => {
  const [unit, tens] = [n % 10, n % 100];
  if (unit === 1 && tens !== 11) return 'ракета';
  return unit >= 2 && unit <= 4 && (tens < 12 || tens > 14) ? 'ракети' : 'ракет';
};

/** Title and place lines. */
function describe(attack, summary, regions, geo) {
  const own = placesOnly(regions);
  const found = own.map((region) => ({ region, ...matches(summary, region, geo) }));
  const mine = new Map();
  for (const { region, kontur } of found) {
    for (const { place } of kontur) mine.set(place, mine.get(place) ?? region.name);
  }

  const named = (list) => unique(list.filter(Boolean)).join(', ');
  const targeted = (how) => found.filter((f) => f.kontur.some((m) => m.how === how));
  const ownTargets = targeted('own');
  const nearTargets = found.filter((f) => f.kontur.some((m) => m.how === 'near' && !m.place.area));
  // A city whose oblast alone is named: the oblast is all there is to say.
  const oblastTargets = named(targeted('near').flatMap((f) => f.kontur.filter((m) => m.place.area).map((m) => m.place.place)));
  const posted = named(found.flatMap((f) => f.posts.map((m) => nameOfKey(m.key))));
  const placed = summary.places.some((place) => place.place);
  const direction = posted || (placed ? '' : named(summary.named.map(({ key }) => nameOfKey(key))));

  let title;
  let aim = '';
  if (attack.step === 'threat') title = 'Загроза балістики';
  else if (ownTargets.length) aim = `ціль — ${named(ownTargets.map((f) => f.region.name))}`;
  else if (nearTargets.length) {
    aim = `ціль поруч — ${named(nearTargets.flatMap((f) =>
      f.kontur.filter((m) => !m.place.area).map((m) => m.place.place || f.region.name)))}`;
  } else if (oblastTargets) aim = `ціль — ${oblastTargets}`;
  else title = direction ? `Балістика: напрямок — ${direction}` : 'Пуск балістики';
  if (aim) {
    const weapons = unique([...mine.keys()].flatMap((place) => place.weapons.map((w) => w.name)));
    const lead = weapons.length === 1 && weapons[0] !== UNNAMED ? weapons[0] : 'Балістика';
    title = `${lead}: ${aim}`;
  }

  const line = (name, place) =>
    `  • ${esc(name)}: ${place.weapons.map((w) => `${esc(w.name)} ×${w.count}`).join(', ')}`
    + (place.area ? ', точне місце невідоме' : '');
  const lines = [...mine].map(([place, regionName]) => line(place.place || regionName, place));
  const others = summary.places.filter((place) => !mine.has(place) && place.place);
  if (lines.length && others.length) {
    lines.push(`  • Також: ${others.map((place) => `${esc(place.place)} ×${place.total}`).join(', ')}`);
  } else if (!lines.length) {
    lines.push(...others.map((place) => line(place.place, place)));
  }

  return {
    title: `${attack.step === 'threat' ? '⚠️' : '💥'} ${b(title)}`,
    lines,
    nowhere: !lines.length && !summary.named.length,
  };
}

function standDownLine({ at, saidAt, channel }) {
  const by = channel ? ` — ${esc(channel)}` : '';
  // The channel's time: read late, it must not look newer than what it is.
  return `⚪️ Відбій загрози балістики${by}, ${fmtKyivTime(new Date(saidAt ?? at).toISOString())}.`;
}

/**
 * The message in three parts: an older one keeps only the first (nothing will
 * bring its siren line up to date), and a change of the last is no reason to
 * edit.
 */
function compose({ attack, summary, regions, statuses, final, unknown, watched, geo, now }) {
  const { title, lines, nowhere } = describe(attack, summary, regions, geo);
  const threat = attack.step === 'threat';
  const middle = threat
    ? [...(attack.origins.length ? [`Загроза з боку: ${attack.origins.map(esc).join(', ')}`] : []), 'Пуску не зафіксовано.']
    : [...lines, ...(nowhere ? ['Куди — ще невідомо.'] : [])];

  const facts = [];
  if (summary.total !== null) {
    const since = Number.isFinite(summary.since) ? summary.since : attack.startedAt;
    // Missiles Kontur never listed are not missiles that have left its data.
    const listed = unknown || !watched || !summary.places.length ? '' : `, з них зараз у даних ${summary.listed}`;
    facts.push(`За даними моніторингу з ${fmtKyivTime(new Date(since).toISOString())}: `
      + `${summary.total} ${missilesWord(summary.total)}${listed}.`);
    if (lines.length) facts.unshift('');
  }
  // The blind ending says it itself.
  if (unknown && !final) facts.push(LIST_MISSING);

  // Signed while anything in it is Kontur's, as its terms ask. In the last line,
  // so that it alone is never a reason to edit.
  const signature = attack.kontur || attack.targets.length ? ' · КОНТУР, неофіційні дані' : '';
  let footer = i(`Оновлено: ${fmtKyivTime(new Date(now).toISOString())}${signature}`);
  if (final && attack.ended.reason === 'over') footer = standDownLine(attack.ended);
  else if (final && threat) footer = unknown ? BLIND_END : THREAT_QUIET;
  else if (final) footer = unknown || !watched ? BLIND_END : NO_LONGER_LISTED;

  return {
    stem: [title, '', ...middle, ...facts].join('\n'),
    siren: sirenLine({ statuses }),
    footer,
  };
}

const join = ({ stem, siren, footer }) => [stem, siren, footer].filter(Boolean).join('\n');

/**
 * @param {object} args
 * @param {boolean} [args.final] write the ending `attack.ended` calls for
 * @param {boolean} [args.unknown] Kontur's ballistic list is missing
 * @param {boolean} [args.watched] false when targets are not read at all
 */
export function formatAttack({
  attack, summary, regions, statuses, final = false, unknown = false, watched = true, geo = {}, now = Date.now(),
}) {
  return join(compose({ attack, summary, regions, statuses, final, unknown, watched, geo, now }));
}

/** The attack's targets and posts aimed at any of the regions, one by one. */
function aimItems(attack, regions, geo) {
  const own = placesOnly(regions);
  const targets = attack.targets
    .filter((target) => own.some((region) => placeHow(target, region, geo)))
    .map((target) => ({ from: target.firstAt, at: target.newAt ?? target.firstAt }));
  const posts = attack.posts
    .filter((post) => post.regions.some((key) => own.some((region) => keyHow(key, region))))
    .map((post) => ({ from: post.at, at: post.at }));
  return [...targets, ...posts];
}

/** Where the latest wave aimed at a chat began. */
function waveStart(items, gapMs) {
  const sorted = [...items].sort((a, c) => a.from - c.from);
  let start = sorted[0].from;
  let quietFrom = sorted[0].at;
  for (const item of sorted.slice(1)) {
    if (item.from - quietFrom > gapMs) start = item.from;
    quietFrom = Math.max(quietFrom, item.at);
  }
  return start;
}

/** `rang`: it has had a message with sound about this attack. */
const nothingTold = () => ({ step: 0, since: null, lastAimed: null, oblasts: [], rang: false });

const restoredTold = (saved) => (isObject(saved) && Number.isInteger(saved.step)
  ? {
      step: saved.step,
      since: finiteOrNull(saved.since),
      lastAimed: finiteOrNull(saved.lastAimed),
      oblasts: Array.isArray(saved.oblasts) ? saved.oblasts.filter((o) => typeof o === 'string') : [],
      // Written before this was kept: a second sound is not risked.
      rang: saved.rang ?? saved.step > 0,
    }
  : null);

function newRecord(chatId, attack, regions) {
  return {
    chatId, attack, regions,
    told: nothingTold(),
    // What the last message that arrived had told: a failed one falls back here.
    confirmed: nothingTold(),
    messageId: null,
    msgN: 0, // which queued message `messageId` is
    n: 0, // the last one queued
    stem: '',
    body: '',
    editedAt: 0,
    failedAt: null,
    closed: null, // the ending the message carries: 'quiet' | 'over'
    ending: null, // the ending it should carry, in case a new attack starts first
    over: null, // the stand-down of its own: 'due' | 'done'
    endingTries: null, // { reason, n }: how often that ending was refused
    failed: null, // { at, told }: the message the chat last refused
    overFailedAt: null,
    waitUntil: null, // until then, a message queued before a restart may still arrive
  };
}

/** A saved record with whatever is malformed in it replaced; null if it is none. */
function restoredRecord(saved, chatId) {
  const told = restoredTold(saved?.told);
  if (!told || typeof saved.attack !== 'string') return null;
  const record = newRecord(saved.chatId ?? chatId, saved.attack, String(saved.regions ?? ''));
  const text = (v) => (typeof v === 'string' ? v : '');
  return {
    ...record,
    told,
    confirmed: restoredTold(saved.confirmed) ?? { ...told },
    messageId: finiteOrNull(saved.messageId),
    msgN: finiteOrNull(saved.msgN) ?? 0,
    n: finiteOrNull(saved.n) ?? 0,
    stem: text(saved.stem),
    body: text(saved.body),
    editedAt: finiteOrNull(saved.editedAt) ?? 0,
    closed: text(saved.closed) || null,
    ending: text(saved.ending) || null,
    over: text(saved.over) || null,
    endingTries: isObject(saved.endingTries) ? saved.endingTries : null,
  };
}

const gaveUp = (record) => record.endingTries?.n >= RETIRE_TRIES;

const sirenOn = (statuses) => statuses.some((status) => !status.alertUnknown
  && (status.region.kind === 'country' ? status.oblastsOnAlert > 0 : status.alertActive));

/** The text without its last line, which is the time or the ending. */
const withoutFooter = (text) => text.slice(0, text.lastIndexOf('\n'));

/** Nothing edits an older message again, so it keeps no word about this minute. */
const retired = (chatId, messageId, stem) => {
  const lasting = stem.replace(LISTED_NOW_RE, '').replace(`\n${LIST_MISSING}`, '');
  return { chatId, messageId, text: `${lasting}\n${OLDER}`, tries: 0 };
};

/** Whether something newly aimed came after `gapMs` with nothing newly aimed. */
function waveAfter(items, lastAimed, gapMs) {
  const fresh = lastAimed === null ? [] : items.filter((item) => item.at > lastAimed);
  return fresh.length > 0 && Math.min(...fresh.map((item) => item.at)) - lastAimed > gapMs
    ? Math.min(...fresh.map((item) => item.from))
    : null;
}

/**
 * @param {object} deps
 * @param {object} deps.attack       createBallisticAttack()
 * @param {() => Promise<object|null>|object|null} deps.getSnapshot  null when both sources are missing
 * @param {() => Array<{ chatId: string, regions: object[] }>} deps.subscriptions
 * @param {(chatId: string) => { ballistic?: boolean }} deps.getSettings
 * @param {(chatId: string, text: string, opts: object) => Promise<string>} deps.sendTo
 * @param {ReturnType<import('./messageEditor.js').createMessageEditor>} deps.editor
 * @param {() => boolean} [deps.busy]  true while warnings are waiting to be sent
 * @param {boolean} [deps.watchTargets]  false: the attack is told from posts only
 * @param {number} [deps.gapMs]  quiet time after which something new at a chat rings again
 * @param {number} [deps.retryMs]  how long a chat that refused a message is not sent the same again
 * @param {(state: object) => void} [deps.onState]  what to persist, when it changed
 */
export function createAttackMessages({
  attack,
  getSnapshot,
  getGeo,
  subscriptions,
  getSettings,
  sendTo,
  editor,
  busy = () => false,
  watchTargets = true,
  gapMs = 600_000,
  retryMs = 60_000,
  minEditMs = 5_000,
  intervalMs = 3_000,
  initialState = null,
  onState = null,
  now = () => Date.now(),
  log = console,
}) {
  const saved = isObject(initialState) ? initialState : {};
  /** chat id → what it was told of the current attack */
  const chats = new Map(Object.entries(isObject(saved.chats) ? saved.chats : {})
    .map(([id, record]) => [id, restoredRecord(record, id)])
    .filter(([, record]) => record));
  // The queue may have kept the message, or dropped it without a word.
  for (const record of chats.values()) if (record.n > record.msgN) record.waitUntil = now() + TTL_MS;
  /** Older messages still to be pointed at their successor. */
  let retiring = (Array.isArray(saved.retiring) ? saved.retiring : [])
    .filter((item) => Number.isFinite(item?.messageId) && typeof item.text === 'string');
  /** The ended attack, and whether the ballistic list was missing when it was seen to end. */
  let ended = isObject(saved.ended) ? saved.ended : null;
  /** Records whose newest message is still in the queue. Not saved: a restart
   * loses the promise, and the message there is would never be edited again. */
  const pending = new WeakSet();
  let written = null;

  const state = () => structuredClone({ chats: Object.fromEntries(chats), retiring, ended });

  function save() {
    if (!onState) return;
    const next = state();
    const json = JSON.stringify(next);
    if (json === written) return;
    written = json;
    try {
      onState(next);
    } catch (err) {
      log.error?.('[attack] could not keep the state:', err?.message ?? err);
    }
  }

  function forget(chatId) {
    chats.delete(String(chatId));
    retiring = retiring.filter((item) => String(item.chatId) !== String(chatId));
    save();
  }

  function move(oldId, newId) {
    const record = chats.get(String(oldId));
    if (record) {
      chats.delete(String(oldId));
      record.chatId = newId;
      chats.set(String(newId), record);
    }
    for (const item of retiring) if (String(item.chatId) === String(oldId)) item.chatId = newId;
    save();
  }

  /** Sends, and takes it back by `undo` if the message never arrives. */
  function send(record, text, { silent, priority, meta }, undo, settled = () => {}) {
    const failed = (err) => {
      log.warn?.('[attack] send failed:', err?.message ?? err);
      return 'failed';
    };
    let sending;
    try {
      sending = Promise.resolve(sendTo(record.chatId, text, { silent, priority, urgency: 0, ttlMs: TTL_MS, meta }));
    } catch (err) {
      sending = Promise.resolve(failed(err));
    }
    sending.catch(failed).then((result) => {
      if (chats.get(String(record.chatId)) !== record) return;
      settled();
      if (result === 'dropped') forget(record.chatId);
      // Withheld as stale with nothing newer behind it, it was not told either.
      // `undo` itself leaves a message that was overtaken alone.
      else if (result === 'expired' || result === 'failed' || result === 'stale') {
        undo(result);
        save();
      }
    });
  }

  function announce(record, next, composed, silent) {
    record.told = next;
    record.waitUntil = null;
    record.n += 1;
    const { n } = record;
    pending.add(record);
    const latest = () => record.n === n;
    send(
      record,
      join(composed),
      {
        silent,
        priority: silent ? PRIORITY.advisory : PRIORITY.target,
        meta: { kind: 'attack', attack: record.attack, step: next.step, n, stem: composed.stem, told: next },
      },
      (result) => {
        if (!latest()) return;
        record.told = { ...record.confirmed };
        record.failed = result === 'failed' ? { at: now(), told: next } : null;
      },
      () => { if (latest()) pending.delete(record); },
    );
  }

  /** The only place a message's id is known. */
  function onSent(sent, telegramMessage) {
    const meta = sent?.meta;
    const messageId = telegramMessage?.message_id;
    // A stand-down of its own is not the attack's message.
    if (meta?.kind !== 'attack' || meta.over || messageId == null) return;
    const record = chats.get(String(sent.chatId));
    if (!record) return;
    if (record.attack !== meta.attack || meta.n < record.msgN) {
      // A newer one, or the next attack, overtook it in the queue.
      retiring.push(retired(record.chatId, messageId, meta.stem));
    } else {
      if (record.messageId !== null && record.messageId !== messageId) {
        retiring.push(retired(record.chatId, record.messageId, record.stem));
      }
      if (meta.n >= record.n) record.waitUntil = null;
      Object.assign(record, {
        failed: null,
        messageId,
        msgN: meta.n,
        stem: meta.stem,
        body: withoutFooter(sent.text),
        editedAt: now(),
        failedAt: null,
        closed: null,
        confirmed: restoredTold(meta.told) ?? record.confirmed,
      });
    }
    save();
  }

  const statusesFor = (regions, view) =>
    regions.map((region) => buildRegionStatus({ region, alerts: view.alerts, geo: view.geo }));

  const composeFor = (record, regions, statuses, view, final) => compose({
    attack: view.attack,
    summary: summarize(view.attack, { since: record.told.since ?? -Infinity }),
    regions,
    statuses,
    final,
    unknown: final ? view.blindEnd : view.unknown,
    watched: watchTargets,
    geo: view.geo,
    now: view.t,
  });

  /** Gives up on a message from before a restart: what it told was not told. */
  function settle(record, t) {
    if (!record || record.waitUntil === null || t < record.waitUntil) return;
    record.told = { ...record.confirmed };
    record.waitUntil = null;
  }

  /** The running attack: ring or not, and what the message should now say. */
  function follow({ chatId, regions }, view) {
    const { attack: current, geo, t } = view;
    let record = chats.get(String(chatId));
    settle(record, t);
    // The attack had ended and goes on. The ending differs from the running form
    // in its last line alone, which by itself is no reason to edit: forget what
    // the message holds, so that it is written over.
    if (record?.ending || record?.closed) {
      if (record.closed) record.body = '';
      record.ending = null;
      record.closed = null;
      record.endingTries = null;
    }
    const key = regions.map((region) => region.cacheKey).sort().join('|');
    const told = record?.told ?? nothingTold();
    const changed = Boolean(record) && record.regions !== key;
    if (record) record.regions = key;

    const items = aimItems(current, regions, geo);
    const lastAimed = items.length ? Math.max(...items.map((item) => item.at)) : null;
    let since = told.since;
    let newWave = false;
    if (changed) since = items.length ? waveStart(items, gapMs) : null;
    else if (items.length) {
      const wave = told.step === RANK.yours ? waveAfter(items, told.lastAimed, gapMs) : null;
      newWave = wave !== null;
      if (newWave) since = wave;
      else if (told.step < RANK.yours || since === null) since = waveStart(items, gapMs);
    }

    const summary = summarize(current, { since: since ?? -Infinity });
    const step = stepFor(summary, current, regions, geo);
    const oblasts = unique(placesOnly(regions).filter((region) => aimedAt(summary, region, geo)).map(oblastOf));

    // New regions are taken as already heard about: they changed, not the sky.
    // A chat that has not had a word of this attack has heard about nothing.
    if (changed && record.confirmed.step > 0) {
      record.told = {
        step: oblasts.length ? RANK.yours : told.step,
        since,
        lastAimed: lastAimed ?? told.lastAimed,
        oblasts: unique([...told.oblasts, ...oblasts]),
        rang: told.rang,
      };
      // A message still waited for has not confirmed any of it.
      if (record.waitUntil === null && !pending.has(record)) record.confirmed = { ...record.told };
    }
    const before = record?.told ?? told;

    // The first word of a threat goes to everyone, also to a chat that Kontur's
    // missile on another city reached first: the order two sources are read in
    // must not decide who hears it.
    const owed = current.threatHeard && !before.rang;
    const silent = step === 'elsewhere' && !owed;
    const rings = silent
      ? before.step === 0
      : owed || RANK[step] > before.step
        || (step === 'yours' && (newWave || oblasts.some((oblast) => !before.oblasts.includes(oblast))));
    const next = {
      step: Math.max(before.step, RANK[step]),
      since: step === 'yours' ? since : before.since,
      lastAimed: lastAimed === null ? before.lastAimed : Math.max(lastAimed, before.lastAimed ?? lastAimed),
      oblasts: newWave ? oblasts : unique([...before.oblasts, ...oblasts]),
      rang: before.rang || (rings && !silent),
    };
    // What the chat has just refused waits; anything more than that does not.
    const refused = record?.failed;
    const held = Boolean(refused) && t - refused.at < retryMs
      && next.step <= refused.told.step
      // A refused message without sound does not hold back the one that rings.
      && (refused.told.rang || !next.rang)
      && waveAfter(items, refused.told.lastAimed, gapMs) === null
      && oblasts.every((oblast) => refused.told.oblasts.includes(oblast));
    const announces = rings && !held && getSettings(chatId)?.ballistic !== false;
    if (!record && !announces) return;

    const statuses = statusesFor(regions, view);
    if (!record) {
      record = newRecord(chatId, current.id, key);
      chats.set(String(chatId), record);
    }
    if (announces) {
      const composed = composeFor({ told: next }, regions, statuses, view, false);
      announce(record, next, composed, silent);
      return;
    }
    // Aimed at it without a sound: the quiet time is counted from this.
    if (!rings && record.told.step === RANK.yours && step === 'yours') {
      record.told = { ...record.told, since, lastAimed: next.lastAimed };
    }
    if (record.messageId === null || pending.has(record) || record.waitUntil !== null) return;
    const composed = composeFor(record, regions, statuses, view, false);
    const body = withoutFooter(join(composed));
    if (body === record.body || t - record.editedAt < minEditMs) return;
    view.jobs.push({ record, messageId: record.messageId, text: join(composed), body, stem: composed.stem, closed: null });
  }

  /** The attack is over: the last edit, and a stand-down of its own where due. */
  function close({ chatId, regions }, view) {
    const record = chats.get(String(chatId));
    settle(record, view.t);
    if (!record || (record.told.step === 0 && record.messageId === null)) return;
    const { reason } = view.attack.ended;
    const statuses = statusesFor(regions, view);

    // Given up for this ending; a stand-down that replaces it is tried afresh.
    if (record.closed !== reason && !(gaveUp(record) && record.endingTries.reason === reason)) {
      const composed = composeFor(record, regions, statuses, view, true);
      record.ending = join(composed);
      const waits = record.failedAt !== null && view.t - record.failedAt < minEditMs;
      if (record.messageId !== null && !pending.has(record) && record.waitUntil === null && !waits) {
        view.jobs.push({
          record, messageId: record.messageId, text: record.ending,
          body: withoutFooter(record.ending), stem: composed.stem, closed: reason,
        });
      }
    }

    if (reason !== 'over' || record.over === 'done' || record.told.step === 0) return;
    // Whether this chat was told anything is not known yet.
    if (record.waitUntil !== null) return;
    if (record.overFailedAt !== null && view.t - record.overFailedAt < retryMs) return;
    // Decided once: a siren that stops later brings its own all-clear.
    const due = record.over === 'due' || getSettings(chatId)?.ballistic !== false;
    record.over = 'done';
    if (!due || sirenOn(statuses)) return;
    send(
      record,
      [standDownLine(view.attack.ended), sirenLine({ statuses })].filter(Boolean).join('\n'),
      {
        silent: true,
        priority: PRIORITY.event,
        meta: { kind: 'attack', attack: record.attack, step: record.told.step, over: true },
      },
      (result) => {
        record.over = 'due';
        record.overFailedAt = result === 'failed' ? now() : null;
      },
    );
  }

  /** Reads the sources, feeds the attack and settles what every chat gets. */
  async function decide() {
    let snapshot = null;
    let geo = null;
    try {
      snapshot = await getSnapshot();
    } catch (err) {
      log.warn?.('[attack] no snapshot:', err?.message ?? err);
    }
    try {
      geo = await getGeo();
    } catch (err) {
      log.warn?.('[attack] no boundaries:', err?.message ?? err);
    }
    const t = now();
    // No snapshot is not an empty sky.
    const known = Boolean(snapshot) && !snapshot.missing?.includes(BALLISTIC_LIST);
    if (watchTargets) attack.targets(snapshot?.threats ?? [], { known, skewMs: snapshot?.skewMs }, t);
    attack.tick(t);

    const current = attack.current();
    // Open again, its second end is judged by what is known then.
    if (current && !current.ended && ended?.attack === current.id) ended = null;
    if (current?.ended && ended?.attack !== current.id) ended = { attack: current.id, blind: !known };
    const view = {
      t,
      attack: current,
      geo: geo ?? {},
      alerts: snapshot?.alerts ?? { unknown: true },
      unknown: !known,
      blindEnd: ended?.blind === true,
      jobs: [],
    };

    const subscribed = subscriptions();
    const ids = new Set(subscribed.map(({ chatId }) => String(chatId)));
    for (const id of chats.keys()) if (!ids.has(id)) chats.delete(id);
    retiring = retiring.filter((item) => ids.has(String(item.chatId)));

    for (const chat of current ? subscribed : []) {
      try {
        const record = chats.get(String(chat.chatId));
        if (record && record.attack !== current.id) {
          // The old attack's ending may not have gone through yet.
          if (record.messageId !== null && record.closed === null && record.stem && !gaveUp(record)) {
            retiring.push(record.ending
              ? { chatId: record.chatId, messageId: record.messageId, text: record.ending, tries: 0 }
              : retired(record.chatId, record.messageId, record.stem));
          }
          chats.delete(String(chat.chatId));
        }
        if (!chat.regions?.length) continue;
        if (current.ended) close(chat, view);
        else follow(chat, view);
      } catch (err) {
        log.error?.(`[attack] ${chat.chatId}:`, err?.message ?? err);
      }
    }
    save();
    return view.jobs;
  }

  async function write(jobs) {
    if (busy()) return;
    // Endings first, each being the last word on its message; then older
    // messages; then whoever has waited longest.
    jobs.sort((a, c) => Number(Boolean(c.closed)) - Number(Boolean(a.closed)) || a.record.editedAt - c.record.editedAt);
    const endings = jobs.filter((job) => job.closed);
    const rest = jobs.filter((job) => !job.closed);

    for (const job of endings) await rewrite(job);

    for (const item of retiring.splice(0)) {
      if (!editor.ready() || !editor.take()) {
        retiring.push(item);
        continue;
      }
      const result = await editor.attempt({ chatId: item.chatId, messageId: item.messageId, text: item.text });
      if (result === 'paused') retiring.push(item);
      else if (result === 'failed') {
        item.tries = (item.tries ?? 0) + 1;
        if (item.tries < RETIRE_TRIES) retiring.push(item);
      }
    }

    for (const job of rest) await rewrite(job);
    save();
  }

  async function rewrite({ record, messageId, text, body, stem, closed }) {
    // A newer message may have taken over while earlier edits were going out.
    const current = () => chats.get(String(record.chatId)) === record && record.messageId === messageId;
    if (!current() || !editor.ready() || !editor.take()) return;
    const result = await editor.attempt({ chatId: record.chatId, messageId, text });
    if (!current()) return;
    if (result === 'ok') Object.assign(record, { body, stem, closed, editedAt: now(), failedAt: null });
    else if (result === 'lost') record.messageId = null;
    else if (result === 'failed') {
      Object.assign(record, { editedAt: now(), failedAt: now() });
      if (!closed) return;
      const before = record.endingTries?.reason === closed ? record.endingTries.n : 0;
      record.endingTries = { reason: closed, n: before + 1 };
    }
  }

  let deciding = Promise.resolve();
  let writing = null;

  /**
   * One pass. Passes queue behind each other; an edit that hangs holds only
   * later edits, never the next warning.
   */
  async function check() {
    const turn = deciding.then(async () => {
      const jobs = await decide();
      // Started inside the turn, so that the next pass sees it is under way.
      if (!writing) writing = write(jobs).finally(() => { writing = null; });
      return { edits: writing };
    });
    deciding = turn.catch(() => {});
    const { edits } = await turn;
    await edits;
  }

  let timer = null;

  return {
    check,
    onSent,
    stepOf(chatId) {
      const record = chats.get(String(chatId));
      return record?.told.step ? { attack: record.attack, step: record.told.step } : null;
    },
    forget,
    move,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        check().catch((err) => log.error?.('[attack] check failed:', err?.message ?? err));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
    state,
  };
}
