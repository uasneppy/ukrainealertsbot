/**
 * How old a threat may be and still be shown as "now".
 *
 * NEPTUN keeps a track in its /threats list until its sources go quiet for a
 * while, and its own map handles that on the client: the SDK fades a track
 * whose `updatedAt` is older than STALE_AFTER_SECONDS (7 min) and only flies it
 * forward for a type-dependent horizon (a ballistic for 1.5 min, a Shahed for
 * 12). The bot used to take the list as-is, so a ballistic missile that hit
 * or was shot down twenty minutes ago still sat on the map, still counted as
 * "у регіоні", still filled the caption — "it shows threats that are no
 * longer there".
 *
 * So every live read goes through here (liveState.js): a track NEPTUN marks
 * resolved, or one silent for longer than its type can plausibly stay in the
 * air unreported, is dropped; one that is merely quiet is kept but flagged
 * `stale`, which the map draws faded and the text marks with its age.
 *
 * The windows are per type because the physics are: a ballistic missile is in
 * the air for minutes, a Shahed for hours, and channels report the slow ones
 * far less often. They are deliberately longer than NEPTUN's fly horizon —
 * hiding a threat that is still inbound is a far worse failure than showing
 * one a few minutes too long.
 */

const MIN = 60_000;

/**
 * staleMs — quiet for this long: still shown, but faded and with its age.
 * dropMs  — quiet for this long: gone. Past this NEPTUN's own map no longer
 *           moves it either, and no source has said anything about it.
 */
export const FRESHNESS_BY_TYPE = {
  ballistic: { staleMs: 3 * MIN, dropMs: 8 * MIN },
  kab: { staleMs: 5 * MIN, dropMs: 12 * MIN },
  missile: { staleMs: 7 * MIN, dropMs: 20 * MIN },
  mig31k: { staleMs: 10 * MIN, dropMs: 30 * MIN },
  uav: { staleMs: 15 * MIN, dropMs: 35 * MIN },
  fpv: { staleMs: 10 * MIN, dropMs: 25 * MIN },
  recon: { staleMs: 15 * MIN, dropMs: 35 * MIN },
  unknown: { staleMs: 10 * MIN, dropMs: 25 * MIN },
};

const windowFor = (type) =>
  FRESHNESS_BY_TYPE[String(type ?? '').toLowerCase()] ?? FRESHNESS_BY_TYPE.unknown;

/** Last time any source said something about the track, epoch ms, or NaN. */
export function lastSeenAt(threat) {
  const updated = Date.parse(threat?.updatedAt ?? '');
  const confirmed = Date.parse(threat?.confirmedAt ?? '');
  if (Number.isFinite(updated) && Number.isFinite(confirmed)) return Math.max(updated, confirmed);
  return Number.isFinite(updated) ? updated : confirmed;
}

/** Milliseconds since the track was last updated; null when it carries no time. */
export function threatAgeMs(threat, now = Date.now()) {
  const at = lastSeenAt(threat);
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

/**
 * @returns {'live'|'stale'|'gone'}
 * A track without any timestamp is 'live': we can't age what isn't dated, and
 * dropping it would hide a threat on a feed-format change.
 */
export function threatFreshness(threat, now = Date.now()) {
  if (!threat || typeof threat !== 'object') return 'gone';
  const status = String(threat.status ?? '').toLowerCase();
  if (status === 'resolved') return 'gone';
  const age = threatAgeMs(threat, now);
  const { staleMs, dropMs } = windowFor(threat.type);
  if (age != null && age > dropMs) return 'gone';
  if (status === 'stale') return 'stale';
  if (age != null && age > staleMs) return 'stale';
  return 'live';
}

/**
 * The threats that still belong on a "right now" answer. Stale ones come back
 * as copies with `stale: true`; live ones are returned untouched (and any
 * `stale` flag a previous pass set is cleared, so a track that was updated
 * again is live again).
 */
export function freshThreats(threats, now = Date.now()) {
  const out = [];
  for (const t of threats ?? []) {
    const state = threatFreshness(t, now);
    if (state === 'gone') continue;
    if (state === 'stale') out.push(t.stale === true ? t : { ...t, stale: true });
    else if (t.stale) {
      const { stale, ...rest } = t; // eslint-disable-line no-unused-vars
      out.push(rest);
    } else out.push(t);
  }
  return out;
}

/** "щойно", "3 хв тому", "1 год 5 хв тому" — for labels and prompts. */
export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.round(ms / MIN);
  if (minutes < 1) return 'щойно';
  if (minutes < 60) return `${minutes} хв тому`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} год ${m} хв тому` : `${h} год тому`;
}
