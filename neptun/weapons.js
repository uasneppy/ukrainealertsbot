/**
 * Which missile a track is, when the feed or its sources say so.
 *
 * `missile` is one type for everything with wings and an engine: a subsonic
 * Х-101 and a «Циркон» nine times faster are both `missile`. At one speed for
 * all of them a «Циркон» three minutes out was «підліт ≈ 24 хв» — an invitation
 * to finish the tea. The name settles it, and people want the name anyway.
 *
 * Dependency-free, so both the kinematics and the text builders can use it.
 */

/**
 * Speeds in km/h over the ground, rounded; the faster end where a missile
 * speeds up on the way in — a time that is too short is the safe mistake.
 * `subtype` values are the ones sources/konturThreats.js sets; the pattern reads titles and post text.
 */
const WEAPONS = [
  { key: 'kh101', name: 'Х-101', speedKmh: 800, re: /х-?101/u },
  { key: 'kh555', name: 'Х-555', speedKmh: 800, re: /х-?555/u },
  { key: 'kalibr', name: '«Калібр»', speedKmh: 800, re: /кал[иі]бр/u },
  { key: 'iskander_k', name: '«Іскандер-К»', speedKmh: 900, re: /[іи]скандер\p{L}*[-\s]*к(?!\p{L})/u },
  { key: 'kh59', name: 'Х-59', speedKmh: 950, re: /х-?59/u },
  { key: 'kh69', name: 'Х-69', speedKmh: 950, re: /х-?69/u },
  { key: 'kh35', name: 'Х-35', speedKmh: 1000, re: /х-?35/u },
  { key: 'banderol', name: '«Бандероль»', speedKmh: 550, re: /бандерол/u },
  { key: 'oniks', name: '«Онікс»', speedKmh: 2700, re: /он[іи]кс/u },
  { key: 'kh31p', name: 'Х-31П', speedKmh: 3000, re: /х-?31/u },
  { key: 'kh22', name: 'Х-22', speedKmh: 4000, re: /х-?22/u },
  { key: 'kh32', name: 'Х-32', speedKmh: 4000, re: /х-?32/u },
  { key: 'iskander_m', name: '«Іскандер-М»', speedKmh: 6000, re: /[іи]скандер(?!\p{L}*[-\s]*к(?!\p{L}))/u },
  { key: 'kn23', name: 'KN-23', speedKmh: 6000, re: /(?:kn|кн)-?23/u },
  { key: 's300', name: 'С-300/С-400', speedKmh: 6000, re: /[сc]-?[34]00/u },
  { key: 'kinzhal', name: '«Кинджал»', speedKmh: 6000, re: /к[иі]н[дж]*жал/u },
  { key: 'zircon', name: '«Циркон»', speedKmh: 7000, re: /ц[иі]ркон/u },
  { key: 'oreshnik', name: '«Орєшнік»', speedKmh: 12_000, re: /ор[єеі]шн[іи]к/u },
];
const BY_KEY = new Map(WEAPONS.map((weapon) => [weapon.key, weapon]));

/** At this speed the whole flight is minutes, whatever the feed calls it. */
export const FAST_KMH = 2500;

const typeOf = (threat) => String(threat?.type ?? '').toLowerCase();
const normalise = (text) =>
  String(text ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/x(?=[-\d])/gu, 'х') // the Latin letter channels type for Х-101
    .replace(/[‐‑–—]/gu, '-');

/** The one weapon a text names; null for none, and for more than one. */
function namedIn(text) {
  const norm = normalise(text);
  const found = WEAPONS.filter(({ re }) => re.test(norm));
  return found.length === 1 ? found[0] : null;
}

/**
 * @param {object} threat  a feed threat, or one described by buildRegionStatus
 * @returns {{ key: string, name: string, speedKmh: number } | null}
 */
export function identifyWeapon(threat) {
  if (threat?.weapon !== undefined) return threat.weapon;
  const type = typeOf(threat);
  if (type !== 'missile' && type !== 'ballistic') return null;
  const weapon = BY_KEY.get(String(threat.subtype ?? '').toLowerCase())
    ?? namedIn(threat.title)
    ?? namedIn(threat.explanationShort);
  return weapon ? { key: weapon.key, name: weapon.name, speedKmh: weapon.speedKmh } : null;
}

/** Ballistics, and the missiles that arrive as fast («Циркон», Х-22, «Онікс»). */
export function isFastMissile(threat) {
  const type = typeOf(threat);
  if (type === 'ballistic') return true;
  return type === 'missile' && (identifyWeapon(threat)?.speedKmh ?? 0) >= FAST_KMH;
}
