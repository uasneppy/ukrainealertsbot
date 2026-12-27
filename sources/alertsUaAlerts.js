/**
 * Pure: the list alerts.in.ua publishes → the alert state the bot reads.
 *
 * The list also holds artillery shelling and street fighting, which sound no
 * siren, and entries for single towns and hromadas, some under an alert for
 * months while their raion is quiet. Those go in a list of their own, so that
 * one town never lights a district.
 */

import { ALERT_LEVEL_RANK, ALERT_LEVEL_WORDS, normalizeAlertKey } from '../neptun/threatMeta.js';

/** What a threat is called when its source sent no words of its own. */
const REASONS = {
  drones: 'Дронова загроза',
  unspecified_missiles: 'Ракетна загроза',
  cruise_missiles: 'Загроза крилатих ракет',
  ballistic_missiles: 'Загроза балістики',
  mig31k_departure: 'Зліт МіГ-31К',
  strategic_aircraft_activity: 'Активність стратегічної авіації',
  tactic_aircraft_activity: 'Активність тактичної авіації',
  guided_aerial_bombs: 'Загроза КАБ',
  air_defense: 'Робота ППО',
};

// Anything else stays undefined, which the bot treats as red without printing it.
const levelOf = (value) => (value === 'red' || value === 'yellow' ? value : undefined);

function reasonOf(threat, alertLevel) {
  const own = String(threat?.source_message ?? '').trim();
  if (own) return own;
  const label = REASONS[threat?.threat_type];
  if (!label) return null;
  let level = levelOf(threat.level);
  // Threats left open since long ago can be red inside an alert now yellow. The
  // alert's own level is the authority, so the words must not say «червоний».
  if (alertLevel && ALERT_LEVEL_RANK[level] > ALERT_LEVEL_RANK[alertLevel]) level = undefined;
  return level ? `${label} (${ALERT_LEVEL_WORDS[level]})` : label;
}

const reasonsOf = (threats, alertLevel) =>
  Array.isArray(threats)
    ? [...new Set(threats.map((threat) => reasonOf(threat, alertLevel)).filter(Boolean))]
    : [];

// The keys have to match what subscriptions and boundaries already use, and the
// titles here carry words those do not.
function keyOf(title, type) {
  const key = normalizeAlertKey(title);
  if (type === 'hromada') return key.replace(/\s*територіальна громада$/u, '');
  if (type === 'city' || key === 'м. севастополь') return key.replace(/^м\.\s*/u, '');
  // «м. Київ» keeps its «м.»: without it the city and its oblast share a key.
  return key;
}

/**
 * @param {object[]} alerts  `alerts` of an answer.
 * @returns {{ oblasts: object[], raions: object[], cities: object[] }} Entries
 *   are `{ key, name, oblast, raion?, since, level, reasons }`; cities and
 *   hromadas also have `place`.
 */
export function toAlertState(alerts) {
  const state = { oblasts: [], raions: [], cities: [] };
  const lists = { oblast: state.oblasts, raion: state.raions, city: state.cities, hromada: state.cities };

  for (const alert of alerts ?? []) {
    if (alert?.alert_type !== 'air_raid' || alert.finished_at) continue;
    const type = alert.location_type;
    const list = Object.hasOwn(lists, type) ? lists[type] : null;
    const key = keyOf(alert.location_title, type);
    if (!list || !key) continue;

    const town = list === state.cities;
    list.push({
      key,
      name: alert.location_title,
      oblast: alert.location_oblast,
      ...(town && alert.location_raion ? { raion: alert.location_raion } : {}),
      since: alert.started_at,
      level: levelOf(alert.alert_level),
      reasons: reasonsOf(alert.threats, levelOf(alert.alert_level)),
      ...(town ? { place: type } : {}),
    });
  }
  return state;
}
