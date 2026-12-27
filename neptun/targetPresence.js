// Whether the targets of a queued warning are gone — the one question that
// lets the sender withhold a warning, so it is answered as cautiously as the
// data allows.
//
// Each read of the live snapshot lists what the sources had at that moment, and
// can lack a target that is still coming: a source leaves a track out of one
// answer and lists it again in the next, or an endpoint is missing altogether.
// So one absence proves nothing. A target counts as gone only when an
// authoritative read lacks it, that read came well after it was last listed and
// after the warning was queued, and nothing has listed it since.
//
// A read is authoritative one list at a time: a read without an endpoint says
// nothing about the targets that come from it.

const DEFAULT_SETTLE_MS = 10_000;
const DEFAULT_FORGET_MS = 10 * 60_000;

/**
 * @param {object} [options]
 * @param {number} [options.settleMs]  how much later than the last listing an
 *   authoritative read must be before its silence counts (covers a track that
 *   drops out of one answer and returns)
 * @param {number} [options.forgetMs]  how long an unlisted target is remembered
 * @param {() => number} [options.now]
 */
export function createTargetPresence({
  settleMs = DEFAULT_SETTLE_MS,
  forgetMs = DEFAULT_FORGET_MS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, {at: number, endpoint: string|undefined}>} id → its last listing */
  const listed = new Map();
  let authoritativeAt = null;
  let missingThen = [];

  /**
   * One read of the sources: the ids it lists, whether it can prove an absence,
   * and if so which endpoints it could not read. `endpoints` goes with `ids`.
   */
  function observe({ ids = [], endpoints = [], at = now(), authoritative = false, missing = [] } = {}) {
    ids.forEach((id, n) => {
      const key = String(id);
      listed.set(key, { at, endpoint: endpoints[n] ?? listed.get(key)?.endpoint });
    });
    if (!authoritative) return;
    authoritativeAt = at;
    missingThen = missing;
    for (const [id, seen] of listed) {
      if (at - seen.at > forgetMs) listed.delete(id);
    }
  }

  // An id whose endpoint is not known could belong to any missing one.
  const covered = (endpoint) => (endpoint ? !missingThen.includes(endpoint) : missingThen.length === 0);

  /**
   * True only when every one of `ids` is known to be gone. `since` is when the
   * warning was queued: a read older than the warning says nothing about it.
   */
  function gone(ids, { since = 0 } = {}) {
    if (authoritativeAt == null || !Array.isArray(ids) || ids.length === 0) return false;
    return ids.every((id) => {
      const seen = listed.get(String(id));
      const last = Math.max(since, seen?.at ?? -Infinity);
      return covered(seen?.endpoint) && authoritativeAt - last >= settleMs;
    });
  }

  /** The same source, with every snapshot it returns observed on the way. */
  function watching(source) {
    return {
      async get() {
        const snapshot = await source.get();
        if (snapshot) {
          const threats = (snapshot.threats ?? []).filter((t) => t?.id != null);
          observe({
            ids: threats.map((t) => t.id),
            endpoints: threats.map((t) => t.endpoint),
            at: now(),
            authoritative: snapshot.source === 'api' || snapshot.source === 'live',
            missing: snapshot.missing ?? [],
          });
        }
        return snapshot;
      },
    };
  }

  return { observe, gone, watching, size: () => listed.size };
}
