/**
 * Decides what a chat message asks for — and nothing else.
 *
 * This lived inside the `if (token && !isTestEnv)` block in bot.js, which made
 * the precedence rules (region-why before generic-why, region-map before the
 * national map) structurally untestable: you needed a Telegram token and a live
 * bot to exercise them. They are the rules that decide whether someone asking
 * about their own city gets a national map instead, so they deserve tests.
 *
 * Triggers, in order of how much the user has to type:
 *   "київ" / "києві" / "київщина"        → region map   (whole message IS a region)
 *   "карта харкова" / "мапа києва"       → region map   (leading request word)
 *   "чому тривога в києві" / "чому київ"  → region why
 *   "чому тривога"                       → channel summary
 *   "тривога"                            → national map (the word alone)
 *   "що за ніч київ" / "ніч харків"      → region night digest
 *   "що летить" / "ракети?" / "підліт київ" → what is in the air, and when it arrives
 *
 * The bare-region forms use resolveRegionStrict, which fires only when the
 * whole message is a region — so "їду в київ" or "харків тримайся" (a city
 * merely mentioned mid-sentence) never triggers a map. "тривога" follows the
 * same rule: a group talks about alerts all day, and a bot that answered every
 * "в харкові тривога" or "знову ця тривога" with a photo was noise.
 */

import { resolveRegionStrict } from './regionResolver.js';

// JS \b is ASCII-only and never matches around Cyrillic; use lookarounds.
const WHY_RE = /(?<![а-яґєіїa-z])(?:чому|чого|почему)(?![а-яґєіїa-z])/u;
// Punctuation and emoji around the word do not make it a sentence.
const ALERT_ONLY_RE = /^[^\p{L}\p{N}]*тривога[^\p{L}\p{N}]*$/u;
// Whole forms, so "тривожність" and "тривогою" (told about, not asked) stay out.
const ALERT_WORD_RE = /(?<![а-яґєіїa-z])тривог[аиу](?![а-яґєіїa-z])/u;
// Words that may stand in a why-question without turning it into a sentence.
const WHY_FILLER_RE = /(?<![а-яґєіїa-z])(?:зараз|знову|досі|ще|вже|там|це|взагалі|сьогодні|вночі|бот|у нас|в нас|оголосили|оголошено|оголошена)(?![а-яґєіїa-z])/gu;
// "за ніч", "вночі", "ніч", "ночі" — a question about the night rather than
// now. "нічого" must not match (ніч-о-го), hence the explicit forms.
const NIGHT_RE = /(?<![а-яґєіїa-z])(?:за ніч|вночі|ніч|ночі|ночью|за ночь)(?![а-яґєіїa-z])/u;
// Words that may surround the region in a night question: "що було за ніч у києві".
const NIGHT_FILLER_RE = /(?<![а-яґєіїa-z])(?:що|було|там|як|пройшла|минула|сьогодні|ця|цієї|в|у|на|по)(?![а-яґєіїa-z])/gu;

// Bot-directed request words that may lead a bare-region message: "карта київ",
// "покажи львів". Kept to clearly imperative words so ordinary sentences that
// happen to start with one are still rejected by the strict region match.
const REQUEST_PREFIX_RE = /^\s*(?:покажи|показати|карта|карту|мапа|мапу|дай)\s+/u;

// ── "що летить", "підліт київ" ──
// Asked in the middle of a raid, so the forms are the short ones people type.
// Strict in the same way as a bare region: once the question and the filler
// words are taken off, what is left must be nothing or exactly a region —
// "коли прилетить твій літак" is not about missiles.
const MISSILE_NOUN = String.raw`(?:ракет[аиу]?|ракетах|балістик[аиу]|балістиці|калібри?|калібрах|кинджал[аи]?|шахед[аи]?|пуски|пусках)`;
const ETA_FILLER = String.raw`(?:зараз|там|ще|вже|уже|щось|чи|є|взагалі|бот)`;
const ETA_ASK_RES = [
  // «що летить», «куди летять ракети», «що зараз летить на …»
  new RegExp(String.raw`^(?:що|шо|хто|куди|звідки|скільки)\s+(?:${ETA_FILLER}\s+)*(?:${MISSILE_NOUN}\s+)?(?:летить|летять)(?:\s+${MISSILE_NOUN})?(?=\s|$)`, 'u'),
  // «підліт», «час підльоту»
  /^(?:час\s+)?(?:підліт|підльот|підльоту|подлет|подлёт)(?=\s|$)/u,
  // «коли прилетить», «через скільки буде в …», «скільки летіти до …»
  /^(?:коли|через\s+скільки)\s+(?:прилетить|долетить|підлетить)(?=\s|$)/u,
  /^(?:скільки|як\s+довго)\s+(?:ще\s+)?летіти(?=\s|$)/u,
  /^(?:коли|через\s+скільки)\s+буде(?=\s+(?:в|у|на)\s)/u,
  // «де ракети», «що по ракетах», «є пуски»
  new RegExp(String.raw`^(?:де|що\s+(?:по|з)|шо\s+по|чи\s+є|є)\s+(?:${ETA_FILLER}\s+)*${MISSILE_NOUN}(?=\s|$)`, 'u'),
];
// A bare noun is a question only without an exclamation mark: «Балістика!» in
// a group is a warning to the others, not something to answer.
const ETA_NOUN_RE = /^(?:ракети|ракета|балістика|калібри)(?=\s|$)/u;
const US_RE = /^(?:на|до|в|у|по|над)?\s*(?:нас|нам|сюди|україн[іуи])$/u;

/** @returns {{ region: object|null } | null} null when the message asks something else */
function parseEtaQuestion(text) {
  const norm = text.replace(/[?!.,…]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  let match = null;
  for (const re of ETA_ASK_RES) if ((match = norm.match(re))) break;
  const whenOnly = match && /буде$/u.test(match[0]);
  if (!match && !text.includes('!')) match = norm.match(ETA_NOUN_RE);
  if (!match) return null;
  const rest = norm
    .slice(match[0].length)
    .split(' ')
    .filter((word) => word && !new RegExp(`^${ETA_FILLER}$`, 'u').test(word))
    .join(' ')
    .replace(/^(?:до|на|в|у|по|над)\s+/u, '');
  if (!rest || US_RE.test(rest)) return whenOnly && !rest ? null : { region: null };
  const region = nonCountry(resolveRegionStrict(rest));
  return region ? { region } : null;
}

const nonCountry = (region) => (region && region.kind !== 'country' ? region : null);

/**
 * @param {string} rawText
 * @returns {{
 *   kind: 'region-why'|'channel-why'|'region-map'|'national-map'|'region-night'|'eta'|null,
 *   region: object|null,
 *   cooldownKey: string|null,
 * }}
 */
export function routeMessage(rawText) {
  const text = String(rawText ?? '').toLowerCase();
  const none = { kind: null, region: null, cooldownKey: null };

  // Commands have their own handlers; matching them here too would double-reply
  // to a command whose text happens to contain a trigger word.
  if (text.startsWith('/')) return none;

  const why = WHY_RE.test(text);

  // Before the rest: "ракети на київ" is about the missiles, not a map.
  const eta = why ? null : parseEtaQuestion(text.trim());
  if (eta) return { kind: 'eta', region: eta.region, cooldownKey: `eta:${eta.region?.cacheKey ?? 'all'}` };

  // 0) A night question about a region: "що за ніч у києві", "ніч харків",
  //    "київ вночі". Strict, like the bare-region form — the leftover after
  //    removing the night words and fillers must be exactly a region.
  if (NIGHT_RE.test(text) && !why) {
    const leftover = text.replace(NIGHT_RE, ' ').replace(NIGHT_FILLER_RE, ' ').replace(REQUEST_PREFIX_RE, '').replace(/[?!.,]+/g, ' ').replace(/\s+/g, ' ').trim();
    const strict = nonCountry(resolveRegionStrict(leftover));
    if (strict) return { kind: 'region-night', region: strict, cooldownKey: `night:${strict.cacheKey}` };
  }

  // 1) The word itself, and nothing else around it.
  if (ALERT_ONLY_RE.test(text)) return { kind: 'national-map', region: null, cooldownKey: 'map' };

  // 2) A why-question about a тривога, not just the literal "чому тривога":
  //    "чому знову тривога?", "чому в києві тривога". Once the question is
  //    taken off, what is left must be nothing or exactly a region.
  if (why && ALERT_WORD_RE.test(text)) {
    const rest = text.replace(WHY_RE, ' ').replace(ALERT_WORD_RE, ' ').replace(WHY_FILLER_RE, ' ').replace(/\s+/gu, ' ').trim();
    const asked = resolveRegionStrict(rest);
    if (asked?.kind === 'country' || !/\p{L}/u.test(rest)) {
      return { kind: 'channel-why', region: null, cooldownKey: 'why' };
    }
    return asked ? { kind: 'region-why', region: asked, cooldownKey: `why:${asked.cacheKey}` } : none;
  }

  // 3) Bare region as (essentially) the whole message: "київ", "київщина",
  //    "чому харків", "карта києва". Strict, so a sentence that merely mentions
  //    a city never fires.
  const region = resolveRegionStrict(text.replace(WHY_RE, ' ').replace(REQUEST_PREFIX_RE, '').trim());
  if (!region) return none;
  if (region.kind === 'country') return { kind: 'national-map', region: null, cooldownKey: 'map' };
  return why
    ? { kind: 'region-why', region, cooldownKey: `why:${region.cacheKey}` }
    : { kind: 'region-map', region, cooldownKey: `map:${region.cacheKey}` };
}
