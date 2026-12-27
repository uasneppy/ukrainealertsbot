/**
 * The decisions made between "the watcher saw something" and "the sender has
 * a message": which chats a tier reaches, how long a queued warning is still
 * news, which message goes first, and what to say when one never arrived.
 *
 * Pure on purpose. bot.js only wires these to the live objects, so every rule
 * here can be tested without a token, a socket or a clock.
 */

import { b, i, esc } from './telegramFormat.js';
import { isFastMissile } from './weapons.js';
import { PRIORITY } from '../telegramSender.js';

const MODE_RANK = { calm: 1, standard: 2, max: 3 };

/**
 * Whether a chat in `mode` hears an event of `tier`. Anything unexpected is
 * read the safer way: an event with no tier reaches everyone, and an unknown
 * mode behaves as the default.
 */
export function modeAllows(mode, tier) {
  const chat = MODE_RANK[mode] ?? MODE_RANK.standard;
  const need = MODE_RANK[tier] ?? MODE_RANK.calm;
  return chat >= need;
}

export function eventsForMode(events, mode) {
  return (events ?? []).filter((event) => modeAllows(mode, event?.tier));
}

/**
 * How long a queued target message is worth sending. A ballistic missile is
 * over in minutes — its warning a minute late describes the past; a cruise
 * missile or a Shahed is in the air long enough for a late warning to help.
 */
const TTL_BY_TYPE = {
  ballistic: 60_000,
  mig31k: 60_000,
  kab: 90_000,
  jet: 90_000,
  missile: 180_000,
  uav: 180_000,
  fpv: 180_000,
  recon: 180_000,
};
const DEFAULT_TTL_MS = 90_000;

/**
 * @param {string} type
 * @param {number} [overrideMs]  TARGET_TTL_MS: a number applies to every type,
 *                               0 means "never drop" (null), unset → by type
 * @returns {number|null}
 */
export function threatTtlMs(type, overrideMs = undefined) {
  if (Number.isFinite(overrideMs)) return overrideMs > 0 ? overrideMs : null;
  return TTL_BY_TYPE[type] ?? DEFAULT_TTL_MS;
}

/**
 * The same question for a channel's word about missiles over one region: how
 * long it may wait in the queue before it describes the past.
 */
export function eventTtlMs(kind) {
  return kind === 'ballistic_launch' || kind === 'zircon_launch' || kind === 'kh22_launch' ? 90_000 : 180_000;
}

/**
 * Queue priority for an event. A ballistic or «Кинджал» launch is minutes from
 * impact and goes ahead of everything but live targets; launch counts and
 * aviation take-offs can wait behind alerts, and so can the end of a threat.
 */
export function eventPriority(category, kind = null) {
  if (kind === 'ballistic_over' || kind === 'mig31k_over') return PRIORITY.event;
  return category === 'ballistic' || category === 'mig31k' ? PRIORITY.alert : PRIORITY.event;
}

/** The type to time and queue by: a «Циркон» is a `missile` that arrives like ballistics. */
const paceOf = (threat) => (isFastMissile(threat) ? 'ballistic' : threat?.type);

/** One message, several targets: it stays news as long as any of them is. */
export function ttlForEvents(events, overrideMs = undefined) {
  if (Number.isFinite(overrideMs)) return overrideMs > 0 ? overrideMs : null;
  let ttl = 0;
  for (const event of events ?? []) ttl = Math.max(ttl, threatTtlMs(paceOf(event?.threat)));
  return ttl || DEFAULT_TTL_MS;
}

const TYPE_URGENCY = { ballistic: 0, mig31k: 100, missile: 200, kab: 300, jet: 400 };
const STAGE_URGENCY = { in: 0, dest: 10, near: 20, area: 60, far: 70 };

/**
 * Order inside the target lane of the queue; lower goes first. Type decides
 * first (ballistics before anything), then how close the target is: over the
 * region, heading for it, minutes away, far.
 */
export function threatUrgency(event) {
  const type = TYPE_URGENCY[paceOf(event?.threat)] ?? 500;
  const stage = STAGE_URGENCY[event?.stage] ?? 60;
  const eta = Number.isFinite(event?.etaMin) ? Math.min(Math.max(Math.round(event.etaMin), 0), 25) : 0;
  return type + stage + (event?.stage === 'near' || event?.stage === 'far' ? eta : 0);
}

export function urgencyForEvents(events) {
  let best = Infinity;
  for (const event of events ?? []) best = Math.min(best, threatUrgency(event));
  return Number.isFinite(best) ? best : 500;
}

/** News that is not a reason to wake anyone: hours of warning, or its end. */
const NIGHT_QUIET_KINDS = new Set(['strike_prepare', 'ballistic_over', 'mig31k_over']);

/**
 * Whether a nationwide event may arrive without sound during quiet hours (the
 * chat's «Тихо вночі» still has to be on). Launch counts, signs of preparation
 * and stand-downs always; in calm mode also carriers taking off — hours of
 * warning, not minutes. Never a ballistic or MiG-31K *threat*: those are the
 * minutes.
 */
export function quietAtNight(category, mode, kind = null) {
  if (category === 'uav' || NIGHT_QUIET_KINDS.has(kind)) return true;
  if (mode === 'calm') return category === 'strategic' || category === 'kalibr';
  return false;
}

/**
 * Whether a queued message has been overtaken by events and should be
 * withheld. Asked just before sending and when a previous run's queue is
 * restored — «тривога» delivered after the відбій is worse than no message.
 * Not knowing is never a reason to withhold.
 *
 * @param {{ meta: object|null, createdAt: number }} item
 * @param {object} now
 * @param {(cacheKey: string) => { confirmed: boolean, at: number }|null} [now.alertState]
 * @param {((ids: string[], when: { since: number }) => boolean)|null} [now.targetsGone]
 *   whether every one of these targets is known to be gone (targetPresence.js)
 * @param {((chatId: number|string, attack: string) => number|null)|null} [now.attackStep]
 *   the step of this attack the chat has been told (attackMessages.js)
 */
export function isSuperseded(item, { alertState = null, targetsGone = null, attackStep = null } = {}) {
  const meta = item?.meta;
  if (!meta) return false;
  if (meta.kind === 'alert') {
    const state = alertState?.(meta.region);
    if (!state || !Number.isFinite(state.at)) return false;
    return Boolean(state.confirmed) !== Boolean(meta.active) && state.at > (item.createdAt ?? 0);
  }
  if (meta.kind === 'threat') {
    if (!targetsGone || !Array.isArray(meta.ids) || meta.ids.length === 0) return false;
    return targetsGone(meta.ids.map(String), { since: item.createdAt ?? 0 }) === true;
  }
  if (meta.kind === 'attack') {
    // «Загроза» still in the queue after «ціль — Київ» was said reads as a step back.
    return attackStep?.(item.chatId, meta.attack) > meta.step;
  }
  return false;
}

/**
 * What a chat gets when its warning expired in the queue or failed to send:
 * not the old words, which describe a minute that has passed, but where the
 * region stands now. null when nothing is going on any more — an apology for
 * a warning about nothing is only noise.
 */
export function formatCatchUp({ region, statusLine = '', inRegion = 0, aimed = 0, near = 0, alertActive = null }) {
  const targets = [];
  if (inRegion > 0) targets.push(`у регіоні ${inRegion}`);
  // A target's point can be where it is heading, which is not being there.
  if (aimed > 0) targets.push(`курсом на регіон ${aimed}`);
  if (near > 0) targets.push(`поблизу ${near}`);
  const quiet = alertActive === false || !statusLine;
  if (!targets.length && quiet) return null;
  const lines = [`⚠️ ${b(esc(region?.name ?? ''))}: ${i('попереднє попередження не вдалося доставити вчасно.')}`];
  if (statusLine) lines.push(statusLine);
  if (targets.length) lines.push(`За даними моніторингу цілей: ${targets.join(', ')}.`);
  return lines.join('\n');
}

/** One catch-up per chat and region inside the window — never a second queue of apologies. */
export function createCatchUpGate({ windowMs = 60_000, now = () => Date.now() } = {}) {
  const last = new Map();
  return {
    allow(chatId, regionKey) {
      const t = now();
      const key = `${chatId}|${regionKey}`;
      const at = last.get(key);
      if (at != null && t - at < windowMs) return false;
      last.set(key, t);
      for (const [k, v] of last) if (t - v >= windowMs) last.delete(k);
      return true;
    },
  };
}

// ── Which settings category a message belongs to ─────────────────────────────

/**
 * Settings categories for an alert transition. A yellow alert — its start and
 * the відбій of one that never went red — is also 'yellow', so a chat that
 * turned yellow off hears only red; anything touching red (a red start, a rise
 * to red, the drop from red back to yellow, the відбій of an alert that was
 * red) is plain 'alert' and reaches everyone who wants alerts at all.
 */
export function alertRoute(event) {
  const yellowOnly = event?.active
    ? event.level === 'yellow' && !event.previousLevel
    : event?.peakLevel === 'yellow';
  return yellowOnly ? ['alert', 'yellow'] : 'alert';
}

/**
 * Which settings category a regional advisory belongs to, and the dedupe key
 * that lets the nationwide version of the same warning silence it. Ballistic
 * risk is the one that arrives both ways (a NEPTUN marker over the city and
 * the Air Force's own message); the rest only ever come from the map.
 */
export function advisoryRoute(threatType, regionCacheKey) {
  const type = String(threatType ?? '').toLowerCase();
  if (type === 'ballistic') {
    return { category: 'ballistic', key: `ballistic_threat|${regionCacheKey}` };
  }
  return { category: 'targets', key: `${type}_advisory|${regionCacheKey}` };
}

/**
 * Settings category for a live target. A ballistic missile heading for the
 * city is exactly what a chat's «Балістика» switch is about; filing it under
 * «Цілі поблизу» meant a chat that turned ballistics off still got them, and
 * one that turned targets off lost the one target it most needed.
 */
export function threatRoute(threatType) {
  return String(threatType ?? '').toLowerCase() === 'ballistic' ? 'ballistic' : 'targets';
}
