/**
 * Which regions a monitoring-channel post talks about.
 *
 * "Київщина: реактивний БпЛА курсом на Бровари" concerns Kyiv oblast and, for
 * anyone in Kyiv, the city. The resolver already knows every declension and
 * colloquial form ("Одещину", "на Буковині"); this walks a post word by word
 * and asks it. Done once per post as it is recorded, never per query.
 */

import { resolveRegion, __testables } from './regionResolver.js';
import { haversineKm } from './regionContext.js';

const { CITY_DEFS } = __testables;

/** Towns this close share a sky: a missile on Бровари is Kyiv's missile. */
const NEIGHBOUR_KM = 40;

// Word starts, including after punctuation — "Київ:" and "(Сумщина)" count.
const WORD_START_RE = /(?<![\p{L}'])(?=\p{L})/u;

/** Every region named in the text, in order: its cacheKey and the words before it. */
function* regionsIn(text) {
  const norm = String(text ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’ʼ`´]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, ' ');
  const wordStart = new RegExp(WORD_START_RE.source, 'gu');
  let m;
  let from = 0;
  while ((m = wordStart.exec(norm)) !== null) {
    const region = resolveRegion(norm.slice(m.index));
    if (region && region.kind !== 'country') yield { key: region.cacheKey, before: norm.slice(0, m.index) };
    // Advance by a whole code point. Stylised letters channels love (𝐁𝐩𝐋𝐀)
    // are two code units; stepping one unit lands inside the pair, the /u
    // regex snaps back to its start, and the loop never ends — which pinned
    // the bot at 100% CPU for hours with its heartbeat frozen. The guard
    // makes any future non-advancing step a stopped scan, not a wedged bot.
    const next = m.index + (norm.codePointAt(m.index) > 0xffff ? 2 : 1);
    if (next <= from) break;
    from = next;
    wordStart.lastIndex = from;
  }
}

/** @returns {Set<string>} cacheKeys of regions mentioned in the text */
export function mentionedRegions(text) {
  const keys = new Set();
  for (const { key } of regionsIn(text)) keys.add(key);
  return keys;
}

// «з Херсонщини», «від Полтави», «з ТОТ Донеччини»: where it comes from.
const ORIGIN_RE = /(?:^|\s)(?:з|із|зі|від|с|со|из|от)\s+(?:тот\s+)?$/u;

/**
 * The regions a missile is over or heading for: everything the text names
 * except the places it is said to come *from*. A Kherson chat does not need
 * waking for missiles that left Kherson oblast for Vinnytsia.
 *
 * @returns {Set<string>} cacheKeys
 */
export function targetRegions(text) {
  const keys = new Set();
  // Line by line, so «з» at the end of one line cannot reach into the next.
  for (const line of String(text ?? '').split('\n')) {
    for (const { key, before } of regionsIn(line)) if (!ORIGIN_RE.test(before)) keys.add(key);
  }
  return keys;
}

/**
 * The mention keys that matter for a region: itself, its parent oblast for a
 * city (a post about Київщина matters in Kyiv) with the towns beside it, and
 * its cities for an oblast.
 * Kyiv is its own alert unit but everyone says "Київщина" for its surroundings,
 * so the two are paired explicitly.
 *
 * @returns {Set<string>}
 */
export function relevantRegionKeys(region) {
  const keys = new Set([region.cacheKey]);
  if (region.kind === 'city') {
    if (region.oblastGeoKey) keys.add(`o:${region.oblastGeoKey}`);
    if (region.name === 'Київ') keys.add('o:київська');
    for (const c of CITY_DEFS) {
      if (haversineKm(region.lat, region.lon, c.lat, c.lon) <= NEIGHBOUR_KM) keys.add(`c:${c.name.toLowerCase()}`);
    }
  } else if (region.kind === 'oblast') {
    for (const c of CITY_DEFS) if (c.oblastGeoKey === region.geoKey) keys.add(`c:${c.name.toLowerCase()}`);
    if (region.geoKey === 'київська') keys.add('c:київ');
  }
  return keys;
}

/** True when a recorded message (with its `regions` list) concerns the region. */
export function messageConcerns(message, relevantKeys) {
  return (message?.regions ?? []).some((k) => relevantKeys.has(k));
}
