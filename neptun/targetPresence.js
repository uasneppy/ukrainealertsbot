// Whether the targets of a queued warning are gone — the one question that
// lets the sender withhold a warning, so it is answered as cautiously as the
// data allows.
//
// The watcher reads two sources: the socket, first with the news, and the REST
// snapshot, authoritative and a few seconds behind. Either can lack a target
// the other has: the socket when it missed an upsert (its heartbeats keep it
// looking fresh), REST while it lags. So absence from one of them proves
// nothing. A target counts as gone only when an authoritative read lacks it,
// that read came well after any source last listed it and after the warning
// was queued, and nothing has listed it since.

const DEFAULT_SETTLE_MS = 10_000;
const DEFAULT_FORGET_MS = 10 * 60_000;

/**
 * @param {object} [options]
 * @param {number} [options.settleMs]  how much later than the last listing an
 *   authoritative read must be before its silence counts (covers REST lag)
 * @param {number} [options.forgetMs]  how long an unlisted target is remembered
 * @param {() => number} [options.now]
 */
export function createTargetPresence({
  settleMs = DEFAULT_SETTLE_MS,
  forgetMs = DEFAULT_FORGET_MS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, number>} id → when a source last listed it */
  const listedAt = new Map();
  let authoritativeAt = null;

  /** One read of a source: the ids it lists, and whether it is the REST snapshot. */
  function observe({ ids = [], at = now(), authoritative = false } = {}) {
    for (const id of ids) listedAt.set(String(id), at);
    if (!authoritative) return;
    authoritativeAt = at;
    for (const [id, seen] of listedAt) {
      if (at - seen > forgetMs) listedAt.delete(id);
    }
  }

  /**
   * True only when every one of `ids` is known to be gone. `since` is when the
   * warning was queued: a read older than the warning says nothing about it.
   */
  function gone(ids, { since = 0 } = {}) {
    if (authoritativeAt == null || !Array.isArray(ids) || ids.length === 0) return false;
    return ids.every((id) => {
      const last = Math.max(since, listedAt.get(String(id)) ?? -Infinity);
      return authoritativeAt - last >= settleMs;
    });
  }

  /** The same source, with every snapshot it returns observed on the way. */
  function watching(source) {
    return {
      async get() {
        const snapshot = await source.get();
        if (snapshot) {
          observe({
            ids: (snapshot.threats ?? []).map((t) => t?.id).filter((id) => id != null),
            at: now(),
            authoritative: snapshot.source === 'api',
          });
        }
        return snapshot;
      },
    };
  }

  return { observe, gone, watching, size: () => listedAt.size };
}
