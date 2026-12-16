/**
 * Watches subscribed regions and reports two kinds of unprompted notification:
 *
 *   • Alert transitions — тривога starting / відбій — per region, and a
 *     running alert changing level (yellow ↔ red, see threatMeta.js).
 *   • Live threat events — a fast, dangerous target (missile, ballistic, KAB)
 *     appearing near a subscribed region or entering it. These are the
 *     "react now" notifications the operator asked for.
 *   • Advisories — NEPTUN marks a *risk* ("Балістична загроза" over Kyiv, a
 *     MiG-31K in the air) with the same threat types it uses for tracked
 *     objects. Read as an object, a ballistic advisory became "балістика
 *     наближається, ~40 км" for a missile nobody had launched. So advisories
 *     are told apart (threatMeta.threatNature), phrased as a warning, and said
 *     once per region per quiet window — not on every re-issued track id.
 *
 * Rules that keep this a notifier and not a firehose:
 *
 *  1. Never announce from stale data. If the stream isn't fresh the tick is
 *     skipped entirely — an "відбій" or a phantom missile from a dead socket is
 *     worse than silence, because people act on it.
 *  2. Edge-triggered, and the first observation only seeds state. A restart must
 *     not re-blast "тривога" — or "ракета летить" — for things already in the
 *     sky when the bot came up.
 *  3. Confirmation is asymmetric for alerts: тривога goes out at once, відбій
 *     must hold for CONFIRM_OFF_MS first (a premature all-clear is the costly
 *     mistake). Levels follow the same rule: yellow → red is announced at once,
 *     red → yellow must hold like an all-clear — people leave the shelter on it.
 *  4. Threat events are event-based, not continuous. A target is announced when
 *     it appears (approaching) and again when it enters the region — never per
 *     tick as it drifts, which is the main source of spam. Only high-priority
 *     types qualify; drones/recon are covered by the region alert and the map.
 *     An area-only target («Ракета на Одеську область») is announced to that
 *     oblast as exactly that — no distance, no "над" — and again once it has a
 *     real position.
 *  5. An advisory is said once. NEPTUN re-issues advisory tracks under new ids
 *     as sources repeat the warning; each would otherwise be "news" again.
 *     After one announcement the same kind of advisory for the same region is
 *     silent for advisoryQuietMs, however many ids it goes through.
 *
 * Dependencies are injected so the whole thing is testable without a socket.
 */

import { buildRegionStatus, fmtKyivTime, formatDistance } from './regionContext.js';
import { subscribedRegions } from './subscriptions.js';
import { ALERT_LEVEL_EMOJI, ALERT_LEVEL_WORDS, maxAlertLevel } from './threatMeta.js';
import { esc, b, i } from './telegramFormat.js';

/** Alert start: announced as soon as it is observed. */
export const DEFAULT_CONFIRM_ON_MS = 0;
/**
 * All-clear: must hold this long before it's announced, so a feed that briefly
 * flaps off-then-on doesn't sound the retreat. A premature "відбій" is the
 * costly mistake, so this stays non-zero — but 30 s balances that against not
 * making people wait a minute-plus for a real all-clear. Tunable via
 * CONFIRM_OFF_MS.
 */
export const DEFAULT_CONFIRM_OFF_MS = 30_000;
/**
 * Safety-net poll. The fast path is wake() — the stream nudges the watcher the
 * moment a threat changes — so this only has to catch changes the stream can't
 * signal (e.g. an alert flip the API shows but the socket missed). Kept short so
 * even that path is timely.
 */
export const DEFAULT_INTERVAL_MS = 8_000;
/**
 * wake() coalesces bursts: at most one triggered tick this often. Kept short
 * because a stream-backed tick is cheap (no network) — the point is only to
 * fold a flurry of upserts into one check.
 */
export const DEFAULT_MIN_TICK_GAP_MS = 1_500;

/**
 * How long the bot may have been down and its persisted state still be worth
 * reconciling against. After a long outage the transitions people missed are
 * history, not news. Measured from `lastAliveAt` (the heartbeat before the
 * restart), not from the state's own timestamp: a region that has been quiet
 * since yesterday has an old `at` and perfectly current state.
 */
export const DEFAULT_STALE_STATE_MS = 6 * 60 * 60 * 1000;

/**
 * How long a vanished target id is remembered. NEPTUN answers alternate
 * between the stream and REST, and a track drops out of one read and back into
 * the next; a missile that wobbles out of the approach cone comes back into
 * it. Forgetting the id at once made each of those a second "ракета
 * наближається" for the same missile.
 */
export const DEFAULT_THREAT_FORGET_MS = 10 * 60 * 1000;

/**
 * Fast, dangerous types that get per-target live notifications. MiG-31K is
 * deliberately absent: the marker is the carrier aircraft over Russia, so
 * "MiG-31K approaching, 110 km" is never true of anyone's region — its
 * take-off is a nationwide event and is announced by the event watcher.
 */
export const DEFAULT_LIVE_ALERT_TYPES = ['missile', 'ballistic', 'kab'];
/**
 * After an advisory (e.g. ballistic risk) is announced for a region, the same
 * kind of advisory there stays silent this long. Sources repeat the warning
 * every few minutes through the night; one message is the warning, the rest
 * is noise that teaches people to mute the bot.
 */
export const DEFAULT_ADVISORY_QUIET_MS = 30 * 60 * 1000;
/**
 * For a whole-oblast subscription, KAB events are said at most this often.
 * Along the front an oblast sees guided bombs every few minutes all day; a
 * message for each teaches people to mute the bot, and then they miss the
 * missile. The towns under them are covered by their own (city) subscriptions,
 * which are not throttled. Held events are counted into the next message.
 */
export const DEFAULT_KAB_OBLAST_QUIET_MS = 10 * 60 * 1000;
/** A "near" target this far or closer, and approaching, is worth announcing. */
export const DEFAULT_LIVE_ALERT_KM = 120;
/** Heading within this many degrees of the region counts as "approaching". */
const APPROACH_CONE_DEG = 60;

/** A region's alert state, weakest to strongest. */
const LEVEL_RANK = { off: 0, yellow: 1, red: 2 };

/**
 * 'off' | 'yellow' | 'red' — what the region is under right now. An entry
 * with no level counts as red (the safe reading) — except while an alert we
 * already know the level of is running: a feed that drops the field for one
 * read has not raised it, and "посилено до червоного" would send people to
 * the shelter on a missing field. `known` is the level we last confirmed.
 */
const regionLevel = (status, known = null) => {
  if (!status.alertActive) return 'off';
  if (status.alertLevelKnown === false && (known === 'yellow' || known === 'red')) return known;
  return status.alertLevel ?? 'red';
};

/**
 * Later stages of the same target are news, earlier ones are not: an
 * area-only warning that gets a position ('area' → 'near'/'in') tells people
 * where it is; the reverse tells them nothing new.
 */
const STAGE_RANK = { area: 1, near: 2, in: 3 };

/** True when a nearby target is heading roughly toward the region. */
function isApproaching(threat) {
  if (threat.inRegion) return true;
  // Unknown heading/bearing → assume yes; never suppress a possible threat.
  if (!Number.isFinite(threat.heading) || !Number.isFinite(threat.bearingFromRegion)) return true;
  const towardRegion = (threat.bearingFromRegion + 180) % 360;
  const raw = Math.abs((threat.heading - towardRegion + 360) % 360);
  const angle = Math.min(raw, 360 - raw);
  return angle <= APPROACH_CONE_DEG;
}

export function createAlertWatcher({
  getSnapshot,
  getGeo,
  notify,
  listRegions = subscribedRegions,
  confirmOnMs = DEFAULT_CONFIRM_ON_MS,
  confirmOffMs = DEFAULT_CONFIRM_OFF_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  minTickGapMs = DEFAULT_MIN_TICK_GAP_MS,
  initialStates = null,
  lastAliveAt = null,
  onStateChange = null,
  staleStateMs = DEFAULT_STALE_STATE_MS,
  threatForgetMs = DEFAULT_THREAT_FORGET_MS,
  kabOblastQuietMs = DEFAULT_KAB_OBLAST_QUIET_MS,
  liveAlertTypes = DEFAULT_LIVE_ALERT_TYPES,
  liveAlertKm = DEFAULT_LIVE_ALERT_KM,
  advisoryQuietMs = DEFAULT_ADVISORY_QUIET_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof getSnapshot !== 'function') throw new Error('getSnapshot is required');
  if (typeof getGeo !== 'function') throw new Error('getGeo is required');
  if (typeof notify !== 'function') throw new Error('notify is required');

  const prioritySet = new Set(liveAlertTypes);
  /**
   * cacheKey → { confirmedLevel, candidateLevel, candidateSince, peak,
   *              threats: Map<id, { stage, lastSeenAt }>,
   *              advisories: Set<id>, advisoryAt: Map<type, epoch ms> }
   * Levels are 'off' | 'yellow' | 'red'; `peak` is the highest confirmed level
   * of the alert now running (null when none), so its відбій can be routed to
   * the chats that heard about it.
   */
  const states = new Map();
  let timer = null;
  let ticking = false;   // re-entrancy guard: periodic + wake() must not overlap
  let lastTickAt = 0;
  let wakeTimer = null;
  /**
   * Persisted state describes the moment the bot went down, so it is only
   * meaningful for the first tick that actually reads the feed. A region
   * subscribed hours later must seed silently, not be reconciled against a
   * state from before the restart.
   */
  let bootReconciled = false;

  /**
   * Reconciles the tracked high-priority threats for a region against the
   * current status, returning the events to announce. `seeding` records the
   * current set silently (first tick / restart) so nothing already in the sky
   * is re-announced.
   *
   * @returns {Array<{ stage: 'area'|'near'|'in', threat: object }>}
   */
  function trackThreats(tracked, status, seeding, t) {
    // Keep the strongest stage per id ("in" over "near" over "area").
    const byId = new Map();
    const consider = (threat, stage) => {
      // Advisories are handled by trackAdvisories: an approach cone and a
      // distance mean nothing for a warning about a place.
      if (!threat?.id || !prioritySet.has(threat.type) || threat.nature === 'advisory') return;
      const prev = byId.get(threat.id);
      if (!prev || STAGE_RANK[stage] > STAGE_RANK[prev.stage]) byId.set(threat.id, { threat, stage });
    };
    for (const threat of status.threatsIn) consider(threat, 'in');
    for (const threat of status.threatsNear) {
      if (threat.distanceKm <= liveAlertKm && isApproaching(threat)) consider(threat, 'near');
    }
    for (const threat of status.threatsArea ?? []) consider(threat, 'area');

    const events = [];
    for (const [id, { threat, stage }] of byId) {
      const prev = tracked.get(id);
      // The stage only ever rises: a target is news when it appears and when
      // it gets closer, never again for flickering back to a stage it already
      // reached (gone from one read, a heading that swung out of the cone).
      const best = prev && STAGE_RANK[prev.stage] >= STAGE_RANK[stage] ? prev.stage : stage;
      tracked.set(id, { stage: best, lastSeenAt: t });
      if (seeding) continue; // record silently the first time we see the region
      // A track no source has updated for a while is old news: it may already
      // be down. Recorded (so it can't fire later either), never announced.
      if (threat.stale) continue;
      if (!prev) events.push({ stage, threat });                                     // appeared
      else if (STAGE_RANK[stage] > STAGE_RANK[prev.stage]) events.push({ stage, threat }); // located / entered
    }
    // A track gone long enough has passed or been shot down; only then is its
    // id forgotten (see DEFAULT_THREAT_FORGET_MS).
    for (const [id, entry] of [...tracked]) {
      if (!byId.has(id) && t - entry.lastSeenAt > threatForgetMs) tracked.delete(id);
    }
    return events;
  }

  /**
   * Advisories that apply to the region: a warning positioned inside it (an
   * oblast-wide risk is placed at the oblast; a city one at the city). Nearby
   * advisories are ignored — a ballistic risk for Kharkiv is not news in Sumy.
   * Announced once per type per quiet window, regardless of how many track
   * ids the feed issues for it; the id set is still recorded so the same track
   * is never considered twice.
   *
   * @returns {Array<{ threat: object }>}
   */
  function trackAdvisories(state, status, seeding, t) {
    const events = [];
    const seen = new Set();
    for (const threat of status.threatsIn) {
      if (!threat?.id || threat.nature !== 'advisory' || !prioritySet.has(threat.type)) continue;
      seen.add(threat.id);
      const known = state.advisories.has(threat.id);
      state.advisories.add(threat.id);
      if (known) continue;
      // "Never announced" must not read as "announced at epoch 0": with a
      // small clock that would look like inside the quiet window.
      const last = state.advisoryAt.get(threat.type);
      if (seeding || (last != null && t - last < advisoryQuietMs)) {
        // Seeding: whatever is on the board at boot was already announced (or
        // is history). Either way the quiet window starts now, so a re-issued
        // id a minute after a restart is not a second warning.
        if (seeding) state.advisoryAt.set(threat.type, t);
        continue;
      }
      state.advisoryAt.set(threat.type, t);
      events.push({ threat });
    }
    for (const id of [...state.advisories]) if (!seen.has(id)) state.advisories.delete(id);
    return events;
  }

  async function runTick() {
    const regions = listRegions();
    if (!regions.length) {
      // Nobody is listening, so nothing we remember can be relied on later:
      // a region re-subscribed after an alert ended must seed, not announce
      // a відбій for an alert it left hours ago.
      states.clear();
      bootReconciled = true;
      return { skipped: 'no-subscribers', announced: [] };
    }

    const snapshot = await getSnapshot();
    if (!snapshot) return { skipped: 'stale', announced: [] };

    const geo = await getGeo();
    const t = now();
    const announced = [];
    const useInitial = !bootReconciled;
    bootReconciled = true;

    // Same reasoning per region: an unsubscribed region's state is dropped,
    // so its next subscriber starts from what is true then.
    const listed = new Set(regions.map(({ region }) => region.cacheKey));
    for (const key of [...states.keys()]) if (!listed.has(key)) states.delete(key);

    for (const { region, chatIds } of regions) {
      const status = buildRegionStatus({
        region,
        threats: snapshot.threats ?? [],
        alerts: snapshot.alerts ?? {},
        geo,
      });
      let state = states.get(region.cacheKey);
      const seeding = !state;
      const current = regionLevel(status, state && state.confirmedLevel !== 'off' ? state.confirmedLevel : null);
      const record = (level) => onStateChange?.(region.cacheKey, level !== 'off', t, level === 'off' ? null : level);
      const announce = (from, to, extra = {}) => {
        announced.push({
          kind: 'alert', region, chatIds, status,
          active: to !== 'off',
          level: to === 'off' ? null : to,
          previousLevel: from === 'off' ? null : from,
          // The alert's highest level, so a відбій reaches whoever heard the alert.
          peakLevel: to === 'off' ? state.peak ?? from : state.peak,
          ...extra,
        });
      };

      // ── Alert transition (тривога / level change / відбій) ──
      if (seeding) {
        const remembered = useInitial && initialStates ? initialStates[region.cacheKey] : null;
        // How long we were down decides; the state's own `at` only stands in
        // when there is no heartbeat to tell.
        const downSince = Number.isFinite(lastAliveAt) ? lastAliveAt : remembered?.at ?? 0;
        const usable =
          remembered &&
          typeof remembered.confirmed === 'boolean' &&
          t - downSince <= staleStateMs;
        // null: an alert was on but its level wasn't recorded (state written
        // before levels existed) — the one thing we can't compare against.
        const rememberedLevel = !usable
          ? undefined
          : !remembered.confirmed
            ? 'off'
            : remembered.level === 'yellow' || remembered.level === 'red' ? remembered.level : null;

        // A level the feed didn't state is not a rise over the one we knew.
        const seeded =
          status.alertActive && status.alertLevelKnown === false && (rememberedLevel === 'yellow' || rememberedLevel === 'red')
            ? rememberedLevel
            : current;
        state = {
          confirmedLevel: seeded,
          candidateLevel: seeded,
          candidateSince: t,
          peak: seeded === 'off' ? null : seeded,
          threats: new Map(),
          advisories: new Set(),
          advisoryAt: new Map(),
        };
        states.set(region.cacheKey, state);

        if (rememberedLevel === undefined) {
          record(seeded);
        } else if (rememberedLevel === null) {
          if (seeded === 'off') {
            // Held like any відбій below; unknown level counts as a full alert.
            state.confirmedLevel = 'red';
            state.peak = 'red';
          } else {
            record(seeded);
          }
        } else if (LEVEL_RANK[seeded] > LEVEL_RANK[rememberedLevel]) {
          // Тривога began, or went red, while we were down — a deploy during a
          // raid. The one case where the first tick must speak, and at once.
          record(seeded);
          announce(rememberedLevel, seeded, { missedWhileDown: true });
        } else if (LEVEL_RANK[seeded] < LEVEL_RANK[rememberedLevel]) {
          // Відбій (or red → yellow) while we were down. Even here it must
          // survive the confirmOffMs hold: the first read after boot is exactly
          // when a flapping feed or a half-warm stream is most likely, and a
          // premature all-clear is the costly mistake. Seed the old confirmed
          // state and let the normal hold logic announce it.
          state.confirmedLevel = rememberedLevel;
          state.peak = maxAlertLevel(rememberedLevel, seeded === 'off' ? null : seeded);
        }
      } else {
        if (current !== state.candidateLevel) {
          state.candidateLevel = current;
          state.candidateSince = t;
        }
        const rising = LEVEL_RANK[state.candidateLevel] > LEVEL_RANK[state.confirmedLevel];
        const requiredHoldMs = rising ? confirmOnMs : confirmOffMs;
        if (state.candidateLevel !== state.confirmedLevel && t - state.candidateSince >= requiredHoldMs) {
          const previous = state.confirmedLevel;
          const next = state.candidateLevel;
          state.confirmedLevel = next;
          if (next !== 'off') state.peak = maxAlertLevel(previous === 'off' ? null : state.peak, next);
          record(next);
          announce(previous, next);
          if (next === 'off') state.peak = null;
        }
      }

      // ── Live threat events (missiles / ballistics / …) ──
      let events = trackThreats(state.threats, status, seeding, t);
      let heldKab = 0;
      if (region.kind === 'oblast' && kabOblastQuietMs > 0 && events.some((e) => e.threat.type === 'kab')) {
        // Counted by target, not by event: a KAB already announced that only
        // gets located more precisely is not another bomb.
        const kabs = events.filter((e) => e.threat.type === 'kab');
        state.kabAnnounced ??= new Set();
        state.kabHeld ??= new Map();
        if (state.kabAt != null && t - state.kabAt < kabOblastQuietMs) {
          for (const e of kabs) {
            if (!state.kabAnnounced.has(e.threat.id)) state.kabHeld.set(e.threat.id, e.threat.count ?? 1);
          }
          events = events.filter((e) => e.threat.type !== 'kab');
        } else {
          state.kabAt = t;
          const now = new Set(kabs.map((e) => e.threat.id));
          for (const [id, count] of state.kabHeld) if (!now.has(id)) heldKab += count;
          state.kabHeld = new Map();
          state.kabAnnounced = now;
        }
      }
      if (events.length) {
        // One message per region per tick, even for several targets at once.
        announced.push({ kind: 'threat', region, chatIds, events, status, ...(heldKab ? { heldKab } : {}) });
      }

      // ── Advisories (a risk announced for the region, not an object) ──
      const advisories = trackAdvisories(state, status, seeding, t);
      if (advisories.length) {
        announced.push({ kind: 'advisory', region, chatIds, events: advisories, status });
      }
    }

    for (const event of announced) {
      try {
        await notify(event);
      } catch (err) {
        console.error(`[alert-watcher] notify failed for ${event.region.name}:`, err?.message ?? err);
      }
    }

    return { skipped: null, announced };
  }

  /**
   * Runs one tick, but never overlapping another. The periodic timer and wake()
   * both call this; a tick that arrives while one is in flight is dropped (the
   * running one already reflects the latest state by the time it reads it).
   */
  async function tick() {
    if (ticking) return { skipped: 'busy', announced: [] };
    ticking = true;
    lastTickAt = now();
    try {
      return await runTick();
    } finally {
      ticking = false;
    }
  }

  /**
   * Nudge the watcher to check soon — called when the stream reports changed
   * state. Coalesced to at most one triggered tick per minTickGapMs so a burst
   * of upserts during a raid doesn't become a burst of REST fetches.
   */
  function wake() {
    if (wakeTimer) return; // one already scheduled — it'll pick up the latest
    const delay = Math.max(0, minTickGapMs - (now() - lastTickAt));
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      tick().catch((err) => console.error('[alert-watcher] wake tick failed:', err?.message ?? err));
    }, delay);
    wakeTimer.unref?.();
  }

  return {
    tick,
    wake,
    snapshotStates: () => new Map([...states].map(([k, v]) => [k, {
      ...v,
      confirmed: v.confirmedLevel !== 'off',
      threats: new Map(v.threats),
      advisories: new Set(v.advisories),
      advisoryAt: new Map(v.advisoryAt),
    }])),
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((err) => console.error('[alert-watcher] tick failed:', err?.message ?? err));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
    },
  };
}

// ── Notification text ─────────────────────────────────────────────────────────

// Every notification ends the same way, so the eye lands on the map hint
// without reading. Two-space indented bullets under a title read as a list
// on a phone without the bullets colliding with the bold line above.
const mapHint = (region) => `🗺 Мапа: /map ${esc(region.name)}`;

// The feed's reason for the alert ("Ракетна загроза (червоний рівень)"), or the
// bare level when it named one without a reason; never a level it didn't state.
const alertReasonText = (status) => {
  const reasons = status?.alertReasons ?? [];
  if (reasons.length) return reasons.join(' · ');
  const words = status?.alertLevelKnown ? ALERT_LEVEL_WORDS[status.alertLevel] : '';
  return words ? words[0].toUpperCase() + words.slice(1) : '';
};

const LEVEL_UP = { yellow: 1, red: 2 };

/** Raions named before "та ще N": enough to find yours, short enough for a phone. */
const MAX_RAIONS_NAMED = 5;

/**
 * For an oblast subscription whose alert covers only some districts, which
 * ones. "Тривога — Київщина" read as the whole oblast, so people in the
 * districts that were quiet went to the shelter and the ones under the alert
 * couldn't tell it was theirs.
 */
function alertedRaionsLine(status) {
  if (status?.alertScope !== 'raions') return '';
  const names = [...new Set((status.alertedRaions ?? []).map((r) => String(r?.name ?? r?.key ?? '').trim()).filter(Boolean))];
  if (!names.length) return '';
  const shown = names.slice(0, MAX_RAIONS_NAMED).map(esc).join(', ');
  const more = names.length > MAX_RAIONS_NAMED ? ` ${i(`та ще ${names.length - MAX_RAIONS_NAMED}`)}` : '';
  return `📍 Лише ${names.length === 1 ? 'район' : 'райони'}: ${shown}${more}`;
}

/**
 * Telegram-HTML text for an alert transition: тривога starting, a running
 * alert changing level, відбій. A level change is its own message because it
 * is its own instruction — red means everyone to the shelter, yellow means the
 * alert goes on without that.
 */
export function formatAlertNotification({ region, active, level, previousLevel, status }) {
  if (!active) {
    return `🟢 ${b('Відбій тривоги')} — ${b(region.name)}`;
  }

  const current = level ?? status?.alertLevel ?? 'red';
  const emoji = ALERT_LEVEL_EMOJI[current] ?? ALERT_LEVEL_EMOJI.red;
  // "Червоний рівень" only when the feed said so (see CLAUDE.md, alert levels).
  const levelStated = status?.alertLevelKnown !== false;
  const lines = [];
  if (levelStated && previousLevel && LEVEL_UP[current] > LEVEL_UP[previousLevel]) {
    lines.push(`${emoji} ${b('Червоний рівень')} — ${b(region.name)}`);
    lines.push('Тривогу посилено до червоного рівня.');
  } else if (levelStated && previousLevel && LEVEL_UP[current] < LEVEL_UP[previousLevel]) {
    lines.push(`${emoji} ${b('Жовтий рівень')} — ${b(region.name)}`);
    lines.push('Тривогу знижено до жовтого рівня — вона триває.');
  } else {
    const since = fmtKyivTime(status?.alertSince);
    lines.push(`${emoji} ${b('Повітряна тривога')} — ${b(region.name)}${since ? ` ${i(`з ${since}`)}` : ''}`);
  }
  const raionLine = alertedRaionsLine(status);
  if (raionLine) lines.push(raionLine);
  const reason = alertReasonText(status);
  if (reason) lines.push(i(reason));

  const threats = status?.threatsIn ?? [];
  if (threats.length) {
    // Group sizes, not markers: «Група БпЛА (5+)» is five drones on one track.
    const summary = new Map();
    for (const threat of threats) summary.set(threat.name, (summary.get(threat.name) ?? 0) + (threat.count ?? 1));
    lines.push('');
    lines.push('⚠️ У регіоні:');
    for (const [name, count] of summary) lines.push(`  • ${esc(name)} ×${count}`);
  }

  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

const threatWhere = ({ stage, threat }) => {
  // An area-only target has an oblast and nothing else — no "над", no "~N км".
  // The oblast name is nominative, so it can't follow "на"; it stands alone.
  if (stage === 'area') return `${threat.sourceRegion || threat.locality || 'область'} · точне місце невідоме`;
  // `destination` means the feed's point is where the target is heading, so
  // "над Обухів" would put it overhead a town it hasn't reached yet.
  const heading = threat.destination && threat.locality ? `курсом на ${threat.locality}` : '';
  if (stage === 'in') {
    if (heading) return heading;
    if (!threat.locality) return 'у регіоні';
    return threat.approx ? `у районі ${threat.locality}` : `над ${threat.locality}`;
  }
  const dir = threat.direction ? ` на ${threat.direction}` : '';
  const course = !heading && threat.headingWord ? `, курс ${threat.headingWord}` : '';
  const place = heading ? ` · ${heading}` : threat.locality ? ` · ${threat.locality}` : '';
  return `${formatDistance(threat.distanceKm, threat.uncertaintyKm)}${dir}${course}${place}`;
};
// threatWhere builds from feed strings (locality); escaped at the one place it is used.

// KABs held back by the oblast throttle since the last message, so the count
// isn't lost — just not said one by one.
const heldKabLine = (n) => (n > 0 ? [i(`Також ${n} КАБ по області з попереднього повідомлення.`)] : []);

// "Ракета ×3" when one track is a salvo.
const targetName = (threat) => (threat.count > 1 ? `${threat.name} ×${threat.count}` : threat.name);

/**
 * Ukrainian text for one or more live threat events in a region. A single
 * missile is one urgent line; several at once are summarised so a raid is one
 * message per region per tick, not a burst.
 */
export function formatThreatNotification({ region, events, heldKab = 0 }) {
  // Urgency marker, distinct from the threat's own type emoji (so a missile
  // isn't "🚀 🚀"): 🚨 once something is overhead, ⚠️ while it's inbound.
  const anyIn = events.some((e) => e.stage === 'in');
  const head = anyIn ? '🚨' : '⚠️';

  if (events.length === 1) {
    const e = events[0];
    // "in" already reads "над <locality>"; don't prefix it again.
    const lead = { near: 'наближається:', area: 'по області:' }[e.stage];
    const detail = lead ? `${i(lead)} ${esc(threatWhere(e))}` : esc(threatWhere(e));
    return [
      `${head} ${e.threat.emoji} ${b(`${targetName(e.threat)} — ${region.name}`)}`,
      detail,
      ...heldKabLine(heldKab),
      '',
      mapHint(region),
    ].join('\n');
  }

  const lines = [`${head} ${b(region.name)}: ${events.length} ${pluralTargets(events.length)}`];
  for (const e of events.slice(0, 6)) {
    lines.push(`  • ${e.threat.emoji} ${b(targetName(e.threat))} — ${esc(threatWhere(e))}`);
  }
  if (events.length > 6) lines.push(`  ${i(`…та ще ${events.length - 6}`)}`);
  lines.push(...heldKabLine(heldKab));
  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

/**
 * Ukrainian text for advisories in a region. Deliberately not urgent-sounding:
 * it says a risk was announced, quotes NEPTUN's own explanation when there is
 * one, and states plainly that nothing has been launched — the sentence that
 * was missing when "Балістика — Київ, наближається" went out for a warning.
 */
export function formatAdvisoryNotification({ region, events }) {
  const lines = [];
  for (const { threat } of events.slice(0, 4)) {
    lines.push(`⚠️ ${threat.emoji} ${b(`${threat.name} — ${region.name}`)}`);
    const explanation = String(threat.explanationShort ?? '').trim();
    if (explanation) lines.push(i(explanation.length > 200 ? `${explanation.slice(0, 199)}…` : explanation));
  }
  lines.push('');
  lines.push('Це попередження про ризик, а не зафіксований пуск. Стежте за тривогою у своєму районі.');
  lines.push('');
  lines.push(mapHint(region));
  return lines.join('\n');
}

function pluralTargets(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'ціль';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'цілі';
  return 'цілей';
}
