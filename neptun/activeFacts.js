/**
 * Drone launches, ballistic alerts and a MiG-31K in the air, as lines for any
 * answer.
 *
 * None is a target: a launch has a place it left from and no course, an alert
 * is a warning with no object behind it, and the carrier is no missile. So they
 * are never counted, drawn or timed, only said — and a list that is down is said
 * too, because an empty one then means nothing.
 */

import { fmtKyivTime } from './regionContext.js';
import { missingFactsNote } from './sourceNotes.js';

const newestFirst = (facts, kind, timeOf) => facts
  .filter((fact) => fact.kind === kind)
  .sort((a, b) => Date.parse(timeOf(b)) - Date.parse(timeOf(a)));

const since = (fact) => fact.since ?? fact.at;
// Printed only when the entry carried a time: without one `at` is when the bot
// first saw it, which is not when it began.
const sinceTime = (fact) => (fact.since ? fmtKyivTime(fact.since) : '');

export function describeActive({ facts = [], missing = [] } = {}) {
  const all = facts ?? [];
  return {
    launches: newestFirst(all, 'uav_launch', since)
      .map((fact) => ({ place: fact.place, count: fact.count, time: sinceTime(fact) })),
    alerts: newestFirst(all, 'ballistic_threat', since)
      .map((fact) => ({ place: fact.place, time: sinceTime(fact) })),
    carriers: newestFirst(all, 'mig31k_takeoff', since).map((fact) => ({ time: sinceTime(fact) })),
    alertsUnknown: (missing ?? []).includes('ballistic-alerts'),
    missing: missingFactsNote(missing),
  };
}

const listed = (items, max, one) => [
  ...items.slice(0, max).map(one),
  ...(items.length > max ? [`…та ще ${items.length - max}`] : []),
].join('; ');

export function activeLines(active, f, { max = 3 } = {}) {
  if (!active) return [];
  const { launches, alerts, carriers, missing } = active;
  const place = (name) => f.esc(name || 'місце невідоме');
  const lines = [];
  if (launches.length) {
    const one = (l) => [`${place(l.place)}${l.count > 1 ? ` ×${l.count}` : ''}`, l.time].filter(Boolean).join(' · ');
    lines.push(`🛫 ${f.b('Пуски БпЛА:')} ${listed(launches, max, one)}`);
  }
  if (alerts.length) {
    const title = `⚠️ ${f.b('Загроза балістики')}`;
    if (alerts.some((a) => a.place)) {
      const one = (a) => [place(a.place), a.time && `з ${a.time}`].filter(Boolean).join(' · ');
      lines.push(`${title} з боку: ${listed(alerts, max, one)}`);
    } else {
      // With no direction to tell them apart, what matters is since when.
      const since = alerts.at(-1).time;
      lines.push([title, since && `з ${since}`].filter(Boolean).join(' · '));
    }
  }
  if (carriers.length) {
    // One line however many are listed, with the earliest time there is.
    const from = carriers.findLast((c) => c.time)?.time;
    lines.push([`🛩️ ${f.b('Зліт МіГ-31К')}`, from && `з ${from}`].filter(Boolean).join(' · '));
  }
  if (missing) lines.push(`⚠️ ${f.b(missing)}`);
  return lines;
}

/**
 * Whether nothing may be called quiet: an alert is on, a MiG-31K is up, or
 * nobody can tell.
 */
export const ballisticsOpen = (active) =>
  Boolean(active && (active.alerts.length || active.carriers.length || active.alertsUnknown));
