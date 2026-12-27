/**
 * What «чому тривога» is allowed to know, and how old each piece of it is.
 *
 * The old answer was built from the last 20 posts of t.me/s/kpszsu with no
 * dates and no current time. At 3 a.m. after a quiet hour those posts are
 * yesterday evening's, and the model, told they are "the latest", reported
 * them as what is happening now — the stale answers Ray saw. Everything here
 * carries a time: the live state (alerts with their start, threats with
 * their last update), and only posts from the last WHY_WINDOW_MS, each stamped
 * with its Kyiv time and age. With no fresh posts the prompt says so instead
 * of falling back to older ones.
 */
import { esc, b, i } from './telegramFormat.js';
import {
  THREAT_NAMES_UA,
  computeAlertLevels,
  droneName,
  entryAlertLevel,
  groupSize,
  isAreaOnly,
} from './threatMeta.js';
import { relevantRegionKeys, messageConcerns } from './regionMentions.js';
import { fmtKyivTime } from './regionContext.js';
import { formatAge } from './threatFreshness.js';
import { missingNote } from './sourceNotes.js';
import { describeActive, activeLines, ballisticsOpen } from './activeFacts.js';
import { isAimed } from './salvo.js';
import { isNationwide } from './mapScene.js';

/** Posts older than this are history, not the reason for an alert now. */
export const WHY_WINDOW_MS = 45 * 60_000;
export const WHY_MAX_POSTS = 15;
const POST_TEXT_MAX = 400;

const kyivClock = (ms) => fmtKyivTime(new Date(ms).toISOString());

/** "00:35" — the current Kyiv time, said once at the top of every prompt. */
export function kyivNow(now = Date.now()) {
  return kyivClock(now);
}

const postKey = (p) => `${String(p.channel).replace(/^@/, '').toLowerCase()}|${p.text.trim()}`;

/**
 * Turns fetchChannelFeed() output into night-log shaped posts inside the window.
 * Undated posts are dropped: an undated post is exactly what went wrong before.
 */
export function feedToPosts(feed = [], { now = Date.now(), windowMs = WHY_WINDOW_MS } = {}) {
  const since = now - windowMs;
  return (feed ?? [])
    .map((m) => ({ channel: String(m?.channel ?? ''), text: String(m?.text ?? ''), at: Date.parse(m?.date ?? '') }))
    .filter((p) => p.text.trim() && Number.isFinite(p.at) && p.at >= since && p.at <= now + 60_000)
    .sort((a, b2) => b2.at - a.at);
}

/**
 * Fresh posts for the answer, newest first. For a region, posts that name it
 * (or its oblast / cities) come first; posts that name no region at all —
 * "пуски шахедів з Брянська" — still explain a regional alert and follow;
 * posts about other regions are left out.
 *
 * @param {object} p
 * @param {Array<{channel,text,at,regions?}>} p.posts  candidates (any order)
 */
export function selectPosts({ posts = [], region = null, now = Date.now(), windowMs = WHY_WINDOW_MS, max = WHY_MAX_POSTS }) {
  const since = now - windowMs;
  const seen = new Set();
  const fresh = [];
  for (const p of [...posts].sort((a, b2) => b2.at - a.at)) {
    if (!p?.text?.trim() || !Number.isFinite(p.at) || p.at < since) continue;
    const key = postKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(p);
  }
  if (!region) return fresh.slice(0, max);
  const keys = relevantRegionKeys(region);
  const about = fresh.filter((p) => messageConcerns(p, keys));
  const general = fresh.filter((p) => !(p.regions ?? []).length);
  return [...about, ...general].slice(0, max).sort((a, b2) => b2.at - a.at);
}

/** "23:41 (12 хв тому) @kpszsu: …" — one line per post, for the prompt. */
export function formatPostLines(posts = [], now = Date.now()) {
  return posts.map((p) => {
    const text = p.text.replace(/\s+/g, ' ').trim().slice(0, POST_TEXT_MAX);
    const channel = p.channel ? `${p.channel.startsWith('@') ? '' : '@'}${p.channel}` : 'канал';
    return `${kyivClock(p.at)} (${formatAge(now - p.at)}) ${channel}: ${text}`;
  });
}

/**
 * The national picture as plain text: which oblasts are under alert since
 * when, and what КОНТУР tracks right now, with how many of them
 * have gone quiet (threats arrive here already passed through freshThreats()).
 * What a source did not answer is said as unknown, or the model reads the gap
 * as quiet.
 */
export function describeNationalSituation({ threats = [], alerts = {}, missing = [], facts = [], now = Date.now() } = {}) {
  const lines = [];
  const { levelsKnown } = computeAlertLevels(alerts);
  const oblasts = (alerts?.oblasts ?? []).filter(Boolean);
  const raions = (alerts?.raions ?? []).filter(Boolean);
  const cities = (alerts?.cities ?? []).filter(Boolean);
  if (alerts?.unknown === true) {
    lines.push('Стан тривоги невідомий: дані про офіційну тривогу недоступні.');
  } else if (oblasts.length || raions.length || cities.length) {
    const fmt = (e) => {
      const name = (typeof e === 'object' && (e.name || e.key)) || String(e);
      const notes = [];
      if (typeof e === 'object' && e.since) notes.push(`з ${fmtKyivTime(e.since)}`);
      if (levelsKnown) notes.push(entryAlertLevel(e).level === 'yellow' ? 'жовтий рівень' : 'червоний рівень');
      return notes.length ? `${name} (${notes.join(', ')})` : name;
    };
    if (oblasts.length) lines.push(`Тривога в областях (${oblasts.length}): ${oblasts.slice(0, 25).map(fmt).join('; ')}`);
    if (raions.length) lines.push(`Тривога в окремих районах: ${raions.length} (${raions.slice(0, 15).map(fmt).join('; ')})`);
    if (cities.length) lines.push(`Тривога в окремих містах і громадах: ${cities.length} (${cities.slice(0, 15).map(fmt).join('; ')})`);
  } else {
    lines.push('Повітряних тривог зараз немає.');
  }

  const active = describeActive({ facts, missing });
  const byType = new Map();
  for (const t of threats) {
    // Said once: a MiG-31K with a line of its own is not also a target.
    if (active.carriers.length && isNationwide(t)) continue;
    // A named drone is its own row: its name stands where the type would.
    const type = droneName(t) ?? String(t?.type ?? 'unknown').toLowerCase();
    const row = byType.get(type) ?? { count: 0, stale: 0, area: 0, places: new Set(), aimedAt: new Set() };
    row.count += groupSize(t);
    if (t.stale) row.stale += groupSize(t);
    if (isAreaOnly(t)) row.area += 1;
    // Where an aimed one is going is no place it is near.
    const places = isAimed(t) ? row.aimedAt : row.places;
    const place = t.locality || t.region;
    if (place && places.size < 6) places.add(String(place));
    byType.set(type, row);
  }
  const note = missingNote(missing);
  if (note) lines.push(`${note}.`);
  if (byType.size) {
    lines.push('Загрози за даними КОНТУР зараз:');
    for (const [type, row] of byType) {
      const name = THREAT_NAMES_UA[type] ?? type;
      const notes = [];
      if (row.places.size) notes.push(`біля: ${[...row.places].join(', ')}`);
      if (row.aimedAt.size) notes.push(`курсом на: ${[...row.aimedAt].join(', ')}`);
      if (row.stale) notes.push(`${row.stale} з них давно без оновлень`);
      lines.push(`• ${name} ×${row.count}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    }
  } else if (!note) {
    lines.push(active.launches.length || ballisticsOpen(active)
      ? 'Цілей у повітрі за даними КОНТУР немає.'
      : 'Активних загроз за даними КОНТУР немає.');
  }
  lines.push(...activeLines(active, { esc: String, b: String, i: String }, { max: 10 }));
  return lines.join('\n');
}

/**
 * Fingerprint input for the answer caches: the posts that would go into the
 * prompt. Re-asking a minute later with nothing new reuses the answer; one new
 * post, or an old one leaving the window, makes a new one.
 */
export function postsFingerprint(posts = []) {
  return posts.map((p) => `${p.at}|${postKey(p)}`).join('\n');
}

/**
 * Without the model the same facts still answer the question: the live-data
 * block the caller already has, then the fresh posts with their times —
 * never undated ones. `liveHtml` must already be Telegram HTML.
 */
export function formatWhyFallback({ liveHtml, posts = [], now = Date.now(), maxPosts = 6 }) {
  const parts = [liveHtml];
  if (posts.length) {
    const lines = posts.slice(0, maxPosts).map((p) => {
      const text = p.text.replace(/\s+/g, ' ').trim();
      const short = text.length > 220 ? `${text.slice(0, 219)}…` : text;
      return `• ${b(kyivClock(p.at))} ${esc(short)}`;
    });
    parts.push(`📢 ${b(`Повідомлення за останні ${Math.round(WHY_WINDOW_MS / 60_000)} хв`)}\n${lines.join('\n')}`);
  } else {
    parts.push(i(`Нових повідомлень Повітряних сил за останні ${Math.round(WHY_WINDOW_MS / 60_000)} хв немає.`));
  }
  return parts.join('\n\n');
}

