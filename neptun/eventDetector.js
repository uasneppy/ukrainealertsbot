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

import { esc, b, i } from './telegramFormat.js';
import { mentionedRegions } from './regionMentions.js';

// Ukrainian keywords accept a Latin "i" inside Cyrillic words — channels type
// it often enough — and the Russian spellings the hyperlocal channels use.
const I = '[іi]';
const B = '(?<![а-яіїєґa-z])'; // word start; JS \b is ASCII-only

const re = (s) => new RegExp(s, 'iu');

const SUBJECT = {
  strategic: re(`${B}(?:стратег${I}чн|да рф|дальн[а-яіїє]* ав${I}ац|стратегическ|ту[\\s-]?95|ту[\\s-]?160|ту[\\s-]?22|оленья|оленьї|енгельс|шайковк|моздок|дягілев)`),
  mig31k:    re(`${B}(?:м${I}г|миг|mig)[\\s-]?31|${B}кинджал|${B}кинжал|${B}kinzhal`),
  kinzhal:   re(`${B}кинджал|${B}кинжал|${B}kinzhal`),
  kalibr:    re(`${B}кал${I}бр|${B}kalibr|нос${I}${I}?[вй]? .{0,40}мор|мор.{0,40}нос${I}${I}?`),
  ballistic: re(`${B}бал${I}ст|${B}баллист|${B}${I}скандер|${B}[кk][нn][\\s-]?23|${B}ор[єе]шн${I}к|швидк${I}сн[аі]? ц${I}л|скоростн[аяые]+ цел`),
  cruise:    re(`${B}крилат|${B}крылат|${B}кр(?![а-яіїєґa-z])|${B}х[\\s-]?(?:101|555|59|69)`),
  // Fired by Ту-22М3 and five times faster than a Х-101, so not "a cruise
  // missile" in anything that depends on how long people have.
  kh22:      re(`${B}[хx][\\s-]?(?:22|32)(?!\\d)`),
  zircon:    re(`${B}циркон|${B}он${I}кс`),
  // «мгКР»: a small cruise missile of the same class, posted the same way.
  banderol:  re(`${B}бандерол|${B}мгкр(?![а-яіїєґ])`),
  uav:       re(`${B}(?:р?бпла|бпак|шахед|герань|геран|дрон|мопед|ударн(?:і|их|ые|ых)|реактивн)`),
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
// «Вихід балістики», «Виходи Циркону» — a missile leaving. Not aircraft going
// out to their launch lines, and not ships putting to sea.
const MISSILE_OUT_RE = re(`${B}вих(?:${I}д|оди|оду|од${I}в)(?![а-яіїєґ])(?! на (?:пуск|рубеж))(?! борт)`);
const DESCENT_RE  = re(`${B}спуск`);
// A drone that is «в повітрі» is not a drone being launched.
const DRONE_TAKEOFF_RE = re(`${B}зл${I}т|${B}зльот|${B}злет${I}л|${B}взлет|${B}взлёт|${B}вил${I}т|${B}вылет`);
const AT_SEA_RE   = re(`${B}вийш|${B}вихід|${B}вывед|${B}вывел|${B}вышл|${B}вивед|${B}вивел|${B}у мор|${B}в мор|${B}на бойов`);
const DOUBT_RE    = re(`${B}ризик|${B}риск|${B}можлив|${B}[йіi]мов${I}рн|${B}вероятн|${B}не виключ`);
// The word itself, next to what makes a threat a possibility rather than an
// act: «може», «готові до», «очікуємо».
const THREAT_NOUN_RE = re(`${B}загроз|${B}угроз|${B}небезпек`);
const READY_RE    = re(`${B}готов|${B}готу[єю]|${B}п${I}дготов|${B}планує|${B}до (?:перш[а-яіїє]* |нов[а-яіїє]* )?пуск`);
const HEDGE_RE    = re(`${B}може(?![а-яіїєґ])|${B}можуть|${B}оч${I}ку|${B}у раз${I}|${B}в раз${I}`);
// «Ворог ймовірно виконав перші пуски»: said with a doubt, but said as done.
const PERFORMED_RE = re(`${B}викона(?:в|л)|${B}зд${I}йсни(?:в|л)|${B}зд${I}йснено|${B}в${I}дбу(?:вс|вш|л)|${B}заф${I}ксова|${B}розпоча|${B}поча(?:в|л)|${B}произвел|${B}зафиксирова`);

// «Курс» the word. «З Курська» is where from — it used to match, and every
// ballistic threat out of Kursk went to every chat as a launch.
const COURSE_WORD_RE = re(`${B}курс(?!к|ьк|щин|ант)`);
// Oblast centres and the towns ballistics is most often reported on. «на рівні»
// is "at the level of", so Рівне is spelt out to its ending.
const TO_CITY_RE  = re(`${B}на (?:київ|ки[їі]в|одес|дн${I}пр|харк${I}в|запор|микола|льв${I}в|полтав|черн|суми|житомир|в${I}нниц|кременчу|кривий|черкас|херсон|хмельниц|старокост|луцьк|р${I}вне|терноп|ужгород|${I}вано-франк|франк${I}вськ|кропивниц|б${I}лу церкв|павлоград|умань|кам'янськ|н${I}копол|васильк${I}в|миргород|конотоп|шостк|${I}зма[їі]л|краматорськ|слов'янськ|чугу[їі]в|бровар|борисп${I}л)`);

const TO_OBLAST_RE = re(`${B}на [а-яіїєґ'-]+(?:щин|ччин)у|${B}на [а-яіїєґ'-]+(?:ську|цьку|зьку|скую|цкую) обл`);

// A missile already on its way: «повз Полтаву у напрямку…», «вектор Канів»,
// «заходять на…», «входження у повітряний простір» — or simply counted next to
// a place («Черкаси 4 групи КР», «Чернігів 3х Х-32»).
const MOVE_RE     = re(`${B}повз|${B}напрям|${B}вектор|${B}дал${I}(?![а-яіїєґ])|${B}через |${B}заход[ия]|${B}зайшл|${B}вх${I}д|${B}входжен|${B}ув${I}йшл|${B}прол${I}т|${B}прол[еі]т|на м${I}сто|${B}атак(?!ува|ован)`);
// «Наближення Циркону Київ/Бровари» names no course and no verb. Read for
// Zircon alone: a drone or an aircraft «наближається» in every other post.
const APPROACH_RE = re(`${B}наближенн`);
// «По балістичних цілях чисто»: nothing was launched, and it is no all-clear
// either, which would take people out of the shelter on a monitoring channel's
// word. «Чисто балістична атака» means «purely» and is left alone.
const CLEAR_RE    = re(`${B}чисто(?![а-яіїєґ])(?!\\s+бал)`);
const GROUPS_RE   = re(`${B}груп(?:а|и|у)?(?![а-яіїєґ])|(?<!\\d)\\d{1,2}\\s?[хx×](?![\\s-]?\\d)`);
// Shot down, lost or being looked for: nothing is coming.
const DOWNED_RE   = re(`${B}м${I}нус|${B}зби(?:т|л|в)|${B}знищ|${B}впал|${B}дорозв${I}д`);
// What a post says afterwards, or about hardware nobody has fired: «атакувала
// Харків ракетою, двоє поранених», «розмістили «Орєшнік» у Білорусі».
const AFTERMATH_RE = re(`${B}поранен|${B}постражд|${B}загибл|${B}загинул|${B}атакува(?:в|л)|${B}атакован`);
const HARDWARE_NEWS_RE = re(`${B}розм${I}[сщ]|${B}розгорн|${B}розташ|${B}постав(?:к|ил|ля)|${B}вироб|${B}закуп`);
const MISSILE_WORD_RE = re(`${B}ракет[аиу](?![а-яіїєґ])`);
// Moving between airfields, or practising. The channels report every one of
// these flights, and none of them is on its way to a launch line.
const RELOCATION_RE = re(`${B}передислок|${B}перебазув|${B}тренув|${B}навчальн`);
const GUESS_RE    = re(`${B}[йіi]мов${I}рн|${B}можлив|${B}може(?![а-яіїєґ])|${B}не виключ|${B}мабуть`);
const PREPARE_RE  = re(`${B}п${I}дготов|${B}комун${I}кац|${B}готу[єю]|${B}оч${I}ку[а-яіїє]* (?:застосув|вил${I}т|зл${I}т)`);
const MASS_STRIKE_RE = re(`${B}мрау(?![а-яіїєґ])|${B}(?:масован|комб${I}нован)[а-яіїє]* (?:[а-яіїє-]+ )?(?:удар|атак|обстр${I}л)`);
const EXPECTED_STRIKE_RE = re(`${B}завдасть|${B}готу[єю]|${B}готовий|${B}п${I}дготов|${B}планує|${B}оч${I}ку|${B}загроз|${B}[йіi]мов${I}рн|${B}найближч`);
const OUR_SIDE_RE = re(`${B}сил[аи]?м?и? оборони|${B}пов${I}трян[іi] сил|${B}наш[аіої]`);

// «Мінус 1 Циркон, ще 2 на Київ»: the other ones are a report of their own.
const OTHERS_RE = re(`^(?:та |${I} |й |а )?(?:ще|${I}нш|решт|також|друг|нов)`);

// Part of a sentence, as commas, colons and dashes set it off. Not a decimal.
const CLAUSE_SPLIT_RE = /,\s+|;\s*|:\s+|\s\(|\s[—–-]\s/gu;
// «…, ймовірно, о 04:30» — a doubt about all that stands before it, and not a
// sentence about something else.
const LONE_GUESS_RE = re(`^(?:[йіi]мов${I}рно|можливо|мабуть|ор${I}єнтовно)(?:,? (?:(?:о|об|п${I}сля|близько|до|не ран${I}ше) )?\\d.*)?$`);
// «Загроза балістики, пуски з Брянська»: the nominative says it happened. In
// «загроза балістики, пусків Циркону» the genitive is still the threat's.
const NEW_LAUNCH_RE = re(`^(?:(?:вже|є|ф${I}ксу[а-яіїє]+|нов[а-яіїє]+|перш[а-яіїє]+|повторн[а-яіїє]+|масован[а-яіїє]+) )*(?:за)?пуски?(?![а-яіїєґ])`);
const BOMB_RE = re(`${B}каб(?![а-яіїєґ])|${B}каб${I}в|${B}ав${I}абомб|${B}умпк|${B}рсзв`);

// «Загрози Цирконів немає». Not «часу немає» beside a launch.
const DENIED_RE = re(`${B}(?:загроз|небезпек|(?:за)?пуск)[^,;]{0,60} нема|${B}нема[єе]? (?:[а-яіїєґ']+ ){0,2}(?:загроз|небезпек|(?:за)?пуск)`);

// A sentence that says it did NOT happen, or that it is over, is dropped whole.
const NEGATION_RE = re(`${B}не (?:заф${I}ксов|було|п${I}дтверд|спостер|зазнач|фиксир|было|подтвержд|активн|вбача)|${B}неактивн|${B}без (?:(?:за)?пуск|крилат|ракет|бал${I}ст|загроз)|в${I}дсутн|отсутств|спростов|опроверг|фейк|${B}минул|${B}знят|${B}в${I}дб${I}й|${B}отбой|скасов|отмен|${B}зак${I}нч|${B}заверш|${B}посадк|${B}приземл|${B}с${I}в на|${B}сели на|${B}сіли на|${B}повернул|${B}вернул`);

// «Відбій загрози балістики» ends something, and people sit in shelters
// waiting for it. The word order matters: «Загроза балістики, відбій» for one
// city is a retraction, not this.
const STAND_DOWN = [
  ['ballistic_over', re(`${B}в${I}дб${I}й.{0,40}(?:загроз|небезпек).{0,40}бал${I}ст|${B}в${I}дб${I}й бал${I}стичн`)],
  ['mig31k_over', re(`${B}в${I}дб${I}й.{0,40}(?:загроз|небезпек).{0,40}(?:м${I}г[\\s-]?31|кинджал)`)],
];

// …and nothing but that. «Відбій … ще не оголошено», «чекаємо на відбій», «до
// відбою» all hold the same words, and an all-clear that is not one takes
// people out of the shelter. Every real one in the corpus starts with the word.
const STAND_DOWN_START_RE = re(`^(?:(?:увага|оголошено|оф${I}ц${I}йно|загальний|повний)[,:]? )*в${I}дб${I}й(?![а-яіїєґ])`);
const STAND_DOWN_DOUBT_RE = re(`${B}(?:не|ще|поки|доки|п${I}сля|якщо|коли|буде|майже|частков[а-яіїє]*|чека[а-яіїє]*|оч${I}ку[а-яіїє]*)(?![а-яіїєґ])|\\?`);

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

// Posts that announce themselves as something other than a report: the nightly
// assessment, the morning tally. Their channels tag them.
const LABELLED_SUMMARY_RE = re(`оц${I}нк[аи] загроз|#обстановка|#зведення|збито\\s*/\\s*подавлено`);
const NIGHT_OF_RE = re(`${B}[ву] н${I}ч на \\d`);
// From such a sentence on, a post looks back: «Ввечері ворогом було завдано
// удару» over a list, «По Києву було застосовано 12х Іскандер-М» under a
// stand-down, «за перший тиждень грудня відбили два удари».
const LOOKBACK_RE = re(`${B}було (?:застосован|завдан|випущен|запущен|збит|знищен)|${B}зг${I}дно з[і]? зв${I}т|${B}за (?:перш|минул|останн)[а-яіїє]* (?:тижд|тижн|м${I}сяц|добу|дн)`);
// Two days ahead is a forecast, not a warning to act on now.
const FAR_HORIZON_RE = re(`${B}найближч[а-яіїє]* \\d+(?:\\s*[–—-]\\s*\\d+)? (?:год|д${I}б|дн)`);

// An outlook says what the enemy has and what the night may bring: «підвіз на
// пускові локації», «ракетний арсенал: Іскандер-М — до 40 од», «на сьогоднішню
// ніч ризик підвищено». Nothing in it has been launched. Elsewhere a bare
// «Балістика на Харків» is a launch report; inside an outlook a bare mention is
// an inventory line, so there a launch needs its own verb, course, target or
// direction, or to be the one-word shout «Балістика!».
const STOCK_RE = re(`${B}арсенал|${B}накопич|${B}п${I}дв${I}з|${B}п${I}двез|${B}зав${I}з|${B}завез|пусков(?:${I}|их) локац|${B}має (?:ор${I}єнтовно|близько|приблизно|до )|${B}в наявност${I}|${B}запас(?:и|${I}в|ах|ом)?${NOT_LETTER}`);
const FORECAST_RE = re(`ризик[^.!?\\n]{0,80}(?:п${I}двищ|зрос|висок)|${B}на (?:сьогодн${I}шню|найближчу|наступну|цю) н${I}ч${NOT_LETTER}|${B}найближч(?:ими|${I}|у|о[їі]) (?:годин|доб|н${I}ч)|${B}прогноз|${B}завдасть|${FAR_HORIZON_RE.source}`);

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
  strike_prepare:    { category: 'strategic', emoji: '📻', title: 'Ознаки підготовки удару' },
  strategic_takeoff: { category: 'strategic', emoji: '✈️', title: 'Зліт стратегічної авіації' },
  cruise_threat:     { category: 'strategic', emoji: '⚠️', title: 'Загроза пусків крилатих ракет' },
  cruise_launch:     { category: 'strategic', emoji: '🚀', title: 'Пуски крилатих ракет' },
  cruise_inbound:    { category: 'strategic', emoji: '🚀', title: 'Крилаті ракети в повітряному просторі України' },
  kh22_launch:       { category: 'strategic', emoji: '🚀', title: 'Пуск ракет Х-22/Х-32', inFlight: 'Ракети Х-22/Х-32 у повітрі' },
  kalibr_carriers:   { category: 'kalibr',    emoji: '🚢', title: 'Носії «Калібрів» у морі' },
  kalibr_launch:     { category: 'kalibr',    emoji: '🚀', title: 'Пуски «Калібрів»' },
  mig31k_takeoff:    { category: 'mig31k',    emoji: '🛩', title: 'Зліт МіГ-31К — загроза «Кинджалів»' },
  kinzhal_launch:    { category: 'mig31k',    emoji: '💥', title: 'Пуск «Кинджалів»' },
  mig31k_over:       { category: 'mig31k',    emoji: '🟢', title: 'Відбій загрози «Кинджалів»' },
  ballistic_threat:  { category: 'ballistic', emoji: '⚠️', title: 'Загроза балістики' },
  ballistic_launch:  { category: 'ballistic', emoji: '💥', title: 'Пуск балістики', inFlight: 'Балістика' },
  zircon_threat:     { category: 'ballistic', emoji: '⚠️', title: 'Загроза «Цирконів» / «Оніксів»' },
  zircon_launch:     { category: 'ballistic', emoji: '💥', title: 'Пуск «Циркон» / «Онікс»', inFlight: '«Циркон» / «Онікс» у повітрі' },
  ballistic_over:    { category: 'ballistic', emoji: '🟢', title: 'Відбій загрози балістики' },
  // A missile on one named city. Never nationwide: it goes to the chats of
  // that city and its oblast (see eventWatcher.js).
  missile_local:     { category: 'targets',   emoji: '🚀', title: 'Ракета' },
  uav_launch:        { category: 'uav',       emoji: '🛵', title: 'Пуски ударних БпЛА' },
});

/** What each stand-down ends: those kinds are news again the next time. */
export const CLOSES = Object.freeze({
  ballistic_over: ['ballistic_threat', 'ballistic_launch', 'zircon_threat', 'zircon_launch'],
  mig31k_over: ['mig31k_takeoff', 'kinzhal_launch'],
});

/** Within one post the later stage is the news; the earlier one is its preamble. */
export const OUTRANKS = {
  strategic_takeoff: ['strike_prepare', 'cruise_threat'],
  cruise_launch:     ['strike_prepare', 'cruise_threat', 'strategic_takeoff'],
  cruise_inbound:    ['strike_prepare', 'cruise_threat'],
  kh22_launch:       ['strike_prepare', 'cruise_threat'],
  kalibr_launch:     ['kalibr_carriers'],
  kinzhal_launch:    ['mig31k_takeoff'],
  ballistic_launch:  ['ballistic_threat'],
  zircon_launch:     ['zircon_threat'],
};

/** The events of one post without the stages its own later ones make redundant. */
export function leadingEvents(events) {
  const outranked = new Set(events.filter((e) => !e.unsure).flatMap((e) => OUTRANKS[e.kind] ?? []));
  return events.filter((e) => !outranked.has(e.kind));
}

/**
 * Which subjects a post has to name before a kind may be announced from it.
 * The classifier's verdict is checked against this: a model can misread a
 * post, but it must not be able to announce a weapon the post never mentions.
 */
const KIND_SUBJECTS = {
  strike_prepare:    ['strategic', 'mass'],
  strategic_takeoff: ['strategic'],
  cruise_threat:     ['cruise', 'kh22', 'strategic'],
  cruise_launch:     ['cruise', 'strategic'],
  cruise_inbound:    ['cruise', 'kalibr'],
  kh22_launch:       ['kh22'],
  kalibr_carriers:   ['kalibr'],
  kalibr_launch:     ['kalibr', 'cruise'],
  mig31k_takeoff:    ['mig31k'],
  kinzhal_launch:    ['mig31k'],
  mig31k_over:       ['mig31k'],
  ballistic_threat:  ['ballistic'],
  ballistic_launch:  ['ballistic'],
  ballistic_over:    ['ballistic'],
  zircon_threat:     ['zircon'],
  zircon_launch:     ['zircon'],
  missile_local:     ['banderol', 'missile'],
  uav_launch:        ['uav'],
};

/** True when the post names the weapon or aircraft that `kind` is about. */
export function mentionsSubject(kind, text) {
  const s = normalizeText(text);
  const named = { ...SUBJECT, mass: MASS_STRIKE_RE, missile: MISSILE_WORD_RE };
  return (KIND_SUBJECTS[kind] ?? []).some((key) => named[key].test(s));
}

/** True when the line is about any weapon or aircraft at all. */
export function namesWeapon(text) {
  const s = normalizeText(text);
  return MISSILE_WORD_RE.test(s) || Object.values(SUBJECT).some((r) => r.test(s));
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
const COUNT_TIMES_RE = /(\d{1,2})\s*[хx×]\s*(?:міг|ту|су|р?бпла|шахед|[хx]-?\d|циркон|онікс|бандерол)/iu;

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

const isHedged = (s) => THREAT_NOUN_RE.test(s) || READY_RE.test(s) || DOUBT_RE.test(s) || HEDGE_RE.test(s);

/** The parts of a sentence between its commas and dashes, each with where it begins. */
function clausesOf(s) {
  const out = [];
  let from = 0;
  for (const m of s.matchAll(CLAUSE_SPLIT_RE)) {
    out.push({ text: s.slice(from, m.index).trim(), at: from });
    from = m.index + m[0].length;
  }
  out.push({ text: s.slice(from).trim(), at: from });
  return out.filter((c) => c.text);
}

/**
 * True when `voids` (shot down, moving house) takes back the whole sentence:
 * unless one of its parts is about others, and shows them in the act.
 */
function takenBack(s, voids, shows) {
  if (!voids.test(s)) return false;
  const parts = clausesOf(s);
  const live = parts.filter((c) => !voids.test(c.text) && shows(c.text));
  const voidedAreOthers = parts.some((c) => voids.test(c.text) && OTHERS_RE.test(c.text));
  return !live.some((c) => voidedAreOthers || OTHERS_RE.test(c.text));
}

function detectInSentence(s, context) {
  if (!s) return [];
  if (DENIED_RE.test(s)) {
    // Only that part is denied: «Пуски КР, інформації про кількість пусків
    // немає». The rest has to be a report in its own words.
    const rest = clausesOf(s).filter((c) => !DENIED_RE.test(c.text)).map((c) => c.text).join(', ');
    return DENIED_RE.test(rest) ? [] : detectInSentence(rest, { ...context, concrete: true }).filter((e) => !e.unsure);
  }
  if (NEGATION_RE.test(s)) {
    const clauses = s.split(CONTRAST_SPLIT_RE).filter(Boolean);
    const live = clauses.length < 2
      ? []
      : clauses.filter((c) => !NEGATION_RE.test(c)).flatMap((c) => detectInClause(c, context));
    if (live.length) return live;
    const over = STAND_DOWN.find(([, r]) => r.test(s));
    // «Відбій загрози балістики по Харкову» is one city's, «… з півночі» one
    // direction's; the threat stands everywhere else, and an all-clear must
    // not be read too widely.
    const whole = over && STAND_DOWN_START_RE.test(s) && !STAND_DOWN_DOUBT_RE.test(s)
      && !DIRECTION_RE.test(s) && !mentionedRegions(s).size;
    return whole ? [{ kind: over[0], count: null, sentence: s }] : [];
  }
  return detectInClause(s, context);
}

/** Kinds that say something may come, as opposed to something that has left. */
const WARNING_KINDS = new Set(['strike_prepare', 'cruise_threat', 'ballistic_threat', 'zircon_threat', 'kalibr_carriers']);
const isLaunch = (e) => !e.unsure && (e.kind.endsWith('_launch') || e.kind === 'cruise_inbound');

/**
 * «Пуски балістики з Брянщини, загроза для Києва»: the threat is what follows
 * from the launch, not a doubt about it. When the sentence as a whole reads as
 * a warning, what stands before its first doubtful part is read by itself.
 */
function detectInClause(s, context) {
  const whole = judgeClause(s, context);
  if (whole.some(isLaunch) || !isHedged(s)) return whole;
  const parts = clausesOf(s);
  const doubt = parts.findIndex((c) => isHedged(c.text));
  if (doubt < 1 || LONE_GUESS_RE.test(s.slice(parts[doubt].at)) || LONE_GUESS_RE.test(parts[doubt].text)) return whole;
  const said = judgeClause(s.slice(0, parts[doubt].at), { ...context, concrete: true })
    .filter((e) => !e.unsure && !WARNING_KINDS.has(e.kind));
  return said.length ? said : whole;
}

/** A bare «Балістика на…» is a shout; a sentence this long is prose. */
const SHOUT_MAX_LEN = 120;

/**
 * @param {string} s  one normalised clause
 * @param {object} context
 * @param {boolean} context.strict  past the first stock, forecast or look-back
 *   sentence of the post: a bare mention is no longer a report
 * @param {boolean} context.far     the post talks about the days ahead: its
 *   threats are not for tonight's shelter
 * @param {boolean} context.concrete  a piece of a longer sentence: a bare
 *   mention in it is no report either
 */
function judgeClause(s, { strict = false, far = false, concrete = false } = {}) {
  const subj = Object.fromEntries(Object.entries(SUBJECT).map(([k, r]) => [k, r.test(s)]));
  const threatNoun = THREAT_NOUN_RE.test(s);
  const ready = READY_RE.test(s);
  const hedged = isHedged(s);
  const performed = PERFORMED_RE.test(s) && !ready;
  const named = LAUNCH_RE.test(s);
  // A launch that happened, as opposed to one that is feared or prepared:
  // «Борти готові до перших пусків» once stood for the launch itself, and the
  // real one 25 minutes later was taken for a repeat.
  const launch = named && (performed || !hedged || launchedAfterThreat(s));
  const left = MISSILE_OUT_RE.test(s) && !threatNoun;
  const takeoff = TAKEOFF_RE.test(s);
  const activity = AIRCRAFT_ACTIVITY_RE.test(s);
  const course = COURSE_WORD_RE.test(s);
  const toCity = TO_CITY_RE.test(s) || TO_OBLAST_RE.test(s);
  const kinds = new Map(); // kind → extra fields
  const add = (kind, extra = {}) => { if (!kinds.has(kind)) kinds.set(kind, extra); };
  let bare = false;

  if (subj.mig31k) {
    if (launch && (subj.kinzhal || !subj.strategic)) add('kinzhal_launch');
    else if (takeoff || activity || hedged) add('mig31k_takeoff');
  }

  // Weapons with a name of their own are read under it, never as "a cruise
  // missile", even where the channel spells out «крилата ракета «Циркон»».
  const special = subj.kh22 || subj.zircon || subj.banderol;
  const inMotion = (part) => MOVE_RE.test(part) || COURSE_WORD_RE.test(part) || TO_CITY_RE.test(part) || TO_OBLAST_RE.test(part)
    || (!strict && GROUPS_RE.test(part));
  const downed = takenBack(s, DOWNED_RE, inMotion);
  const moving = !downed && !AFTERMATH_RE.test(s) && inMotion(s);

  if (subj.strategic && !subj.kh22) {
    if (named) add(launch ? 'cruise_launch' : 'cruise_threat');
    else if (PREPARE_RE.test(s) || threatNoun) add('strike_prepare');
    else if ((takeoff || activity) && (GUESS_RE.test(s) || !takenBack(s, RELOCATION_RE, (part) => TAKEOFF_RE.test(part) || AIRCRAFT_ACTIVITY_RE.test(part)))) {
      add('strategic_takeoff');
    }
  } else if (MASS_STRIKE_RE.test(s) && EXPECTED_STRIKE_RE.test(s) && !OUR_SIDE_RE.test(s) && !WAS_RE.test(s)) {
    add('strike_prepare');
  }

  for (const [on, launchKind, threatKind] of [
    [subj.kh22, 'kh22_launch', 'cruise_threat'],
    [subj.zircon, 'zircon_launch', 'zircon_threat'],
  ]) {
    if (!on) continue;
    if (launch || left) add(launchKind);
    else if (named || threatNoun) add(threatKind);
    else if (moving || (launchKind === 'zircon_launch' && !hedged && !downed && APPROACH_RE.test(s))) {
      add(launchKind, { track: true });
    }
  }

  if (subj.kalibr) {
    if (launch) add('kalibr_launch');
    // In an outlook «підготовлено до 20 КРМБ «Калібр»» is a stock, not ships at sea.
    else if (AT_SEA_RE.test(s) || (hedged && !(strict && !threatNoun))) add('kalibr_carriers');
    else if (moving) add('cruise_inbound', { track: true });
  } else if (subj.cruise && !special && !subj.strategic && !subj.mig31k) {
    // "Пуски крилатих ракет з акваторії Чорного моря" — sea-launched = Kalibr.
    if (launch) add(/мор|акватор/iu.test(s) ? 'kalibr_launch' : 'cruise_launch');
    else if (subj.ballistic) { /* «атака балістикою та крилатими ракетами»: the ballistics is the urgent half */ }
    else if (named || threatNoun) add('cruise_threat');
    else if (moving) add('cruise_inbound', { track: true });
  }

  const cleared = CLEAR_RE.test(s) && !clausesOf(s).some((c) => !CLEAR_RE.test(c.text) && stillReports(c.text));

  if (subj.ballistic && !subj.mig31k && !cleared) {
    // Any concrete report — a launch, a course, a "fast target" — is a launch;
    // "загроза застосування" wording is the advisory. A bare mention with
    // neither is how the channels shout a launch («Балістика на Харків!»),
    // except once an outlook has begun, where it is a line of the inventory.
    const fast = /швидк[іi]сн|скоростн/iu.test(s);
    if (launch || left || course) add('ballistic_launch');
    // «‼️ Київ — спуск балістики! 13та» — one missile coming down on one city,
    // posted once per missile. The first is the launch; the rest are that city's.
    else if (DESCENT_RE.test(s)) add('ballistic_launch', { track: true });
    else if (threatNoun) add('ballistic_threat');
    else if (toCity || fast) add('ballistic_launch');
    else if (hedged) add('ballistic_threat');
    else if (DIRECTION_RE.test(s)) add('ballistic_launch');
    else if (!strict && !concrete && s.length <= SHOUT_MAX_LEN
      && !DOWNED_RE.test(s) && !AFTERMATH_RE.test(s) && !HARDWARE_NEWS_RE.test(s)) add('ballistic_launch');
    else bare = true;
  }

  // «Дві ракети на Харків», «Кременчук - бандероль!»: a missile and a place.
  const weapon = subj.ballistic || subj.kalibr || subj.kh22 || subj.zircon || subj.cruise || subj.strategic || subj.mig31k;
  if (!strict && !hedged && !downed && !AFTERMATH_RE.test(s) && !WAS_RE.test(s) && s.length <= SHOUT_MAX_LEN) {
    if (subj.banderol && (moving || mentionedRegions(s).size)) add('missile_local', { track: true });
    else if (!weapon && !subj.uav && MISSILE_WORD_RE.test(s) && (course || toCity)) add('missile_local', { track: true });
  }

  if (subj.uav && (launch || DRONE_TAKEOFF_RE.test(s)) && !subj.strategic && !subj.mig31k) add('uav_launch');

  if (far) for (const kind of ['ballistic_threat', 'zircon_threat', 'cruise_threat']) kinds.delete(kind);

  const count = kinds.size ? extractCount(s) : null;
  const events = [...kinds].map(([kind, extra]) => ({
    kind,
    // «9 груп КР»: groups, not missiles, and the number changes by the minute.
    count: kind === 'cruise_inbound' ? null : count,
    sentence: s,
    ...extra,
  }));
  // Keywords cannot tell an inventory line from a shout that follows a
  // forecast. Not announced on their word; kept for a reader who can tell.
  // No count: «Іскандер-М — до 40 од» is a stock, not forty launches.
  if (bare) events.push({ kind: 'ballistic_launch', count: null, sentence: s, unsure: true });
  return events;
}

/**
 * True when a part of a sentence reports by itself, whatever «чисто» says in
 * another: a launch or a course, or ballistics with a place, a direction or the
 * word «загроза». A missed launch costs more than a false one. «Було 3
 * балістики на Київ» is what has been cleared, and a bare mention says nothing.
 */
function stillReports(part) {
  if (WAS_RE.test(part)) return false;
  if ([LAUNCH_RE, MISSILE_OUT_RE, COURSE_WORD_RE, DESCENT_RE].some((r) => r.test(part))) return true;
  return SUBJECT.ballistic.test(part)
    && ([THREAT_NOUN_RE, TO_CITY_RE, TO_OBLAST_RE, DIRECTION_RE, MOVE_RE].some((r) => r.test(part))
      || mentionedRegions(part).size > 0);
}

/** A part of its own that says «пуски», after nothing but the word «загроза». */
function launchedAfterThreat(s) {
  const parts = clausesOf(s);
  return parts.some((c, n) => n > 0
    && NEW_LAUNCH_RE.test(c.text) && !isHedged(c.text) && !BOMB_RE.test(c.text)
    && parts.slice(0, n).every((p) => !READY_RE.test(p.text) && !DOUBT_RE.test(p.text) && !HEDGE_RE.test(p.text)));
}

/** True for a periodic status summary, which restates rather than reports. */
export function isDigest(text) {
  const raw = String(text ?? '');
  const head = raw.slice(0, 200);
  if (LABELLED_SUMMARY_RE.test(raw)) return true;
  if (DIGEST_HEADING_RE.test(head) || RETROSPECTIVE_RE.test(head)) return true;
  const tally = RESULT_RE.test(raw);
  if (NIGHT_OF_RE.test(head) && tally) return true;
  if (TONIGHT_RE.test(head) && (tally || WAS_RE.test(raw))) return true;
  if (AS_OF_RE.test(head)) {
    // «Відмічено зліт 7х бортів Ту-95мс … станом на 03:20» and four lines of
    // detail: the clock stands inside the news, not over a list.
    const line = raw.split('\n').find((l) => AS_OF_RE.test(l)) ?? '';
    if (!tally && SUBJECT.strategic.test(line) && TAKEOFF_RE.test(line)) return false;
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
 * @returns {Array<{ kind: string, count: number|null, sentence: string, track?: true, note?: string, unsure?: true }>}
 *          Distinct kinds in the order found; count is the first number that
 *          reads as a quantity (or null); sentence is the triggering sentence
 *          in the channel's own casing, for quoting. `track` marks a missile
 *          reported on its way rather than leaving; `note` is the channel's own
 *          sentence with the time it expects.
 */
export function detectEvents(text, { unsure = false } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim() || isDigest(raw)) return [];
  // An outlook starts at its first stock or forecast sentence, a look back at
  // its first «було завдано». What the channel shouted before that —
  // «Балістика на Черкаси! Ризик повторних атак підвищено.» — is a live report
  // and is read as one.
  let strict = false;
  let far = false;
  const found = new Map();
  const doubted = new Map();
  // Split with the delimiters kept: what ended a sentence tells a shout
  // («Балістика!») from a heading («Балістика» above a list).
  const parts = raw.split(SENTENCE_SPLIT_KEEP_RE);
  for (let n = 0; n < parts.length; n += 2) {
    const original = parts[n].replace(SENTENCE_PREFIX_RE, '').trim();
    const s = normalizeText(original);
    strict ||= isOutlook(s) || LOOKBACK_RE.test(s);
    far ||= FAR_HORIZON_RE.test(s);
    const shout = (parts[n + 1] ?? '').startsWith('!') && SHOUT_RE.test(s);
    for (const ev of detectInSentence(s, { strict: strict && !shout, far })) {
      if (ev.unsure) {
        if (!doubted.has(ev.kind)) doubted.set(ev.kind, { ...ev, sentence: original });
        continue;
      }
      const prev = found.get(ev.kind);
      // A launch says more than a sighting; a number says more than none.
      const better = !prev
        || (prev.track && !ev.track)
        || (prev.count == null && ev.count != null && Boolean(prev.track) === Boolean(ev.track));
      if (better) found.set(ev.kind, { ...ev, sentence: original });
    }
  }
  // «Загроза балістики! Ракета вийшла з Брянщини, летить на Київ»: that missile
  // is the ballistic one, already told; only a Бандероль is a weapon of its own.
  const local = found.get('missile_local');
  if (local && !SUBJECT.banderol.test(normalizeText(local.sentence))
    && [...found.keys()].some((k) => k !== 'missile_local' && k !== 'uav_launch')) found.delete('missile_local');
  // «Відбій загрози балістики. Загроза з півдня зберігається»: not over.
  for (const [over, ended] of Object.entries(CLOSES)) if (ended.some((kind) => found.has(kind))) found.delete(over);
  const sure = [...found.values()];
  if (sure.some((ev) => TIMED_KINDS.has(ev.kind))) {
    const note = expectedNote(raw);
    if (note) for (const ev of sure) if (TIMED_KINDS.has(ev.kind) && ev.sentence !== note) ev.note = note;
  }
  if (!unsure) return sure;
  return [...sure, ...[...doubted.values()].filter((ev) => !found.has(ev.kind))];
}

// Stages hours or tens of minutes before anything arrives, where a channel's
// «від 05:40 очікуємо» is worth more than the event itself.
const TIMED_KINDS = new Set(['strike_prepare', 'strategic_takeoff', 'cruise_threat', 'cruise_launch', 'kalibr_launch']);
const CLOCK_RE = re(`\\d{1,2}:\\d{2}|\\d{1,2}(?:\\s*[–-]\\s*\\d{1,2})?\\s*(?:год[а-яіїє]*\\s*)?(?:ранку|ноч${I}|вечора)`);
const EXPECTS_RE = re(`${B}оч${I}ку|${B}ор${I}єнтовн|рубеж|${B}п${I}дл${I}т|${B}прибут|${B}ближче до|${B}не ран${I}ше|пов${I}трян[а-яіїє]* прост`);

/** The channel's own sentence saying when to expect something, or ''. */
export function expectedNote(text) {
  for (const part of String(text ?? '').split(SENTENCE_SPLIT_RE)) {
    const sentence = part.replace(SENTENCE_PREFIX_RE, '').trim();
    const s = normalizeText(sentence);
    if (!/станом на/iu.test(s) && CLOCK_RE.test(s) && EXPECTS_RE.test(s)) return sentence;
  }
  return '';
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

/** Older than this, a post is no longer "just now" and says so. */
const AGE_NOTE_MS = 3 * 60_000;

/**
 * Ukrainian text for one event. The channel's own words are quoted because
 * they carry the specifics (which airfield, how many) that a template cannot,
 * and the source is named so nobody has to take the bot's word for it.
 *
 * @param {object} event        from eventWatcher
 * @param {string} [event.note] the channel's sentence with the time it expects
 * @param {string[]} [event.own] the reading chat's own regions that the post
 *   names. They go first: a phone shows two lines, and «це на нас» is the one
 *   thing everybody in the group needs from them
 * @param {number} [event.ageMs] how old the post was when it was read — a
 *   launch announced after a restart may be ten minutes old, and must say so
 */
export function formatEventNotification({ kind, count = null, quote = '', channel = '', date = null, track = false, note = '', ageMs = null, own = [] }) {
  const meta = EVENT_KINDS[kind] ?? { emoji: '📡', title: kind };
  const title = track && meta.inFlight ? meta.inFlight : meta.title;
  const headCount = count != null ? (kind === 'uav_launch' ? ` — ≈${count}` : ` (×${count})`) : '';
  const lines = [`${meta.emoji} ${b(title)}${esc(headCount)}`];
  if (own.length) lines.unshift(`🎯 ${b(`Стосується вас: ${own.join(', ')}`)}`);
  if (quote) {
    lines.push('');
    lines.push(i(`«${quote}»`));
  }
  if (note) {
    lines.push('');
    lines.push(`🕒 ${esc(note)}`);
  }
  if (CLOSES[kind]) {
    // The siren has its own відбій. People leave shelters on this word.
    lines.push('');
    lines.push(i('Якщо у вас ще триває тривога, залишайтеся в укритті до її відбою.'));
  }
  const time = date ? fmtTime(date) : '';
  const age = time && ageMs >= AGE_NOTE_MS ? ` (${Math.round(ageMs / 60_000)} хв тому)` : '';
  // Kontur is an aggregate of open sources, and its terms ask that it says so.
  const by = channel === 'КОНТУР' ? 'КОНТУР, неофіційні дані' : channel;
  const source = [by, `${time}${age}`].filter(Boolean).join(' · ');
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
