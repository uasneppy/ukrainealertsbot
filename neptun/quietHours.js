/**
 * Night hours, in Kyiv time, during which low-urgency pushes arrive without a
 * sound (Telegram's `disable_notification`). The message still arrives and is
 * still there in the morning — only the buzz is withheld.
 *
 * Only for news that can wait: a drone launch count from 400 km away at 3 a.m.
 * Alerts and targets near you always ring; that is what the bot is for.
 */

export const DEFAULT_QUIET_HOURS = Object.freeze({ start: 23, end: 7 });
export const QUIET_HOURS_TZ = 'Europe/Kyiv';

/**
 * "23-7" → { start: 23, end: 7 }. Unset or empty → the default; "off"/"none"
 * → null (never quiet). Anything malformed → the default, not "off": a typo
 * in an env var shouldn't silently start waking people at night.
 */
export function parseQuietHours(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return DEFAULT_QUIET_HOURS;
  if (/^(off|none)$/i.test(value)) return null;
  const match = value.match(/^(\d{1,2})(?::00)?\s*[-–]\s*(\d{1,2})(?::00)?$/);
  if (!match) return DEFAULT_QUIET_HOURS;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > 23 || end > 24 || start === end % 24) return DEFAULT_QUIET_HOURS;
  return { start, end: end % 24 };
}

/** The hour (0–23) in Kyiv at `epochMs`. */
export function kyivHour(epochMs, timeZone = QUIET_HOURS_TZ) {
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(epochMs));
  return Number(hour) % 24;
}

/** True inside [start, end), wrapping past midnight. */
export function isQuietHour(epochMs, hours = DEFAULT_QUIET_HOURS, timeZone = QUIET_HOURS_TZ) {
  if (!hours) return false;
  const h = kyivHour(epochMs, timeZone);
  return hours.start < hours.end ? h >= hours.start && h < hours.end : h >= hours.start || h < hours.end;
}
