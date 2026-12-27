/**
 * One message per attack, kept current.
 *
 * A warning stayed in the chat exactly as it was sent: «наближається, ~90 км»
 * was still there an hour after the missile had passed, each stage of the
 * same target added another message under it, and nothing ever said how it
 * ended. With this on, the newest warning a chat got for a region is edited in
 * place: where each target it was told about is now, and at the end «ціль
 * пройшла» or «зникла з даних».
 *
 * What keeps that safe:
 *
 *   - An edit makes no sound. So nothing here decides what people are told:
 *     whenever a threat grows, the watcher sends a new message with a sound,
 *     exactly as without this module. The board only follows.
 *   - Edits spend the same Telegram budget as warnings. They are capped per
 *     second across all chats, skipped entirely while the sender has anything
 *     queued, and stopped for as long as Telegram asks after a 429.
 *   - "Gone" is what the data says — the feed stopped listing the target —
 *     never "shot down", and the closing line says it is not an all-clear.
 *   - The siren line of the warning is replaced at every edit: kept as sent, it
 *     would say «не оголошена» long after the siren went on.
 *   - A chat's board lists only the targets that chat was warned about. Chats
 *     differ by mode and categories; a line with no warning behind it would be
 *     a warning delivered silently.
 */

import { esc, i } from './telegramFormat.js';
import { fmtKyivTime } from './regionContext.js';
import { formatEtaTo } from './kinematics.js';

/** Telegram allows roughly one edit of a message per few seconds; a minute's
 * worth of change is what a person reads anyway. */
export const DEFAULT_MIN_EDIT_MS = 20_000;
/** Across all chats. Far under the ~30/s the bot may send, most of which must
 * stay free for warnings. */
export const DEFAULT_MAX_EDITS_PER_SEC = 5;
/** A message followed for this long is let go: no raid's single warning stays
 * the newest for three hours, and an entry must not live for ever. */
export const DEFAULT_MAX_AGE_MS = 3 * 60 * 60_000;
/** A target missing from a tick is only called gone after this long, so a
 * warning delivered between two ticks is not closed by the older one. */
export const DEFAULT_MISSING_GRACE_MS = 15_000;

const MAX_LINES = 8;
const RULE = '———';

const nameOf = (t) => `${t.emoji ? `${t.emoji} ` : ''}${esc(t.count > 1 ? `${t.name} ×${t.count}` : t.name || 'Ціль')}`;

function whereNow(t) {
  if (t.state === 'passed') return 'ціль пройшла';
  if (t.state === 'gone') return 'зникла з даних';
  // Its list is missing: where it was is not where it is.
  if (t.unseen) return 'дані про цілі недоступні';
  if (t.stage === 'in') {
    if (t.destination && t.locality) return `курсом на ${esc(t.locality)}`;
    const eta = formatEtaTo(t);
    return `у регіоні${eta ? `, ${eta}` : ''}`;
  }
  if (t.stage === 'dest') return t.locality ? `курсом на ${esc(t.locality)}` : 'курсом на регіон';
  if (t.stage === 'area') return 'по області, точне місце невідоме';
  // The watcher marks a target the feed gives no course for; the board must
  // not claim an approach the first message was careful not to.
  const lead = t.courseUnknown ? 'курс невідомий' : t.stage === 'far' ? 'на курсі, ще далеко' : 'наближається';
  const distance = Number.isFinite(t.distanceKm) ? `, ~${Math.round(t.distanceKm)} км` : '';
  const eta = formatEtaTo(t);
  return `${lead}${distance}${eta ? `, ${eta}` : ''}`;
}

/** The lines that carry meaning — compared to decide whether an edit is due. */
function boardLines(targets) {
  // What is still coming first; what is over, last.
  const order = { active: 0, passed: 1, gone: 2 };
  const sorted = [...targets].sort((a, b) => (order[a.state] ?? 0) - (order[b.state] ?? 0));
  const lines = sorted.slice(0, MAX_LINES).map((t) => `${t.state === 'active' ? '' : '▫️ '}${nameOf(t)}: ${whereNow(t)}`);
  if (sorted.length > MAX_LINES) lines.push(i(`…та ще ${sorted.length - MAX_LINES}`));
  return lines;
}

/**
 * The part appended under the original warning.
 * @param {object} args
 * @param {Array} args.targets entries from the watcher's onLive
 * @param {number} args.at when that picture was true, epoch ms
 * @param {boolean} [args.final] every target is over — add the closing line
 */
export function formatLiveBoard({ targets, at, final = false }) {
  const lines = [RULE, i(`🔄 Оновлено: ${fmtKyivTime(new Date(at).toISOString())}`), ...boardLines(targets)];
  if (final) {
    lines.push(i('Цих цілей більше немає в даних моніторингу. Це не відбій: орієнтуйтесь на офіційну тривогу.'));
  }
  return lines.join('\n');
}

// The text as sent, with its siren line brought up to date; '' takes it out.
// Without a newer line (`undefined`) the text stands.
const withSiren = (text, sent, current) => {
  if (!sent || current === undefined) return text;
  return current ? text.replace(sent, () => current) : text.replace(`\n${sent}`, () => '');
};

const errorDescription = (err) =>
  String(err?.response?.body?.description ?? err?.description ?? err?.message ?? '').toLowerCase();
const errorStatus = (err) => err?.response?.statusCode ?? err?.response?.body?.error_code ?? err?.statusCode ?? null;
const retryAfterMs = (err) => {
  const seconds = err?.response?.body?.parameters?.retry_after ?? err?.retry_after;
  return Number.isFinite(seconds) ? seconds * 1000 : null;
};

/**
 * @param {object} deps
 * @param {(call: {chatId: number|string, messageId: number, text: string}) => Promise<any>} deps.edit
 * @param {() => boolean} [deps.busy] true while warnings are waiting to be sent
 */
export function createLiveMessages({
  edit,
  busy = () => false,
  minEditMs = DEFAULT_MIN_EDIT_MS,
  maxEditsPerSec = DEFAULT_MAX_EDITS_PER_SEC,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  missingGraceMs = DEFAULT_MISSING_GRACE_MS,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (typeof edit !== 'function') throw new Error('edit is required');

  /** `${chatId}|${regionKey}` → the newest warning that chat got for the region. */
  const entries = new Map();
  /** regionKey → the last picture the watcher gave, for retries between ticks. */
  const lastTick = new Map();
  /** Older messages that showed a board and now have to point at the newer one. */
  let retiring = [];
  let pausedUntil = 0;
  let tokens = maxEditsPerSec;
  let tokensAt = now();

  const keyOf = (chatId, regionKey) => `${chatId}|${regionKey}`;

  function takeToken() {
    const t = now();
    tokens = Math.min(maxEditsPerSec, tokens + ((t - tokensAt) / 1000) * maxEditsPerSec);
    tokensAt = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  }

  /**
   * A threat warning was delivered: follow it. A newer one for the same chat
   * and region takes the board over, with every target still being followed.
   */
  function track({ chatId, region, messageId, text, ids, siren = '' }) {
    const list = [...new Set((ids ?? []).map(String))];
    if (chatId == null || !region || !Number.isFinite(Number(messageId)) || !text || !list.length) return;
    const key = keyOf(chatId, region);
    const t = now();
    const previous = entries.get(key);
    const targets = new Map();
    if (previous) {
      for (const [id, known] of previous.targets) if (known.state === 'active') targets.set(id, known);
      // A message that never grew a board stands as it was sent; one that did
      // would otherwise keep a picture that stops moving.
      // Nothing will refresh it again, so it keeps no word on the siren.
      if (previous.lastBody != null) {
        retiring.push({ chatId, messageId: previous.messageId, base: withSiren(previous.base, previous.siren, '') });
      }
    }
    for (const id of list) if (!targets.has(id)) targets.set(id, { id, name: '', emoji: '', count: 1, state: 'active', seenAt: t });
    entries.set(key, { chatId, region, messageId: Number(messageId), base: text, siren, targets, trackedAt: t, lastEditAt: t, lastBody: null });
  }

  /** What this chat's targets look like in a tick; null when the tick predates the message. */
  function viewOf(entry, tick) {
    if (tick.at < entry.trackedAt) return null;
    const byId = new Map((tick.targets ?? []).map((target) => [String(target.id), target]));
    const view = [];
    for (const [id, known] of entry.targets) {
      const current = byId.get(id);
      if (current) {
        Object.assign(known, current, { id, seenAt: tick.at, described: true });
      } else if (known.described && known.state === 'active' && tick.at - known.seenAt > missingGraceMs) {
        // The watcher no longer lists it at all: it forgot the target.
        known.state = 'gone';
      }
      // A target the watcher has never described is not on the board: its
      // absence from the picture says nothing about the target, and «зникла
      // з даних» for something still in the air is the worst line to invent.
      if (known.described) view.push(known);
    }
    return view;
  }

  async function attempt(call) {
    try {
      await edit(call);
      return 'ok';
    } catch (err) {
      const description = errorDescription(err);
      if (description.includes('message is not modified')) return 'ok';
      const wait = retryAfterMs(err);
      if (errorStatus(err) === 429 || wait != null) {
        // Telegram's own number, and half as much again: edits are the first
        // thing to give up when the bot is near its limits.
        pausedUntil = now() + Math.max(5_000, (wait ?? 30_000) * 1.5);
        return 'paused';
      }
      if (
        errorStatus(err) === 403 ||
        description.includes('message to edit not found') ||
        description.includes("message can't be edited") ||
        description.includes('message_id_invalid') ||
        description.includes('chat not found')
      ) {
        return 'lost';
      }
      log.warn?.('[live-messages] edit failed:', err?.message ?? err);
      return 'failed';
    }
  }

  async function run(ticks) {
    const t = now();
    if (t < pausedUntil || busy()) return 0;
    let edits = 0;

    for (const item of retiring.splice(0)) {
      if (t < pausedUntil) break;
      if (!takeToken()) {
        retiring.push(item);
        continue;
      }
      const result = await attempt({
        chatId: item.chatId,
        messageId: item.messageId,
        text: `${item.base}\n\n${RULE}\n${i('Далі — у новішому повідомленні нижче.')}`,
      });
      if (result === 'ok') edits += 1;
      if (result === 'paused') retiring.push(item);
    }

    // One message is edited no more often than the whole set can afford.
    const interval = Math.max(minEditMs, (entries.size / maxEditsPerSec) * 2_000);
    const due = [];
    for (const [key, entry] of entries) {
      if (t - entry.trackedAt > maxAgeMs) {
        entries.delete(key);
        continue;
      }
      const tick = ticks.get(entry.region);
      if (!tick || (tick.chatIds && !tick.chatIds.some((id) => String(id) === String(entry.chatId)))) continue;
      const view = viewOf(entry, tick);
      if (!view || !view.length) continue;
      const final = view.every((target) => target.state !== 'active');
      // A siren that changed is a change too.
      const body = [tick.siren ?? '', ...boardLines(view)].join('\n');
      if (!final && (body === entry.lastBody || t - entry.lastEditAt < interval)) continue;
      due.push({ key, entry, view, final, body, at: tick.at, siren: tick.siren });
    }
    // Endings first (each is the last word on its message), then whoever has
    // waited longest.
    due.sort((a, b) => Number(b.final) - Number(a.final) || a.entry.lastEditAt - b.entry.lastEditAt);

    for (const { key, entry, view, final, body, at, siren } of due) {
      if (now() < pausedUntil) break;
      if (!takeToken()) break;
      const result = await attempt({
        chatId: entry.chatId,
        messageId: entry.messageId,
        text: `${withSiren(entry.base, entry.siren, siren)}\n\n${formatLiveBoard({ targets: view, at, final })}`,
      });
      entry.lastEditAt = now();
      if (result === 'ok') {
        edits += 1;
        entry.lastBody = body;
        if (final && entries.get(key) === entry) entries.delete(key);
      } else if (result === 'lost') {
        if (entries.get(key) === entry) entries.delete(key);
      }
    }
    return edits;
  }

  // One pass at a time: two overlapping passes would edit the same message twice.
  let running = Promise.resolve(0);
  const serial = (ticks) => {
    running = running.then(() => run(ticks), () => run(ticks));
    return running;
  };

  /** The watcher's picture for one region (its onLive). Resolves to the number of edits made. */
  function update({ region, chatIds, targets, at, siren }) {
    const key = region?.cacheKey ?? region;
    if (!key) return Promise.resolve(0);
    const tick = { chatIds: chatIds ?? null, targets: targets ?? [], at: at ?? now(), siren };
    lastTick.set(key, tick);
    if (![...entries.values()].some((entry) => entry.region === key) && !retiring.length) return Promise.resolve(0);
    return serial(new Map([[key, tick]]));
  }

  /**
   * Retry what the last pictures still owe — an ending held back because the
   * sender was busy has no later tick to ride on once the targets are gone.
   */
  function flush() {
    if (!entries.size && !retiring.length) {
      lastTick.clear();
      return Promise.resolve(0);
    }
    return serial(lastTick);
  }

  /** A chat left or unsubscribed: stop following its messages. */
  function forget(chatId, regionKey = null) {
    for (const [key, entry] of entries) {
      if (String(entry.chatId) === String(chatId) && (regionKey == null || entry.region === regionKey)) entries.delete(key);
    }
    retiring = retiring.filter((item) => String(item.chatId) !== String(chatId));
  }

  return { track, update, flush, forget, size: () => entries.size };
}

/** Off unless asked for by name: an edited warning is new behaviour in every chat. */
export const liveMessagesEnabled = (value) => /^(1|on|true|yes)$/i.test(String(value ?? '').trim());

/**
 * Start following a message the sender has just delivered, if it is a target
 * warning. Only here is its Telegram id known. Returns whether it was taken.
 */
export function trackSent(live, sent, telegramMessage) {
  const meta = sent?.meta;
  const messageId = telegramMessage?.message_id;
  // `live: false`: a warning about targets the watcher's picture does not
  // cover (drones) stays as it was sent.
  if (!live || meta?.kind !== 'threat' || meta.live === false || !meta.region || messageId == null) return false;
  const ids = (meta.ids ?? []).map(String).filter(Boolean);
  if (!ids.length) return false;
  live.track({ chatId: sent.chatId, region: meta.region, messageId, text: sent.text, ids, siren: meta.siren });
  return true;
}
