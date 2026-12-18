/**
 * Turns a monitoring-channel message into nationwide threat events.
 *
 * "Strategic aviation took off", "Kalibr carriers put to sea", "MiG-31K in the
 * air" and "≈30 Shaheds launched" are not on the NEPTUN threat map — they are
 * sentences in the Air Force channel and the intelligence channels NEPTUN
 * aggregates (/api/v1/messages). This module is the only place that reads
 * those sentences, and it is pure so every phrasing that ever fooled it can be
 * pinned in a test.
 *
 * It is deliberately conservative. A missed take-off costs little: the siren
 * that follows is announced anyway. A false "Kalibr launched" at 3 a.m. costs
 * the bot its credibility, and a muted bot warns nobody. So each sentence is
 * judged on its own (a negation in one must not cancel a take-off in the
 * next), a sentence that negates or retracts is dropped whole, and a subject
 * without a verb ("Ту-95 на аеродромі Оленья") is not an event.
 */

// Ukrainian keywords accept a Latin "i" inside Cyrillic words — channels type
// it often enough — and the Russian spellings the hyperlocal channels use.
import { esc, b, i } from './telegramFormat.js';

const I = '[іi]';
const B = '(?<![а-яіїєґa-z])'; // word start; JS \b is ASCII-only

const re = (s) => new RegExp(s, 'iu');

const SUBJECT = {
  strategic: re(`${B}(?:стратег${I}чн|стратегическ|ту[\\s-]?95|ту[\\s-]?160|ту[\\s-]?22|оленья|оленьї|енгельс|шайковк|моздок|дягілев)`),
  mig31k:    re(`${B}(?:м${I}г|миг|mig)[\\s-]?31|${B}кинджал|${B}кинжал|${B}kinzhal`),
  kinzhal:   re(`${B}кинджал|${B}кинжал|${B}kinzhal`),
  kalibr:    re(`${B}кал${I}бр|${B}kalibr|нос${I}${I}?[вй]? .{0,40}мор|мор.{0,40}нос${I}${I}?`),
  ballistic: re(`${B}бал${I}ст|${B}баллист|${B}${I}скандер|${B}кн[\\s-]?23|швидк${I}сн[аі]? ц${I}л|скоростн[аяые]+ цел`),
  cruise:    re(`${B}крилат|${B}крылат|${B}кр${B}|${B}х[\\s-]?(?:101|555|59|22|32|69)`),
  uav:       re(`${B}(?:бпла|бпак|шахед|герань|геран|дрон|мопед|ударн(?:і|их|ые|ых)|реактивн)`),
};

// Verbs. "активність" counts only for aircraft: "активність дрона" is a
// hyperlocal channel narrating a drone that is already here, not a launch.
// «пускові локації», «пускових установок» name a place or a machine, not an
// act: one evening outlook that said the enemy «підвіз на пускові локації
// ударні БпЛА» went out as «Пуски ударних БпЛА». The Russian genitive plural
// («5 пусков») ends the word there and still counts.
// Coming FROM those places is the act again: «шахеди з пускових майданчиків».
const LAUNCH_RE   = re(`${B}(?:за)?пуск(?!ов[а-яіїєґ])|${B}(?:з|${I}з|з${I}|с|из) пусков|${B}старт(?:ув|ов|$)|${B}в${I}дстр${I}л|${B}запущен|${B}випущен|${B}выпущен`);
const TAKEOFF_RE  = re(`${B}зл${I}т|${B}зльот|${B}зл${I}та|${B}злет${I}л|${B}взлет|${B}взлёт|${B}п${I}дн(?:ял|ят)|${B}поднял|${B}вил${I}т|${B}вылет|у? ?пов${I}тр${I}|в воздухе`);
const AIRCRAFT_ACTIVITY_RE = re(`${B}активн${I}сть|${B}активность|${B}активн[аі]`);
const AT_SEA_RE   = re(`${B}вийш|${B}вихід|${B}вывед|${B}вывел|${B}вышл|${B}вивед|${B}вивел|${B}у мор|${B}в мор|${B}на бойов`);
const THREAT_RE   = re(`${B}загроз|${B}угроз|${B}ризик|${B}риск|${B}можлив|${B}ймов${I}рн|${B}вероятн|${B}не виключ`);
// Oblast centres and the towns ballistics is most often reported on. «на рівні»
// is "at the level of", so Рівне is spelt out to its ending.
const COURSE_RE   = re(`${B}курс|${B}на (?:київ|ки[їі]в|одес|дн${I}пр|харк${I}в|запор|микола|льв${I}в|полтав|черн|суми|житомир|в${I}нниц|кременчу|кривий|черкас|херсон|хмельниц|старокост|луцьк|р${I}вне|терноп|ужгород|${I}вано-франк|франк${I}вськ|кропивниц|б${I}лу церкв|павлоград|умань|кам'янськ|н${I}копол|васильк${I}в|миргород|конотоп|шостк|${I}зма[їі]л|краматорськ|слов'янськ|чугу[їі]в|бровар|борисп${I}л)`);

// A sentence that says it did NOT happen, or that it is over, is dropped whole.
const NEGATION_RE = re(`${B}не (?:заф${I}ксов|було|п${I}дтверд|спостер|зазнач|фиксир|было|подтвержд|активн)|${B}неактивн|${B}без (?:за)?пуск|в${I}дсутн|отсутств|спростов|опроверг|фейк|${B}минул|${B}знят|${B}в${I}дб${I}й|${B}отбой|скасов|отмен|${B}зак${I}нч|${B}заверш|${B}посадк|${B}приземл|${B}с${I}в на|${B}сели на|${B}сіли на|${B}повернул|${B}вернул`);

const SENTENCE_SPLIT_RE = /[.!?\n]+|(?<=\S)\s+[—–-]\s+(?=[А-ЯІЇЄҐ])/u;
const SENTENCE_SPLIT_KEEP_RE = new RegExp(`(${SENTENCE_SPLIT_RE.source})`, 'u');

// «Відбій по Харкову, але новий пуск балістики на Дніпро» retracts one thing
// and reports another. A retraction cancels its own clause; the other side of
// a contrast is judged on its own. Only a contrast splits — «Загроза
// балістики, відбій» has none and stays cancelled whole.
const CONTRAST_SPLIT_RE = /\s*;\s*|,?\s+(?:але|однак|проте|зате|натомість|но|однако)\s+|,\s+а\s+/iu;

const NOT_LETTER = '(?![а-яіїєґa-z])';

// A digest is a look back, and what marks one is its grammar, not a clock.
// «Станом на 02:15 зафіксовано пуски балістики курсом на Київ» is a live
// report with a timestamp; «Станом на 08:00 … збито 35» is a summary. So a
// timestamp alone no longer hides a post: it needs the «Ситуація» heading, a
// tally of results, or the bullet-list shape of the hourly digest.
const DIGEST_HEADING_RE = re(`ситуац${I}[яї].{0,60}станом на|п${I}дсум|впродовж доби|за (?:минулу )?добу${NOT_LETTER}`);
const AS_OF_RE = /станом на \d{1,2}[:.]\d{2}/iu;
// Words that only ever look back. JS \b never matches at a Cyrillic letter,
// which is why «за ніч\b» used to match nothing at all.
const RETROSPECTIVE_RE = re(`${B}за (?:минулу |цю )?н${I}ч${NOT_LETTER}|${B}минуло[їі] ноч${I}|${B}(?:впродовж|протягом|упродовж) (?:ноч${I}|доби|вечора)`);
// «Вночі» / «цієї ночі» can be now. They are a look back only next to a
// tally: what was shot down, how many the enemy fired.
// «Вчора» is the same: «як і вчора, зліт Ту-95» is happening now.
const TONIGHT_RE = re(`${B}у?вноч${I}${NOT_LETTER}|${B}ц${I}є[їі] ноч${I}|${B}ночью${NOT_LETTER}|${B}у?вчора${NOT_LETTER}|${B}вчера${NOT_LETTER}|${B}напередодн${I}`);
const WAS_RE = re(`${B}бу(?:в|ла|ло|ли)${NOT_LETTER}|${B}был[аио]?${NOT_LETTER}`);
const RESULT_RE = re(`${B}збит|${B}знищ|${B}подавлен|${B}сбит|${B}уничтож|${B}випустив|${B}запустив|${B}застосував|${B}атакував|${B}завдав|${B}не досягли|локац${I}йно втрачен`);

// An outlook says what the enemy has and what the night may bring: «підвіз на
// пускові локації», «ракетний арсенал: Іскандер-М — до 40 од», «на сьогоднішню
// ніч ризик підвищено». Nothing in it has been launched. Elsewhere a bare
// «Балістика на Харків» is a launch report; inside an outlook a bare mention is
// an inventory line, so there a launch needs its own verb, course, target or
// direction, or to be the one-word shout «Балістика!».
const STOCK_RE = re(`${B}арсенал|${B}накопич|${B}п${I}дв${I}з|${B}п${I}двез|${B}зав${I}з|${B}завез|пусков(?:${I}|их) локац|${B}має (?:ор${I}єнтовно|близько|приблизно|до )|${B}в наявност${I}|${B}запас(?:и|${I}в|ах|ом)?${NOT_LETTER}`);
const FORECAST_RE = re(`ризик[^.!?\\n]{0,80}(?:п${I}двищ|зрос|висок)|${B}на (?:сьогодн${I}шню|найближчу|наступну|цю) н${I}ч${NOT_LETTER}|${B}найближч(?:ими|${I}|у|о[їі]) (?:годин|доб|н${I}ч)|${B}прогноз`);

// Where it flies to or from: «з Криму на Одещину», «на Сумську область», «в
// напрямку Дніпра», «з півночі». Read only once an outlook has begun: there a
// bare mention that names a direction is a report, one that does not is stock.
const DIRECTION_RE = re(`${B}на [а-яіїєґ'-]+(?:щин|ччин)[уи]|${B}на [а-яіїєґ'-]+(?:ську|цьку|зьку|скую|цкую) област|${B}(?:в|у) (?:напрямку|направлении|б${I}к|сторону)|${B}напрям|${B}(?:з|${I}з|с|из) (?:криму|крыма|брянщини|курщини|б[єе]лгородщини|курськ|курск|брянськ|брянск|таганрог|воронеж|ростов|б[єе]лгород|капустин|м${I}ллєров|миллеров|п${I}вноч|п${I}вдня|сходу|заходу|севера|юга|востока|запада)`);

// «Балістика!» — the whole sentence is the word and an exclamation mark. An
// inventory heading («Балістика:», «Балістика» above a list) never ends so.
const SHOUT_RE = /^(?:увага[,\s]+|внимание[,\s]+)?бал{1,2}[іiи]стика$/u;

/** True for a post that sizes up stocks or forecasts the night ahead. */
export function isOutlook(text) {
  const s = normalizeText(text);
  return STOCK_RE.test(s) || FORECAST_RE.test(s);
}

// Leading bullets and emoji on a quoted sentence are the channel's layout,
// not its words.
const SENTENCE_PREFIX_RE = /^[\s•·\-–—*▪◾◼◻◽\p{Extended_Pictographic}\uFE0F\u200D]+/u;

/** Per-kind metadata: which chat category it belongs to, and how it is titled. */
export const EVENT_KINDS = Object.freeze({
  strategic_takeoff: { category: 'strategic', emoji: '✈️', title: 'Зліт стратегічної авіації' },
  cruise_launch:     { category: 'strategic', emoji: '🚀', title: 'Пуски крилатих ракет' },
  kalibr_carriers:   { category: 'kalibr',    emoji: '🚢', title: 'Носії «Калібрів» у морі' },
  kalibr_launch:     { category: 'kalibr',    emoji: '🚀', title: 'Пуски «Калібрів»' },
  mig31k_takeoff:    { category: 'mig31k',    emoji: '🛩', title: 'Зліт МіГ-31К — загроза «Кинджалів»' },
  kinzhal_launch:    { category: 'mig31k',    emoji: '💥', title: 'Пуск «Кинджалів»' },
  ballistic_threat:  { category: 'ballistic', emoji: '⚠️', title: 'Загроза балістики' },
  ballistic_launch:  { category: 'ballistic', emoji: '💥', title: 'Пуск балістики' },
  uav_launch:        { category: 'uav',       emoji: '🛵', title: 'Пуски ударних БпЛА' },
});

/**
 * Which subjects a post has to name before a kind may be announced from it.
 * The classifier's verdict is checked against this: a model can misread a
 * post, but it must not be able to announce a weapon the post never mentions.
 */
const KIND_SUBJECTS = {
  strategic_takeoff: ['strategic'],
  cruise_launch:     ['cruise', 'strategic'],
  kalibr_carriers:   ['kalibr'],
  kalibr_launch:     ['kalibr', 'cruise'],
  mig31k_takeoff:    ['mig31k'],
  kinzhal_launch:    ['mig31k'],
  ballistic_threat:  ['ballistic'],
  ballistic_launch:  ['ballistic'],
  uav_launch:        ['uav'],
};

/** True when the post names the weapon or aircraft that `kind` is about. */
export function mentionsSubject(kind, text) {
  const s = normalizeText(text);
  return (KIND_SUBJECTS[kind] ?? []).some((key) => SUBJECT[key].test(s));
}

const WORD_NUMBERS = {
  пара: 2, два: 2, дві: 2, двох: 2, три: 3, трьох: 3, чотири: 4, чотирьох: 4,
  "п'ять": 5, "п'яти": 5, шість: 6, шести: 6, сім: 7, семи: 7, вісім: 8, восьми: 8,
  "дев'ять": 9, десять: 10, десяти: 10, дюжин: 12,
};

// Designations ("Ту-95МС", "Х-101", "МіГ-31К", "Шахед-136") carry digits that
// are not counts. Strip them before looking for a number. No whitespace in
// the separator: "орієнтовно 30" is a count, not a model.
const DESIGNATION_RE = /[а-яіїєґa-z]+-?\d{2,3}[а-яіїєґa-z]*/giu;
const COUNT_UNIT_RE = /(\d{1,3})\s*(?:[хx×]\s*)?(?:шт|од\b|од\.|одиниц|борт|літак|самолет|шахед|бпла|дрон|ракет|калібр|кинджал|міг|ту\b|носі|пуск)/iu;
const COUNT_APPROX_RE = /(?:~|≈|близько|орієнтовно|приблизно|до|понад|більше|около|более|порядка)\s*(\d{1,3})\b(?!\s*(?:км|хв|год|%|:))/iu;
const COUNT_PLUS_RE = /(\d{1,3})\s*\+/u;
const COUNT_TIMES_RE = /(\d{1,2})\s*[хx×]\s*(?:міг|ту|су|бпла|шахед)/iu;

function extractCount(sentence) {
  // "2х МіГ-31К" — the multiplier sits right before the designation, so it
  // has to be read before the designation is stripped.
  const times = COUNT_TIMES_RE.exec(sentence);
  if (times) return Number(times[1]);
  const s = sentence.replace(DESIGNATION_RE, ' ');
  for (const r of [COUNT_UNIT_RE, COUNT_APPROX_RE, COUNT_PLUS_RE]) {
    const m = r.exec(s);
    if (m) {
      const n = Number(m[1]);
      if (n > 0 && n <= 300) return n;
    }
  }
  for (const [word, n] of Object.entries(WORD_NUMBERS)) {
    if (new RegExp(`${B}${word.replace("'", "['’ʼ]")}(?![а-яіїєґ])`, 'iu').test(s)) return n;
  }
  return null;
}

export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[’‘ʼ`]/g, "'")
    .replace(/[«»"“”]/g, '')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function detectInSentence(s, outlook) {
  if (!s) return [];
  if (NEGATION_RE.test(s)) {
    const clauses = s.split(CONTRAST_SPLIT_RE).filter(Boolean);
    if (clauses.length < 2) return [];
    return clauses.filter((c) => !NEGATION_RE.test(c)).flatMap((c) => detectInClause(c, outlook));
  }
  return detectInClause(s, outlook);
}

function detectInClause(s, outlook = false) {
  const subj = Object.fromEntries(Object.entries(SUBJECT).map(([k, r]) => [k, r.test(s)]));
  const launch = LAUNCH_RE.test(s);
  const takeoff = TAKEOFF_RE.test(s);
  const activity = AIRCRAFT_ACTIVITY_RE.test(s);
  const threat = THREAT_RE.test(s);
  const kinds = new Set();
  let bare = false;

  if (subj.mig31k) {
    if (launch && (subj.kinzhal || !subj.strategic)) kinds.add('kinzhal_launch');
    else if (takeoff || activity || threat) kinds.add('mig31k_takeoff');
  }

  if (subj.strategic) {
    if (launch) kinds.add('cruise_launch');
    else if (takeoff || activity) kinds.add('strategic_takeoff');
  }

  if (subj.kalibr) {
    if (launch) kinds.add('kalibr_launch');
    else if (AT_SEA_RE.test(s) || threat) kinds.add('kalibr_carriers');
  } else if (subj.cruise && launch && !subj.strategic && !subj.mig31k) {
    // "Пуски крилатих ракет з акваторії Чорного моря" — sea-launched = Kalibr.
    kinds.add(/мор|акватор/iu.test(s) ? 'kalibr_launch' : 'cruise_launch');
  }

  if (subj.ballistic && !subj.mig31k) {
    // Any concrete report — a launch, a course, a "fast target" — is a launch;
    // "загроза застосування" wording is the advisory. A bare mention with
    // neither is how the channels shout a launch («Балістика на Харків!»),
    // except once an outlook has begun, where it is a line of the inventory.
    if (launch || COURSE_RE.test(s) || /швидк[іi]сн|скоростн/iu.test(s)) kinds.add('ballistic_launch');
    else if (threat) kinds.add('ballistic_threat');
    else if (!outlook || DIRECTION_RE.test(s)) kinds.add('ballistic_launch');
    else bare = true;
  }

  if (subj.uav && (launch || takeoff) && !subj.strategic && !subj.mig31k) {
    kinds.add('uav_launch');
  }

  const count = kinds.size ? extractCount(s) : null;
  const events = [...kinds].map((kind) => ({ kind, count, sentence: s }));
  // Keywords cannot tell an inventory line from a shout that follows a
  // forecast. Not announced on their word; kept for a reader who can tell.
  // No count: «Іскандер-М — до 40 од» is a stock, not forty launches.
  if (bare) events.push({ kind: 'ballistic_launch', count: null, sentence: s, unsure: true });
  return events;
}

/** True for a periodic status summary, which restates rather than reports. */
export function isDigest(text) {
  const raw = String(text ?? '');
  const head = raw.slice(0, 200);
  if (DIGEST_HEADING_RE.test(head) || RETROSPECTIVE_RE.test(head)) return true;
  const tally = RESULT_RE.test(raw);
  if (TONIGHT_RE.test(head) && (tally || WAS_RE.test(raw))) return true;
  if (AS_OF_RE.test(head)) {
    const lines = raw.split('\n').filter((l) => l.trim()).length;
    return tally || lines >= 4;
  }
  return false;
}

/**
 * @param {string} text  Raw channel message.
 * @param {object} [opts]
 * @param {boolean} [opts.unsure]  Also return what the keywords would not
 *          announce but cannot rule out, each marked `unsure: true`, after the
 *          rest. For a second reader; never for sending as they are.
 * @returns {Array<{ kind: string, count: number|null, sentence: string, unsure?: true }>}
 *          Distinct kinds in the order found; count is the first number that
 *          reads as a quantity (or null); sentence is the triggering sentence
 *          in the channel's own casing, for quoting.
 */
export function detectEvents(text, { unsure = false } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim() || isDigest(raw)) return [];
  // An outlook starts at its first stock or forecast sentence. What the
  // channel shouted before that — «Балістика на Черкаси! Ризик повторних атак
  // підвищено.» — is a live report and is read as one.
  let outlook = false;
  const found = new Map();
  const doubted = new Map();
  // Split with the delimiters kept: what ended a sentence tells a shout
  // («Балістика!») from a heading («Балістика» above a list).
  const parts = raw.split(SENTENCE_SPLIT_KEEP_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const original = parts[i].replace(SENTENCE_PREFIX_RE, '').trim();
    const s = normalizeText(original);
    outlook ||= isOutlook(s);
    const shout = (parts[i + 1] ?? '').startsWith('!') && SHOUT_RE.test(s);
    for (const ev of detectInSentence(s, outlook && !shout)) {
      if (ev.unsure) {
        if (!doubted.has(ev.kind)) doubted.set(ev.kind, { ...ev, sentence: original });
        continue;
      }
      const prev = found.get(ev.kind);
      if (!prev || (prev.count == null && ev.count != null)) found.set(ev.kind, { ...ev, sentence: original });
    }
  }
  const sure = [...found.values()];
  if (!unsure) return sure;
  return [...sure, ...[...doubted.values()].filter((ev) => !found.has(ev.kind))];
}

// Channel boilerplate — "Підписатись", "Наш додаток", donate links — is not
// part of the warning and would be quoted into every notification.
const BOILERPLATE_LINE_RE = /підпис|подпис|зв.?язок|додаток|підтрим|поддерж|донат|t\.me\/|https?:\/\/|^\s*[✙@#]|^\s*[\p{Emoji}\s]+$/iu;

/**
 * The message with boilerplate removed, trimmed for quoting. A cut lands on a
 * line or sentence boundary where one exists — a quote that stops mid-word
 * reads as a broken bot, not a long message.
 */
export function quoteMessage(text, maxLen = 280) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !BOILERPLATE_LINE_RE.test(l));
  const joined = lines.join('\n').trim();
  if (joined.length <= maxLen) return joined;
  const head = joined.slice(0, maxLen - 1);
  const boundary = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('. '), head.lastIndexOf('! '));
  const cut = boundary > maxLen / 3 ? head.slice(0, boundary + 1) : head;
  return `${cut.trimEnd()}…`;
}

/**
 * Ukrainian text for one nationwide event. The channel's own words are quoted
 * because they carry the specifics (which airfield, how many) that a template
 * cannot, and the source is named so nobody has to take the bot's word for it.
 */
export function formatEventNotification({ kind, count = null, quote = '', channel = '', date = null }) {
  const meta = EVENT_KINDS[kind] ?? { emoji: '📡', title: kind };
  const headCount = count != null ? (kind === 'uav_launch' ? ` — ≈${count}` : ` (×${count})`) : '';
  const lines = [`${meta.emoji} ${b(meta.title)}${esc(headCount)}`];
  if (quote) {
    lines.push('');
    lines.push(i(`«${quote}»`));
  }
  const time = date ? fmtTime(date) : '';
  const source = [channel, time].filter(Boolean).join(' · ');
  if (source) {
    lines.push('');
    lines.push(`📡 ${esc(source)}`);
  }
  return lines.join('\n');
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
}
