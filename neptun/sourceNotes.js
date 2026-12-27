/**
 * The words about the data itself: whose it is, which of it is missing, and
 * what the official siren says next to a warning built on anything else.
 *
 * Plain functions, so the reports, the captions, the map and the notifications
 * say the same thing in the same words.
 */

import { fmtKyivTime } from './regionContext.js';
import { ALERT_LEVEL_EMOJI } from './threatMeta.js';
import { esc } from './telegramFormat.js';

export const DATA_CREDIT = 'Дані: КОНТУР · alerts.in.ua';

const BALLISTICS = ['ballistic-missiles'];
const BOMBS_AND_CRUISE = ['guided-bombs', 'cruise-missiles'];
// `drone-launches` and `ballistic-alerts` feed events, not the list of targets:
// without them nothing is absent from the picture.
const TARGET_ENDPOINTS = ['drones', ...BALLISTICS, ...BOMBS_AND_CRUISE];

/**
 * @param {string[]} missing  the snapshot's missing endpoints
 * @returns {string} '' when every list of targets is in. A kind is named only
 *   when it is all that is missing; any other gap is said as «цілі», because
 *   naming too little would leave the rest looking watched.
 */
export function missingNote(missing = []) {
  const gone = (missing ?? []).filter((endpoint) => TARGET_ENDPOINTS.includes(endpoint));
  if (!gone.length) return '';
  const only = (kind) => gone.every((endpoint) => kind.includes(endpoint));
  if (only(BALLISTICS)) return 'Дані про балістику недоступні';
  if (only(BOMBS_AND_CRUISE)) return 'Дані про КАБ і крилаті ракети недоступні';
  return 'Дані про цілі недоступні';
}

/**
 * @param {string[]} missing  the snapshot's missing endpoints
 * @returns {string} '' when the lists of launches and ballistic alerts are in
 */
export function missingFactsNote(missing = []) {
  const launches = (missing ?? []).includes('drone-launches');
  const alerts = (missing ?? []).includes('ballistic-alerts');
  // The list of alerts carries the MiG-31K as well: without it nobody can tell
  // about either.
  if (launches && alerts) return 'Дані про пуски БпЛА, загрозу балістики і зліт МіГ-31К недоступні';
  if (launches) return 'Дані про пуски БпЛА недоступні';
  return alerts ? 'Дані про загрозу балістики і зліт МіГ-31К недоступні' : '';
}

/**
 * The official siren's state for a chat's regions, to stand next to a message
 * about targets: they come from an unofficial source.
 *
 * @param {object} p
 * @param {object[]} p.statuses  buildRegionStatus() of each of the chat's regions
 * @returns {string} Telegram HTML; '' only for no regions
 */
export function sirenLine({ statuses = [] } = {}) {
  if (!statuses.length) return '';
  if (statuses.some((s) => s.alertUnknown)) return 'Дані про офіційну тривогу недоступні.';
  // A chat that follows the whole country and places too is answered by the
  // places; the count is for one that has no region of its own.
  const places = statuses.filter((s) => s.region.kind !== 'country');
  if (!places.length) return `Офіційна тривога: областей — ${statuses[0].oblastsOnAlert}.`;
  const lines = places.flatMap((s) => {
    if (!s.alertActive) {
      // Towns under their own siren do not put the oblast under one, but «не
      // оголошена» would deny theirs. No time: some have been on for months.
      const [worst] = s.alertedLocal ?? [];
      if (!worst) return [];
      return [`${ALERT_LEVEL_EMOJI[worst.level]} Офіційна тривога лише в окремих громадах: ${esc(s.region.name)}`];
    }
    const since = fmtKyivTime(s.alertSince);
    const part = s.alertScope === 'raions' ? ' (окремі райони)' : '';
    const emoji = ALERT_LEVEL_EMOJI[s.alertLevel] ?? ALERT_LEVEL_EMOJI.red;
    return [`${emoji} Офіційна тривога: ${esc(s.region.name)}${part}${since ? `, з ${since}` : ''}`];
  });
  return lines.length ? lines.join('\n') : 'Офіційна тривога у ваших регіонах не оголошена.';
}
