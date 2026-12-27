/**
 * A salvo on one city, as one target.
 *
 * Kontur lists each ballistic missile and each guided bomb as an entry of its
 * own, placed where it is going. Shown one by one, seven on Київ were seven
 * identical lines and seven markers on one point: one attack that looked like
 * dozens of missiles.
 *
 * For what is shown only. The watchers, the attack, target presence, the night
 * log and the fingerprint go by ids and must go on seeing every entry.
 */

import { groupSize, isAreaOnly, threatClass, threatDisplayName, threatNature } from './threatMeta.js';
import { identifyWeapon } from './weapons.js';
import { lastSeenAt } from './threatFreshness.js';

// Takes feed threats and the entries of buildRegionStatus, which carry their
// nature, shown name and report time already worked out.
const natureOf = (t) => t.nature ?? threatNature(t);
const shownName = (t) => (t.nature ? t.name : `${threatDisplayName(t)} ${identifyWeapon(t)?.name ?? ''}`);
const reportedAt = (t) => (t.seenAt ?? lastSeenAt(t)) || 0;

/** Is the point of this target where it is going, with an object on its way there? */
export const isAimed = (t) => t?.destination === true && !isAreaOnly(t) && natureOf(t) !== 'advisory';

/**
 * Aimed entries that are the same thing going to the same place, as one entry
 * with their sum in `count`: the newest report of them, at the place of the
 * first. Everything else comes back as it was. The input is not changed.
 */
export function joinSalvos(threats = []) {
  const out = [];
  const places = new Map();
  for (const t of threats) {
    if (!isAimed(t)) {
      out.push(t);
      continue;
    }
    // The class too: it decides colour and speed, so two that differ are never one.
    const key = JSON.stringify([threatClass(t), shownName(t), t.locality || [t.lat, t.lon], t.stale === true]);
    const at = places.get(key);
    if (at === undefined) {
      places.set(key, out.length);
      out.push(t);
      continue;
    }
    const held = out[at];
    const newest = reportedAt(t) > reportedAt(held) ? t : held;
    out[at] = { ...newest, count: groupSize(held) + groupSize(t) };
  }
  return out;
}
