/**
 * Per-chat memory of which live targets a chat was already told about.
 *
 * The watcher reasons per region, so a chat subscribed to both «Київ» and
 * «Київщина» got the same missile twice — "наближається до Київщини" and a
 * moment later "наближається до Києва" — the same object at the same stage,
 * announced by each region in turn. Within a short window one of them is the
 * warning and the other is the bot repeating itself.
 *
 * A *later* stage still goes through: "над Києвом" after "наближається" is
 * new, whichever region says it.
 */

export const DEFAULT_TARGET_DEDUPE_MS = 10 * 60 * 1000;

// The watcher's own order: «по області» (no position), «на курсі, ще
// далеко», «наближається», «курсом на <місто>», «над».
const STAGE_RANK = { area: 1, far: 2, near: 3, dest: 4, in: 5 };

export function createTargetDedupe({ windowMs = DEFAULT_TARGET_DEDUPE_MS, now = () => Date.now() } = {}) {
  /** chatId → Map<threat id, { rank, at }> */
  const told = new Map();

  function prune(byId, t) {
    for (const [id, entry] of byId) if (t - entry.at >= windowMs) byId.delete(id);
  }

  /**
   * The events this chat hasn't heard yet, recording them as heard. Events
   * with no threat id can't be matched and always pass.
   */
  function filter(chatId, events) {
    const t = now();
    const id = String(chatId);
    let byId = told.get(id);
    if (!byId) told.set(id, (byId = new Map()));
    prune(byId, t);
    const fresh = [];
    for (const event of events) {
      const threatId = event?.threat?.id;
      const rank = STAGE_RANK[event?.stage] ?? 0;
      if (threatId == null) {
        fresh.push(event);
        continue;
      }
      const prev = byId.get(threatId);
      if (prev && prev.rank >= rank) continue;
      byId.set(threatId, { rank, at: t });
      fresh.push(event);
    }
    if (byId.size === 0) told.delete(id);
    return fresh;
  }

  /**
   * Takes back what `filter` recorded for a message that was never delivered
   * (expired in the queue, failed, withheld as stale). Only the exact stage
   * that message carried: a later stage the chat did receive stays told.
   */
  function forget(chatId, events) {
    const id = String(chatId);
    const byId = told.get(id);
    if (!byId) return;
    for (const event of events ?? []) {
      const threatId = event?.threat?.id;
      if (threatId == null) continue;
      const rank = STAGE_RANK[event?.stage] ?? 0;
      if (byId.get(threatId)?.rank === rank) byId.delete(threatId);
    }
    if (byId.size === 0) told.delete(id);
  }

  return { filter, forget };
}
