/**
 * Resolves Ukrainian region/city names (in any common grammatical case) from
 * free-form chat text like "тривога в Києві" or "чому тривога в київській області".
 *
 * Matching is prefix-based: every region carries a list of lowercase prefixes
 * covering its declensions ("києв" matches "Києві"/"Києва", "київськ" matches
 * "київській"/"київської"…). The longest matching prefix wins; city-vs-oblast
 * ties (e.g. "донецьк" the city vs "донецька" the oblast) are broken by the
 * word "область" or an adjective ending ("-ій") in the query.
 */

// ── Oblast definitions (GeoJSON `properties.key` values) ─────────────────────

const OBLAST_EXTRA_PREFIXES = {
  'вінницька':          ['вінниччин', 'винницк'],
  'волинська':          ['волин'],
  'дніпропетровська':   ['дніпропетровщин', 'днепропетровск'],
  'донецька':           ['донеччин', 'донецк'],
  'житомирська':        ['житомирщин'],
  'закарпатська':       ['закарпатт', 'закарпать'],
  'запорізька':         ['запоріжчин', 'запорожск'],
  'івано-франківська':  ['франківськ', 'прикарпатт'],
  'кіровоградська':     ['кіровоградщин'],
  'луганська':          ['луганщин'],
  'львівська':          ['львівщин', 'львовск'],
  'миколаївська':       ['миколаївщин', 'николаевск'],
  'одеська':            ['одещин', 'одесск'],
  'полтавська':         ['полтавщин'],
  'рівненська':         ['рівненщин', 'ровенск'],
  'сумська':            ['сумщин'],
  'тернопільська':      ['тернопільщин'],
  'харківська':         ['харківщин', 'харьковск'],
  'хмельницька':        ['хмельниччин'],
  'черкаська':          ['черкащин'],
  'чернівецька':        ['буковин'],
  'чернігівська':       ['чернігівщин', 'черниговск'],
  'херсонська':         ['херсонщин'],
  'київська':           ['київщин', 'киевск'],
};

const ADJECTIVE_OBLAST_KEYS = Object.keys(OBLAST_EXTRA_PREFIXES);

const capitalizeWords = (s) =>
  s.replace(/(^|[\s\-])([а-яґєіїa-z])/g, (m, sep, ch) => sep + ch.toUpperCase());

const OBLAST_DEFS = [
  ...ADJECTIVE_OBLAST_KEYS.map((geoKey) => ({
    kind: 'oblast',
    geoKey,
    name: `${capitalizeWords(geoKey)} область`,
    // "київська" → prefix "київськ" covers every adjective declension
    prefixes: [geoKey.slice(0, -1), ...(OBLAST_EXTRA_PREFIXES[geoKey] ?? [])],
  })),
  {
    kind: 'oblast',
    geoKey: 'автономна республіка крим',
    name: 'АР Крим',
    // NB: no bare "автономн" / "арк" prefixes — they'd hijack everyday words
    // ("в автономному режимі", "в арках"); the suffix guard can't catch those.
    prefixes: ['крим', 'ар крим', 'автономна республіка', 'автономній республіці'],
  },
];

// ── City definitions ──────────────────────────────────────────────────────────
// oblastGeoKey — parent oblast (for "вся область" alert checks and context);
// raionKey    — the city's raion in raions.geojson (raion-level alert checks);
// adjectival  — the name itself declines like an adjective («у Лозовій»), so
//               that ending does not mean the oblast;
// alertKey    — set when the city is its own oblast-level alert unit (Київ, Севастополь);
// hromada     — set where the city's hromada is not named after its raion.

const CITY_DEFS = [
  { name: 'Київ', lat: 50.4501, lon: 30.5234, radiusKm: 65, oblastGeoKey: 'м. київ', raionKey: null, alertKey: 'м. київ', prefixes: ['київ', 'києв', 'киев'] },
  { name: 'Харків', lat: 49.9935, lon: 36.2304, radiusKm: 55, oblastGeoKey: 'харківська', raionKey: 'харківський', prefixes: ['харків', 'харков', 'харьков'] },
  { name: 'Одеса', lat: 46.4825, lon: 30.7233, radiusKm: 55, oblastGeoKey: 'одеська', raionKey: 'одеський', prefixes: ['одес'] },
  { name: 'Дніпро', lat: 48.4647, lon: 35.0462, radiusKm: 55, oblastGeoKey: 'дніпропетровська', raionKey: 'дніпровський', prefixes: ['дніпр', 'днепр'] },
  { name: 'Запоріжжя', lat: 47.8388, lon: 35.1396, radiusKm: 55, oblastGeoKey: 'запорізька', raionKey: 'запорізький', prefixes: ['запоріж', 'запорож'] },
  { name: 'Львів', lat: 49.8397, lon: 24.0297, radiusKm: 50, oblastGeoKey: 'львівська', raionKey: 'львівський', prefixes: ['львів', 'львов'] },
  { name: 'Миколаїв', lat: 46.975, lon: 31.9946, radiusKm: 50, oblastGeoKey: 'миколаївська', raionKey: 'миколаївський', prefixes: ['миколаїв', 'миколаєв', 'николаев'] },
  { name: 'Маріуполь', minor: true, lat: 47.0971, lon: 37.5434, radiusKm: 50, oblastGeoKey: 'донецька', raionKey: 'маріупольський', prefixes: ['маріупол', 'мариупол'] },
  { name: 'Донецьк', minor: true, lat: 48.0159, lon: 37.8028, radiusKm: 50, oblastGeoKey: 'донецька', raionKey: 'донецький', prefixes: ['донецьк', 'донецк'] },
  { name: 'Луганськ', minor: true, lat: 48.574, lon: 39.3078, radiusKm: 50, oblastGeoKey: 'луганська', raionKey: 'луганський', prefixes: ['луганськ', 'луганск'] },
  { name: 'Херсон', lat: 46.6354, lon: 32.6169, radiusKm: 50, oblastGeoKey: 'херсонська', raionKey: 'херсонський', prefixes: ['херсон'] },
  { name: 'Полтава', lat: 49.5883, lon: 34.5514, radiusKm: 50, oblastGeoKey: 'полтавська', raionKey: 'полтавський', prefixes: ['полтав'] },
  { name: 'Суми', lat: 50.9077, lon: 34.7981, radiusKm: 50, oblastGeoKey: 'сумська', raionKey: 'сумський', prefixes: ['суми', 'сумах'] },
  { name: 'Чернігів', lat: 51.4982, lon: 31.2893, radiusKm: 50, oblastGeoKey: 'чернігівська', raionKey: 'чернігівський', prefixes: ['чернігів', 'чернігов', 'чернигов'] },
  { name: 'Черкаси', lat: 49.4444, lon: 32.0598, radiusKm: 50, oblastGeoKey: 'черкаська', raionKey: 'черкаський', prefixes: ['черкас'] },
  { name: 'Житомир', lat: 50.2547, lon: 28.6587, radiusKm: 50, oblastGeoKey: 'житомирська', raionKey: 'житомирський', prefixes: ['житомир'] },
  { name: 'Вінниця', lat: 49.2331, lon: 28.4682, radiusKm: 50, oblastGeoKey: 'вінницька', raionKey: 'вінницький', prefixes: ['вінниц', 'винниц'] },
  { name: 'Кропивницький', lat: 48.5079, lon: 32.2623, radiusKm: 50, oblastGeoKey: 'кіровоградська', raionKey: 'кропивницький', prefixes: ['кропивницьк', 'кіровоград'] },
  { name: 'Рівне', lat: 50.6199, lon: 26.2516, radiusKm: 50, oblastGeoKey: 'рівненська', raionKey: 'рівненський', prefixes: ['рівне', 'рівном', 'ровно'] },
  { name: 'Луцьк', lat: 50.7472, lon: 25.3254, radiusKm: 45, oblastGeoKey: 'волинська', raionKey: 'луцький', prefixes: ['луцьк', 'луцк'] },
  { name: 'Тернопіль', lat: 49.5535, lon: 25.5948, radiusKm: 45, oblastGeoKey: 'тернопільська', raionKey: 'тернопільський', prefixes: ['тернопіл', 'тернопол'] },
  { name: 'Хмельницький', lat: 49.4229, lon: 26.9871, radiusKm: 45, oblastGeoKey: 'хмельницька', raionKey: 'хмельницький', prefixes: ['хмельницьк'] },
  { name: 'Ужгород', lat: 48.6208, lon: 22.2879, radiusKm: 45, oblastGeoKey: 'закарпатська', raionKey: 'ужгородський', prefixes: ['ужгород'] },
  { name: 'Івано-Франківськ', lat: 48.9226, lon: 24.7111, radiusKm: 45, oblastGeoKey: 'івано-франківська', raionKey: 'івано-франківський', prefixes: ['івано-франківськ', 'франківськ'] },
  { name: 'Чернівці', lat: 48.2921, lon: 25.9358, radiusKm: 45, oblastGeoKey: 'чернівецька', raionKey: 'чернівецький', prefixes: ['чернівц', 'черновц'] },
  { name: 'Кривий Ріг', lat: 47.9105, lon: 33.3918, radiusKm: 45, oblastGeoKey: 'дніпропетровська', raionKey: 'криворізький', prefixes: ['кривий ріг', 'кривому роз', 'кривого рог', 'криворіж', 'кривой рог'] },
  { name: 'Кременчук', lat: 49.067, lon: 33.4204, radiusKm: 45, oblastGeoKey: 'полтавська', raionKey: 'кременчуцький', prefixes: ['кременчук', 'кременчуц', 'кременчуг'] },
  { name: 'Біла Церква', lat: 49.7956, lon: 30.131, radiusKm: 45, oblastGeoKey: 'київська', raionKey: 'білоцерківський', prefixes: ['біла церк', 'білій церк', 'білоцерків', 'белая церк'] },
  // Ushakov square rather than the quay: a point on the shore falls into the bay
  // once the coastline is simplified.
  { name: 'Севастополь', minor: true, lat: 44.6054, lon: 33.5221, radiusKm: 45, oblastGeoKey: 'севастополь', raionKey: null, alertKey: 'севастополь', prefixes: ['севастопол'] },
  { name: 'Сімферополь', minor: true, lat: 44.9521, lon: 34.1024, radiusKm: 45, oblastGeoKey: 'автономна республіка крим', raionKey: 'сімферопольський', prefixes: ['сімферопол', 'симферопол'] },
  // ── Not oblast centres ──
  // Prefixes here are longer than they need to be where a shorter one would
  // catch an everyday word: «сміливо», «Чорноморський флот», «Олександрі».
  // Cities without `minor` are on arrival boards: far enough from a bigger one
  // for their time to say something, or the airfields missiles are sent to.
  { name: 'Бровари', minor: true, lat: 50.511, lon: 30.79, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'броварський', prefixes: ['бровари', 'броварі', 'броварах', 'броварам', 'броварськ'] },
  { name: 'Бориспіль', minor: true, lat: 50.3527, lon: 30.955, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'бориспільський', prefixes: ['бориспіл', 'бориспол', 'бориспільськ'] },
  { name: 'Обухів', minor: true, lat: 50.1072, lon: 30.6183, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'обухівський', prefixes: ['обухів', 'обухов', 'обухівськ'] },
  { name: 'Вишгород', minor: true, lat: 50.5847, lon: 30.4894, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'вишгородський', prefixes: ['вишгород', 'вишгородськ'] },
  { name: 'Ірпінь', minor: true, lat: 50.5218, lon: 30.2506, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'бучанський', hromada: 'ірпінська', prefixes: ['ірпін', 'ірпен'] },
  { name: 'Буча', minor: true, lat: 50.5486, lon: 30.2208, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'бучанський', prefixes: ['буча', 'бучі', 'бучу', 'бучею', 'бучанськ'] },
  { name: 'Фастів', minor: true, lat: 50.0767, lon: 29.9177, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'фастівський', prefixes: ['фастів', 'фастов', 'фастівськ'] },
  { name: 'Васильків', minor: true, lat: 50.1775, lon: 30.3217, radiusKm: 35, oblastGeoKey: 'київська', raionKey: 'обухівський', hromada: 'васильківська', prefixes: ['васильків', 'васильков'] },
  { name: 'Умань', lat: 48.7484, lon: 30.2218, radiusKm: 40, oblastGeoKey: 'черкаська', raionKey: 'уманський', prefixes: ['уман', 'уманськ'] },
  { name: 'Канів', minor: true, lat: 49.7517, lon: 31.4597, radiusKm: 35, oblastGeoKey: 'черкаська', raionKey: 'черкаський', hromada: 'канівська', prefixes: ['канів', 'канев', 'канівськ'] },
  { name: 'Нікополь', lat: 47.5712, lon: 34.3964, radiusKm: 40, oblastGeoKey: 'дніпропетровська', raionKey: 'нікопольський', prefixes: ['нікопол', 'нікопіл', 'нікопольськ'] },
  { name: 'Павлоград', lat: 48.535, lon: 35.8708, radiusKm: 40, oblastGeoKey: 'дніпропетровська', raionKey: 'павлоградський', prefixes: ['павлоград', 'павлоградськ'] },
  { name: "Кам'янське", minor: true, lat: 48.5113, lon: 34.6021, radiusKm: 35, oblastGeoKey: 'дніпропетровська', raionKey: "кам'янський", prefixes: ["кам'янськ", 'камянськ'] },
  { name: 'Синельникове', minor: true, lat: 48.318, lon: 35.5119, radiusKm: 35, oblastGeoKey: 'дніпропетровська', raionKey: 'синельниківський', prefixes: ['синельников', 'синельниківськ'] },
  { name: 'Старокостянтинів', lat: 49.7575, lon: 27.2035, radiusKm: 40, oblastGeoKey: 'хмельницька', raionKey: 'хмельницький', hromada: 'старокостянтинівська', prefixes: ['старокостянтин', 'старокон', 'старкон'] },
  { name: "Кам'янець-Подільський", minor: true, lat: 48.6845, lon: 26.5853, radiusKm: 40, oblastGeoKey: 'хмельницька', raionKey: "кам'янець-подільський", prefixes: ["кам'янець", "кам'янець-подільськ", "кам'янц", "кам'янця-подільськ", "кам'янці-подільськ", "кам'янцю-подільськ"] },
  { name: 'Шепетівка', minor: true, lat: 50.1849, lon: 27.065, radiusKm: 35, oblastGeoKey: 'хмельницька', raionKey: 'шепетівський', prefixes: ['шепетівк', 'шепетівц', 'шепетівськ'] },
  { name: 'Конотоп', lat: 51.2403, lon: 33.2026, radiusKm: 40, oblastGeoKey: 'сумська', raionKey: 'конотопський', prefixes: ['конотоп', 'конотопськ'] },
  { name: 'Шостка', minor: true, lat: 51.8628, lon: 33.4698, radiusKm: 40, oblastGeoKey: 'сумська', raionKey: 'шосткинський', prefixes: ['шостк', 'шостц', 'шосткинськ'] },
  { name: 'Ромни', minor: true, lat: 50.7497, lon: 33.4746, radiusKm: 35, oblastGeoKey: 'сумська', raionKey: 'роменський', prefixes: ['ромни', 'ромнах', 'роменськ'] },
  { name: 'Охтирка', minor: true, lat: 50.3107, lon: 34.8988, radiusKm: 35, oblastGeoKey: 'сумська', raionKey: 'охтирський', prefixes: ['охтирк', 'охтирц', 'охтирськ'] },
  { name: 'Ізюм', minor: true, lat: 49.2088, lon: 37.2485, radiusKm: 40, oblastGeoKey: 'харківська', raionKey: 'ізюмський', prefixes: ['ізюм', 'ізюмськ'] },
  { name: 'Чугуїв', minor: true, lat: 49.8357, lon: 36.688, radiusKm: 35, oblastGeoKey: 'харківська', raionKey: 'чугуївський', prefixes: ['чугуїв', 'чугуєв', 'чугуївськ'] },
  { name: "Куп'янськ", minor: true, lat: 49.7106, lon: 37.6152, radiusKm: 35, oblastGeoKey: 'харківська', raionKey: "куп'янський", prefixes: ["куп'янськ", 'купянськ'] },
  { name: 'Лозова', minor: true, adjectival: true, lat: 48.8893, lon: 36.3176, radiusKm: 35, oblastGeoKey: 'харківська', raionKey: 'лозівський', prefixes: ['лозова', 'лозові', 'лозову', 'лозовою', 'лозівськ'] },
  { name: 'Лубни', minor: true, lat: 50.0186, lon: 32.9869, radiusKm: 35, oblastGeoKey: 'полтавська', raionKey: 'лубенський', prefixes: ['лубни', 'лубнах', 'лубенськ'] },
  { name: 'Миргород', lat: 49.9688, lon: 33.6087, radiusKm: 40, oblastGeoKey: 'полтавська', raionKey: 'миргородський', prefixes: ['миргород', 'миргородськ'] },
  { name: 'Олександрія', minor: true, lat: 48.6696, lon: 33.1176, radiusKm: 35, oblastGeoKey: 'кіровоградська', raionKey: 'олександрійський', prefixes: ['олександрія', 'олександрії', 'олександрію', 'олександрією', 'олександрійськ'] },
  { name: 'Ніжин', minor: true, lat: 51.048, lon: 31.8869, radiusKm: 40, oblastGeoKey: 'чернігівська', raionKey: 'ніжинський', prefixes: ['ніжин', 'ніжинськ'] },
  { name: 'Прилуки', minor: true, lat: 50.5931, lon: 32.3876, radiusKm: 40, oblastGeoKey: 'чернігівська', raionKey: 'прилуцький', prefixes: ['прилуки', 'прилуках', 'прилуцьк'] },
  { name: 'Калуш', minor: true, lat: 49.0119, lon: 24.3731, radiusKm: 35, oblastGeoKey: 'івано-франківська', raionKey: 'калуський', prefixes: ['калуш', 'калуськ'] },
  { name: 'Коломия', minor: true, lat: 48.5312, lon: 25.0402, radiusKm: 35, oblastGeoKey: 'івано-франківська', raionKey: 'коломийський', prefixes: ['коломи', 'коломийськ'] },
  { name: 'Дрогобич', minor: true, lat: 49.35, lon: 23.5056, radiusKm: 35, oblastGeoKey: 'львівська', raionKey: 'дрогобицький', prefixes: ['дрогобич', 'дрогобицьк'] },
  { name: 'Стрий', lat: 49.2623, lon: 23.8561, radiusKm: 40, oblastGeoKey: 'львівська', raionKey: 'стрийський', prefixes: ['стрий', 'стрия', 'стрию', 'стриї', 'стрийськ'] },
  { name: 'Ковель', minor: true, lat: 51.2152, lon: 24.7085, radiusKm: 40, oblastGeoKey: 'волинська', raionKey: 'ковельський', prefixes: ['ковел', 'ковельськ'] },
  { name: 'Коростень', minor: true, lat: 50.95, lon: 28.6386, radiusKm: 40, oblastGeoKey: 'житомирська', raionKey: 'коростенський', prefixes: ['коростен', 'коростенськ'] },
  { name: 'Бердичів', minor: true, lat: 49.8992, lon: 28.6024, radiusKm: 35, oblastGeoKey: 'житомирська', raionKey: 'бердичівський', prefixes: ['бердич', 'бердичівськ'] },
  { name: 'Звягель', minor: true, lat: 50.5833, lon: 27.6333, radiusKm: 40, oblastGeoKey: 'житомирська', raionKey: 'звягельський', prefixes: ['звягел', 'звягельськ', 'новоград-волинськ'] },
  { name: 'Вознесенськ', minor: true, lat: 47.5679, lon: 31.3336, radiusKm: 35, oblastGeoKey: 'миколаївська', raionKey: 'вознесенський', prefixes: ['вознесенськ'] },
  { name: 'Первомайськ', minor: true, lat: 48.0443, lon: 30.8507, radiusKm: 35, oblastGeoKey: 'миколаївська', raionKey: 'первомайський', prefixes: ['первомайськ'] },
  { name: 'Південноукраїнськ', minor: true, lat: 47.8217, lon: 31.175, radiusKm: 35, oblastGeoKey: 'миколаївська', raionKey: 'вознесенський', hromada: 'південноукраїнська', prefixes: ['південноукраїнськ', 'южноукраїнськ'] },
  { name: 'Ізмаїл', lat: 45.3503, lon: 28.8403, radiusKm: 40, oblastGeoKey: 'одеська', raionKey: 'ізмаїльський', prefixes: ['ізмаїл', 'ізмаїльськ'] },
  { name: 'Краматорськ', lat: 48.7389, lon: 37.5848, radiusKm: 40, oblastGeoKey: 'донецька', raionKey: 'краматорський', prefixes: ['краматорськ'] },
  { name: "Слов'янськ", minor: true, lat: 48.853, lon: 37.605, radiusKm: 35, oblastGeoKey: 'донецька', raionKey: 'краматорський', hromada: "слов'янська", prefixes: ["слов'янськ", 'словянськ'] },
  { name: 'Мукачево', minor: true, lat: 48.4392, lon: 22.7178, radiusKm: 40, oblastGeoKey: 'закарпатська', raionKey: 'мукачівський', prefixes: ['мукачев', 'мукачів'] },
].map((c) => ({ kind: 'city', ...c }));

/**
 * Cities an arrival board gives times for: big enough for everyone to place on
 * the map. `minor` marks the rest — a town beside a big city would only repeat
 * its time — and cities no missile fired at Ukraine is flying to.
 */
export const ETA_CITIES = CITY_DEFS.filter((c) => !c.minor);

const COUNTRY_DEF = {
  kind: 'country',
  name: 'Вся Україна',
  prefixes: ['україн', 'украин', 'вся україн', 'уся україн', 'всю україн', 'всій україн', 'вся країна', 'всій країні'],
};

const ALL_DEFS = [...OBLAST_DEFS, ...CITY_DEFS, COUNTRY_DEF];

// ── Text normalisation ────────────────────────────────────────────────────────

const normalizeText = (raw) =>
  String(raw ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’ʼ`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** Strips leading prepositions / "місто" markers from a region phrase. */
const cleanRegionText = (raw) =>
  normalizeText(raw)
    .replace(/^(?:(?:в|у|на|по)\s+)?(?:місті|місто|м\.|смт)\s*/u, '')
    .replace(/^(?:в|у|на|по)\s+/u, '')
    .replace(/[?!.,;:]+$/u, '')
    .trim();

const TRAILING_STOPWORDS = new Set([
  'зараз', 'сьогодні', 'вночі', 'знову', 'досі', 'ще', 'вже', 'і', 'чи', 'а', 'це', 'там', 'таки', 'бот',
]);

const trimRegionPhrase = (raw) => {
  let tokens = cleanRegionText(raw).split(' ').filter(Boolean).slice(0, 4);
  while (tokens.length && TRAILING_STOPWORDS.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ');
};

// ── Query parsing ─────────────────────────────────────────────────────────────

const REGION_CHARS = "[а-яґєії'\\-\\.\\s]";

/**
 * Detects "тривога в <регіон>" queries (optionally prefixed with "чому").
 * Returns { why: boolean, regionText: string } or null when the message has
 * no region-scoped alert query. Word order "чому в <регіон> тривога" is also
 * supported.
 */
export function parseRegionQuery(text) {
  const norm = normalizeText(text);
  if (!norm.includes('тривог')) return null;

  // NB: JS `\b` is ASCII-only and never matches around Cyrillic words —
  // use lookarounds / explicit whitespace instead.
  const why = /(?<![а-яґєіїa-z])(?:чому|чого|почему)(?![а-яґєіїa-z])/u.test(norm);

  // The preposition is optional now: "тривога київ" is as valid as
  // "тривога в києві". resolveRegion rejects non-regions, so the looser capture
  // ("тривога зараз" → "зараз") simply resolves to nothing.
  let match = norm.match(new RegExp(`тривог\\S*\\s+(?:(?:в|у|на|по)\\s+)?(${REGION_CHARS}{2,60})`, 'u'));
  let regionText = match?.[1];

  if (!regionText) {
    // Inverted order ("в харкові тривога") keeps the preposition mandatory:
    // without it the region group greedily swallows the leading "чому в".
    match = norm.match(new RegExp(`(?:^|\\s)(?:в|у|на|по)\\s+(${REGION_CHARS}{2,60}?)\\s+тривог`, 'u'));
    regionText = match?.[1];
  }

  if (!regionText) return null;

  const trimmed = trimRegionPhrase(regionText);
  if (!trimmed) return null;

  return { why, regionText: trimmed };
}

// ── Region resolution ─────────────────────────────────────────────────────────

/**
 * A prefix match is only valid when the rest of the token it ends in looks
 * like a Ukrainian inflectional ending (short, vowels + в/г/ж/й/м/н/х/ь).
 * This is what stops "кримінальному" from resolving to Crimea while still
 * accepting "криму", "києві", "київській", "запоріжжі", "донецького" etc.
 */
const isValidPrefixMatch = (text, prefix) => {
  const tokenRemainder = text.slice(prefix.length).match(/^\S*/u)[0];
  if (tokenRemainder.length > 4) return false;
  return /^[аеєиіїоуюявгжймнхь']*$/u.test(tokenRemainder);
};

const isOblastish = (regionText) => {
  if (/област|обл(?![а-яґєіїa-z])/u.test(regionText)) return true;
  const firstToken = regionText.split(' ')[0] ?? '';
  return /(?:ій|їй|ої|ою)$/u.test(firstToken);
};

const toRegion = (def) => {
  if (def.kind === 'oblast') {
    return { kind: 'oblast', geoKey: def.geoKey, name: def.name, cacheKey: `o:${def.geoKey}` };
  }
  if (def.kind === 'city') {
    return {
      kind: 'city',
      name: def.name,
      lat: def.lat,
      lon: def.lon,
      radiusKm: def.radiusKm,
      oblastGeoKey: def.oblastGeoKey ?? null,
      raionKey: def.raionKey ?? null,
      alertKey: def.alertKey ?? null,
      ...(def.hromada ? { hromada: def.hromada } : {}),
      cacheKey: `c:${def.name.toLowerCase()}`,
    };
  }
  return { kind: 'country', name: def.name, cacheKey: 'country' };
};

/**
 * The key a city's hromada has in the siren list: «нікопольський» raion is
 * «нікопольська» hromada, unless the city says otherwise.
 *
 * @returns {string|null} null for a city that is its own unit (Київ)
 */
export function hromadaKeyOf(region) {
  return region?.hromada ?? region?.raionKey?.replace(/ий$/u, 'а') ?? null;
}

/**
 * Longest-prefix region match over already-cleaned text, with the city↔oblast
 * tie-break. Returns { winner: def, len } (len = matched prefix length) or null.
 * Shared by resolveRegion and resolveRegionStrict so the tie-break lives once.
 */
function matchRegionDefs(text) {
  const matches = [];
  for (const def of ALL_DEFS) {
    for (const prefix of def.prefixes) {
      if (text.startsWith(prefix) && isValidPrefixMatch(text, prefix)) {
        matches.push({ def, len: prefix.length });
      }
    }
  }
  if (!matches.length) return null;

  const maxLen = Math.max(...matches.map((m) => m.len));
  const top = matches.filter((m) => m.len === maxLen);

  let winner = top[0].def;
  if (top.length > 1) {
    const oblast = top.find((m) => m.def.kind === 'oblast');
    const city = top.find((m) => m.def.kind === 'city');
    if (oblast && city) winner = isOblastish(text) ? oblast.def : city.def;
  } else if (winner.kind === 'city' && isOblastish(text) && !(winner.adjectival && !/обл/u.test(text))) {
    // e.g. "харківській області" where only the city prefix matched the query —
    // prefer the city's parent oblast when the phrase is clearly об adjective.
    const parent = OBLAST_DEFS.find((o) => o.geoKey === winner.oblastGeoKey && o.geoKey !== 'м. київ');
    if (parent && winner.alertKey == null) winner = parent;
  }

  return { winner, len: maxLen };
}

/**
 * Resolves a region phrase ("києві", "київській області", "харківщині",
 * "ар крим"…) to a region descriptor, or null when nothing matches.
 * Prefix-based: a sentence that merely starts with a city name still resolves
 * (that's what parseRegionQuery wants). For "the whole message IS a region",
 * use resolveRegionStrict.
 */
export function resolveRegion(rawText) {
  const text = cleanRegionText(rawText);
  if (!text) return null;
  const m = matchRegionDefs(text);
  return m ? toRegion(m.winner) : null;
}

// A lone trailing "область" / "район" word (in any common declension) after a
// region name is still the same region — but nothing else may follow.
const REGION_SUFFIX_ONLY = /^(?:областе?[йю]?|област[іь]?|обл\.?|району?|районі|р-н)$/u;

/**
 * Resolves ONLY when the entire cleaned phrase is a region — the region name
 * plus its inflection, optionally followed by a lone "область"/"район" word,
 * and nothing more. This is the safe trigger for a bare region name as a whole
 * chat message: "київ", "києві", "київщина", "київська область" all match,
 * while "їду в київ", "харків тримайся" or "київ найкраще місто" do not, so an
 * ordinary sentence that mentions a city never fires a map.
 *
 * @returns region descriptor (kind oblast|city|country) or null
 */
export function resolveRegionStrict(rawText) {
  const text = cleanRegionText(rawText);
  if (!text) return null;

  const m = matchRegionDefs(text);
  if (!m) return null;

  // Everything after the matched region prefix: the inflection on the region's
  // final token, then any remaining words.
  const afterPrefix = text.slice(m.len);
  const tokenTail = afterPrefix.match(/^\S*/u)[0]; // inflection glued to the region
  const rest = afterPrefix.slice(tokenTail.length).trim();

  if (rest === '') return toRegion(m.winner);
  // The only word allowed to follow is a region-type suffix ("область"/"район").
  if (!rest.includes(' ') && REGION_SUFFIX_ONLY.test(rest)) return toRegion(m.winner);
  return null;
}

export const __testables = {
  cleanRegionText,
  trimRegionPhrase,
  isOblastish,
  isValidPrefixMatch,
  OBLAST_DEFS,
  CITY_DEFS,
};

/**
 * Reverses a descriptor's cacheKey back into the descriptor.
 *
 * Inline-keyboard callbacks can only carry 64 bytes, so a button ships the
 * cacheKey and the handler resolves it here rather than round-tripping the
 * user's original phrasing.
 */
export function regionFromCacheKey(cacheKey) {
  const key = String(cacheKey ?? '');
  for (const def of ALL_DEFS) {
    const region = toRegion(def);
    if (region.cacheKey === key) return region;
  }
  return null;
}
