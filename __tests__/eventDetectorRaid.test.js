/**
 * What the trusted channels actually wrote in November and December 2026, and
 * what the keywords have to make of it without any AI. Each phrase is verbatim
 * (shortened where marked …); each one was read wrongly, or not at all, before.
 */
import { describe, it, expect } from 'vitest';

import { detectEvents, leadingEvents, expectedNote, mentionsSubject, EVENT_KINDS, CLOSES } from '../neptun/eventDetector.js';

const kinds = (text) => detectEvents(text).map((e) => e.kind);
const only = (text) => {
  const events = detectEvents(text);
  expect(events, text).toHaveLength(1);
  return events[0];
};
/** Fails naming the phrase, not just the kinds. */
const reads = (table) => {
  for (const [text, expected] of table) expect({ text, kinds: kinds(text) }).toEqual({ text, kinds: expected });
};

describe('a threat is not a launch', () => {
  it('«з Курська» is where from, not a course', () => {
    reads([
      ['‼️ Загроза балістики з Курська', ['ballistic_threat']],
      ['☄️ Загроза застосування балістичного озброєння з курська та півдня.', ['ballistic_threat']],
      ['Повторно загроза балістики з Курська ‼️', ['ballistic_threat']],
      ['Загроза балістики на Харківщині та Сумщині', ['ballistic_threat']],
      ['🟣 Загроза балістики з Курська. Увага.\n\nІмовірний пуск балістичних ракет комплексів «Іскандер» / С-400.\nабо робота ворожої ППО С-300.\n\nНе знаходьтесь під відкритим небом — це небезпечно!', ['ballistic_threat']],
      ['⚠️ Загроза застосування балістичного озброєння з Курська\n⚠️ ⚠️ Можливі пуски ракет типу «Іскандер-М»/КН-23/С-300.', ['ballistic_threat']],
      ['💥 Вибухи Київ. Загроза балістики з Смоленська/Брянська триває', ['ballistic_threat']],
    ]);
  });

  it('a stated course is still a launch', () => {
    reads([
      ['Балістика з Курська на Київ!', ['ballistic_launch']],
      ['Балістична загроза, курс на Одесу', ['ballistic_launch']],
      ['Ймовірний пуск балістики на Київ', ['ballistic_launch']],
      ['‼️ Київ — спуск балістики!', ['ballistic_launch']],
      ['☄ Вихід балістики Брянськ на Київщину', ['ballistic_launch']],
      ["Б'ють Іскандер-М та Цирконами по енергетиці та мостах.", ['ballistic_launch']],
      ['Район Канева атака балістикою та крилатими ракетами', ['ballistic_launch']],
      ['Пуск «Орєшніка» з Капустиного Яру!', ['ballistic_launch']],
    ]);
  });

  it('ready to launch is not launched', () => {
    reads([
      ['Борти Ту-95мс готові до здійснення перших пусків', ['cruise_threat']],
      ['⚠️ 2х борти ДА Ту-22м3 в межах Західного регіону рф.\nЗагроза пуску Х-32 для областей в яких оголошено повітряну тривогу.', ['cruise_threat']],
      ['Можливі пуски крилатих ракет з Ту-95МС', ['cruise_threat']],
    ]);
  });

  it('«ймовірно виконав перші пуски» is a launch', () => {
    const post = '❗️ Ворог ймовірно виконав перші пуски крилатих ракет повітряного базування Х-101.\n\nВід 05:40 очікуємо перші КР у нашому повітряному просторі.\n\nКР можуть запускатися у декілька етапів.';
    const lead = leadingEvents(detectEvents(post));
    expect(lead).toHaveLength(1); // «можуть запускатися у декілька етапів» adds no second push
    expect(lead[0]).toMatchObject({ kind: 'cruise_launch', note: 'Від 05:40 очікуємо перші КР у нашому повітряному просторі' });
  });
});

describe('strategic aviation', () => {
  it('signs of preparation', () => {
    reads([
      ['🔴 📻 Відмічено дії рф, які вказують на підготовку до нанесення ракетного удару із застосуванням стратегічної авіації\n\nЗберігайте спокій та слідкуйте за подальшими повідомленнями.', ['strike_prepare']],
      ['📻 Відмічено комунікації пунктів управління стратегічної авіації рф.', ['strike_prepare']],
      ['Відомо про комунікації пунктів управління ДА рф.', ['strike_prepare']],
      ['🔴 У найближчі 24–48 годин зберігається висока загроза комбінованого ракетного удару по території України. 🚀 За попередніми оцінками, противник готується до можливого застосування балістичних, аеробалістичних та гіперзвукових ракет.', ['strike_prepare']],
      ['⚠️ Під ранок очікуємо застосування бортів Ту-160 з Далекого Сходу.\nОрієнтовно ближче до 07-08 години ранку.', ['strike_prepare']],
    ]);
  });

  it('take-off posts, with the time the channel expects', () => {
    const post = '⚠️ Відмічено зліт 7х бортів Ту-95мс з ае "Оленья" станом на 03:20.\n\n⚠️ Також у повітрі 5х бортів Ту-160 з "Українки".\n\nКурс у напрямку пускових рубежів у Вологодській/Саратовській областях рф.\nВихід на пускові рубежі від 04:00.\n\nЗапуск КР може відбуватися у декілька етапів.\nПро фактичні загрози буде оголошено окремо.';
    const [event] = leadingEvents(detectEvents(post));
    expect(event).toMatchObject({ kind: 'strategic_takeoff', count: 7, note: 'Вихід на пускові рубежі від 04:00' });
    expect(leadingEvents(detectEvents(post))).toHaveLength(1);
    expect(only('За попередньою інформацією, в повітрі перебуває 3х борти Ту-95мс з ае. «Українка».')).toMatchObject({ kind: 'strategic_takeoff', count: 3 });
  });

  it('a relocation or a training flight is not a take-off for a strike', () => {
    reads([
      ['✈️ Протягом дня відбувається активна передислокація бортів стратегічної авіації між аеродромами «Українка» «Енгельс», «Дягилево», «Оленья»', []],
      ['⚠️ В повітрі відмічається 2х борти Ту-95мс з аеродрому «Українка», здійснюють передислокацію на аеродром «Дягілєво».', []],
      ['В повітрі 1х борт Ту-95мс, здійснює тренування', []],
      ['Станом на зараз не вбачаю загрози щодо Ту-95МС/Ту-160.', []],
    ]);
  });

  it('…unless the channel only guesses that it is one', () => {
    reads([['Зліт 5 бортів Ту-95МС, ймовірно передислокація', ['strategic_takeoff']]]);
  });
});

describe('missiles in flight', () => {
  it('cruise missiles entering or crossing the country', () => {
    for (const text of [
      'Входження крилатих ракет (далі КР) у повітряний простір України.',
      '❗️ 9 груп КР Х-101 повз Полтаву у напрямку Олександрія / Кіровоградщина.',
      '❗️ 2 групи КР на Київщині вектор Іванків',
      '2 групи КР у напрямку Кривий Ріг з ТОТ Донеччини',
      '❗️ 1х КР на Хмельницький',
      '❗️ Черкаси 4 групи КР',
      '❗️ Львів увага 2 групи КР на місто.',
      '❗️ 2 групи КР Калібр повз Голованівськ також на Вінниччину.',
      '❗️ Атака КР на Хмельниччині, Рівненщині, Львівщині.',
    ]) expect(only(text), text).toMatchObject({ kind: 'cruise_inbound', track: true, count: null });
  });

  it('no missiles, or looking for them, is not a flight', () => {
    reads([
      ['Станом на зараз без крилатих ракет у повітряному просторі України.', []],
      ['Дорозвідка по крилатих ракетах.', []],
      ['Увага по руху КР.', []],
      ['📡 Дорозвідка по Бандеролях', []],
      ['Дорозвідка по КР / БР.', []],
    ]);
  });

  it('Х-22 and Х-32', () => {
    expect(only('❗️ Пуск ракет Х-32 у напрямку Чернігівщини')).toMatchObject({ kind: 'kh22_launch' });
    expect(only('❗️ Пуск ракет Х-32 у напрямку Чернігівщини').track).toBeUndefined();
    expect(only('❗️ 3х Х-32 повз Городня у напрямку Чернігів')).toMatchObject({ kind: 'kh22_launch', track: true, count: 3 });
    expect(only('❗️ Чернігів 3х Х-32')).toMatchObject({ kind: 'kh22_launch', track: true });
  });

  it('«Циркон» and «Онікс»', () => {
    expect(only('❗️ Виходи Циркону Курськ у напрямку Київщини')).toMatchObject({ kind: 'zircon_launch' });
    expect(only('❗️ Пуски Цирконів Міллерово у напрямку Полтавщини').track).toBeUndefined();
    expect(only('❗️ 2х Циркони повз Ніжин, далі Київ.')).toMatchObject({ kind: 'zircon_launch', track: true, count: 2 });
    expect(only('❗️ 1х Циркон Полтава')).toMatchObject({ kind: 'zircon_launch', track: true });
    expect(only('Циркон на Київ!')).toMatchObject({ kind: 'zircon_launch', track: true });
    reads([['🔴 Ракетна небезпека з Курська. Увага.\n\nЗагроза крилатих ракет «Циркон»/«Онікс».', ['zircon_threat']]]);
  });

  it('a missile on a named city, whatever it is', () => {
    for (const text of [
      '🚀 Бандеролі курсом на Запоріжжя з півдня.',
      '🚀 Харківщина: "Бандероль" повз Шарівку курс південно-західний.',
      '🚀 "Бандеролі" на Полтавщині, курс Диканька, Машівка, Кобеляки',
      'Кременчук - бандероль!',
      'Ще одна бандероль на Харків!',
      '⚠️ Крилата ракета «Бандероль» курсом на Вільнянськ, Запорізька область.',
      'Дві ракети на Харків!',
      'Ракета на Павлоград',
    ]) expect(only(text), text).toMatchObject({ kind: 'missile_local', track: true });
    reads([
      ['Мінус бандероль на Полтавщині', []],
      ['Чисто по бандеролям', []],
      ['В Києві відомо про чотирьох загиблих внаслідок ракетного удару.', []],
      ['Ракетна небезпека', []],
    ]);
  });

  it('jet drones launched', () => {
    reads([['Пуски РБпЛА з Орла', ['uav_launch']]]);
  });
});

describe('stand-down', () => {
  it('is an event of its own', () => {
    reads([
      ['⚪️ Відбій загрози балістики.', ['ballistic_over']],
      ['📢 Відбій загрози застосування балістичного озброєння.', ['ballistic_over']],
      ['⚪️ Відбій загрози балістики.\n\nПо Києву було застосовано 12х Іскандер-М/РМ-48У.\nПо Дніпру було застосовано 4х Іскандер-М.', ['ballistic_over']],
      ['Відбій загрози застосування «Кинджалів»', ['mig31k_over']],
      ['⚪️ Відбій авіаційної небезпеки.', []],
      ['Відбій тривоги у Львівській області', []],
    ]);
  });

  it('a stand-down in one breath with a new launch ends nothing', () => {
    reads([['Відбій загрози балістики по Харкову, але новий пуск балістики на Дніпро', ['ballistic_launch']]]);
  });

  it('names what it closes', () => {
    expect(CLOSES.ballistic_over).toEqual(expect.arrayContaining(['ballistic_threat', 'ballistic_launch', 'zircon_threat', 'zircon_launch']));
    for (const [over, closed] of Object.entries(CLOSES)) for (const k of [over, ...closed]) expect(EVENT_KINDS[k], k).toBeTruthy();
  });
});

describe('outlooks, summaries and speeches are not events', () => {
  it('the nightly assessment', () => {
    reads([
      ['Загальна оцінка загроз для України на ніч 01 грудня.\n\n🟩 Загрози з боку стратегічної авіації відсутні.\n\n🟧 Загрози ударних БпЛА на середньому рівні.\nВпродовж ночі ймовірні додаткові запуски БпЛА.\n\n🟧 Балістичні загрози вище середнього — противник активно присутній на Брянщині та Курщині із запасом БК. Запуск Іскандер/С-400/Циркон/Онікс може відбутись у будь-який момент.\n\n#обстановка@war_monitor', []],
      ['Загальна оцінка загроз для України на ніч 05 грудня.\n\n🟧 Загроза застосування стратегічної авіації на середньому рівні.\nВідомо про зліт 5х бортів Ту-160 з аеродрому «Українка», Далекого Сходу рф. Це може бути передислокація, тренування, або бойовий виліт.\n\n#обстановка@war_monitor', []],
    ]);
  });

  it('what the enemy has and where', () => {
    const post = '❗️ За наявною інформацією ворог завдасть МРАУ цієї ночі.\n\n⚠️ / ⚠️ / ⚠️ По С/А:\n— 6 Ту-95МС з Оленья;\n— 5 Ту-160 з Українки;\n— 6 Ту-22М3 з Оленья.\nЗагалом максимальний залп до 65 КРПБ «Х-101» та до 12 КР «Х-32».\n\n⚠️ / ⚠️ По балістиці:\n29 БР «Іскандер-М/С-400» в Брянській;\n7 ГКР «Циркон» в Курській;\n8 БР «Іскандер-М» в Ростовській.\n\n🚤 / 🚤 По флоту:\nПідготовлено до 20 КРМБ «Калібр» з акваторії Чорного моря.\n\n⚠️ По БпЛА та КР інших типів:\n200 Герань-2, 180 Герань-4/5 та до 12 КР Бандероль/Філін.\n\n❗️ Ймовірні цілі ворога по Києву:\nТЕЦ-5/6;';
    expect(kinds(post)).toEqual(['strike_prepare']);
  });

  it('after-action tallies', () => {
    reads([
      ['📡 В ніч на 05.12.26 за приблизними оцінками @war_monitor противник застосував в рамках ракетної атаки:\n\n☄ 10× балістичних ракет 9м723 «Іскандер-М»/РМ-48У по Києву.\n\n☄ 6× балістичних ракет KN-23 по Каневу.\n\n❗️ Близько 20 груп крилатих ракет повітряного базування Х-101 по Каневу.\n\n#зведення@war_monitor', []],
      ['🇺🇦 У ніч на 20.11.26, згідно зі звітом Повітряних Сил, Силами оборони було знищено з числа запущених засобів ураження:\n☄ 3/? балістичних ракет 9м723 «Іскандер-М»/РМ-48У (ЗРК С-400) та квазібалістичних крилатих ракет 3м22 «Циркон»;\n❗️ 79/84 крилатих ракет Х-101, 3м14 «Калібр» та 9м728 «Іскандер-К»;', []],
      ['Ввечері ворогом було завдано комбінованого ракетного удару по країні.\n\n☄ 15× балістичних ракет 9м723 «Іскандер-М»/РМ-48У по Києву.\n☄ 8× балістичних ракет 9м723 «Іскандер-М» по Дніпру.\n❗️ 2× квазібалістичних крилатих ракет 3м22 «Циркон» по Києву.', []],
      ['⚡️ ЗБИТО/ПОДАВЛЕНО 114 ВОРОЖИХ БпЛА\n➖ ➖ ➖\nУ ніч на 22 грудня (з 18:00 21 грудня) противник атакував 154 ударними БпЛА типу Shahed (112 із них — реактивні), «Гербера» та дронами-імітаторами типу «Пародія» з напрямків: Орел, Міллерово.\n\nАтака триває, до 10 ударних БпЛА ще в повітрі.', []],
      ['У Києві 7 загиблих та 12 постраждалих внаслідок російського ракетного удару.\nНаші співчуття.', []],
    ]);
  });

  it('a speech that mentions ballistics', () => {
    reads([['⚡️ БИТВА ЗА СВІТЛО: ЇЇ НЕ ЗАВЖДИ ВИДНО В НОВИНАХ!\nШановні енергетики!\nРазом із вами ми боремось на єдиному фронті. Уже п’ятий рік поспіль ворог системно б’є по енергетиці, кидаючи на це все більше ракет і дронів.\n\nЛише за перший тиждень грудня Повітряні Сили разом з іншими складовими сил оборони відбили два масовані комбіновані удари, були ще атаки балістикою та сотнями реактивних БпЛА, щодня і щоночі.\n\nОчевидно, ця зима стане ще одним важким іспитом для нашої ППО і для нашої енергетичної безпеки.', []]]);
  });

  it('tactical aviation and glide bombs are not strategic aviation', () => {
    reads([
      ['✈️ Вихід бортів Тактичної авіації на пускові рубежі над Кримом для ймовірних запусків керованих авіаційних ракет.\n\nЗагроза для Одеської та Миколаївської областей.', []],
      ['🚀 Пуски керованих авіаційних бомб на Запоріжжя', []],
      ['💣 КАБи на Харківщину.', []],
    ]);
  });
});

describe('leadingEvents — one post, one stage', () => {
  it('a launch outranks the threat it came with', () => {
    const lead = (text) => leadingEvents(detectEvents(text)).map((e) => e.kind);
    expect(lead('Загроза балістики! Пуск балістики на Київ!')).toEqual(['ballistic_launch']);
    expect(lead('Пуски крилатих ракет з Ту-95МС. Можливі повторні пуски крилатих ракет.')).toEqual(['cruise_launch']);
    expect(lead('Зліт МіГ-31К. Пуски Калібрів.')).toEqual(['mig31k_takeoff', 'kalibr_launch']);
  });
});

describe('expectedNote', () => {
  it('finds the time a channel expects, never the time it wrote', () => {
    expect(expectedNote('Пуск!\nВід 09:10 очікуємо перші КР у нашому повітряному просторі.')).toBe('Від 09:10 очікуємо перші КР у нашому повітряному просторі');
    expect(expectedNote('Орієнтовно ближче до 07-08 години ранку. Вся інформація згодом.')).toBe('Орієнтовно ближче до 07-08 години ранку');
    expect(expectedNote('Зафіксовано зліт станом на 03:20.')).toBe('');
    expect(expectedNote('Ситуація станом на 19:37. Очікуємо оновлень')).toBe('');
  });
});

describe('mentionsSubject knows the new weapons', () => {
  it('and keeps them apart', () => {
    expect(mentionsSubject('zircon_launch', 'Виходи Циркону')).toBe(true);
    expect(mentionsSubject('kh22_launch', 'Пуск Х-32')).toBe(true);
    expect(mentionsSubject('cruise_inbound', '2 групи Калібрів')).toBe(true);
    expect(mentionsSubject('zircon_launch', 'Балістика на Київ')).toBe(false);
    expect(mentionsSubject('kh22_launch', 'Пуски Х-101')).toBe(false);
  });
});

const kindsOf = (text) => leadingEvents(detectEvents(text)).map((e) => e.kind);

describe('a launch, and what is feared or expected because of it', () => {
  it.each([
    ['🚀 Пуски балістики з Брянщини, загроза для Києва та області!', 'ballistic_launch'],
    ['Вихід балістики з Брянська, загроза для Києва', 'ballistic_launch'],
    ['Балістика на Київ, загроза для області', 'ballistic_launch'],
    ['Загроза для Києва, пуски балістики з Брянська', 'ballistic_launch'],
    ['Пуски крилатих ракет з Ту-95МС, очікуємо у повітряному просторі о 04:30', 'cruise_launch'],
    ['Пуск Кинджала, загроза для Києва', 'kinzhal_launch'],
    ['Пуски Калібрів з Чорного моря, можлива зміна курсу', 'kalibr_launch'],
    ['Пуск Циркону з Криму, загроза для Одеси', 'zircon_launch'],
    ['2х Циркони на Київ, загроза для області', 'zircon_launch'],
    ['У повітрі 5х Ту-95МС, пуски очікуємо після 04:00', 'strategic_takeoff'],
  ])('%s', (text, kind) => {
    expect(kindsOf(text)).toEqual([kind]);
  });

  it.each([
    ['Загроза застосування балістики, пусків Цирконів', ['ballistic_launch', 'zircon_launch']],
    ['Ту-95МС на рубежах, готові до пуску', ['cruise_launch']],
    ['Пуски крилатих ракет, ймовірно, о 04:30', ['cruise_launch']],
    ['Очікуємо на зліт Ту-95, пуски крилатих ракет під ранок', ['cruise_launch', 'strategic_takeoff']],
    ['Балістика, загроза для Києва', ['ballistic_launch']],
    ['Є загроза балістики, пуски можливі', ['ballistic_launch']],
  ])('still not a launch: %s', (text, never) => {
    for (const kind of never) expect(kindsOf(text)).not.toContain(kind);
  });
});

describe('an all-clear only when it is one', () => {
  it.each([
    'Відбій загрози балістики ще не оголошено, залишайтеся в укриттях!',
    'Чекаємо на відбій загрози балістики',
    'Залишайтесь в укриттях, поки не буде відбій загрози балістики',
    'Це не відбій загрози балістики',
    'Відбій загрози балістики з півночі',
    'Відбій загрози балістики на Київщину',
    'Коли відбій загрози балістики?',
    'Відбій загрози балістики. Загроза балістики з півдня зберігається.',
    'Відбій загрози балістики! Повторний пуск балістики на Київ!',
    'До відбою загрози балістики залишайтеся в укриттях',
  ])('not: %s', (text) => {
    expect(kindsOf(text)).not.toContain('ballistic_over');
  });

  it.each([
    ['⚪️ Відбій загрози балістики.', 'ballistic_over'],
    ['📢 Відбій загрози застосування балістичного озброєння', 'ballistic_over'],
    ['Увага! Відбій загрози балістики', 'ballistic_over'],
    ['🟢 Відбій загрози МіГ-31К', 'mig31k_over'],
  ])('yes: %s', (text, kind) => {
    expect(kindsOf(text)).toEqual([kind]);
  });
});

describe('missiles on their way to an oblast, and the small ones', () => {
  it.each([
    ['Циркон на Одещину', 'zircon_launch'],
    ['КР на Черкащину', 'cruise_inbound'],
    ['Х-22 на Одещину', 'kh22_launch'],
    ['КР на Полтавську область', 'cruise_inbound'],
    ['❗️ Запоріжжя 2х мгКР на місто', 'missile_local'],
    ['❗️ 2х мгКР далі Нікополь', 'missile_local'],
    ['❗️ Кременчук - 2х мгКР на місто', 'missile_local'],
    ['Мінус 1 Циркон, ще 2 Циркони на Київ', 'zircon_launch'],
  ])('%s', (text, kind) => {
    expect(detectEvents(text)).toEqual([expect.objectContaining({ kind, track: true })]);
  });

  it.each(['Циркон на Київ, збито', '2 Циркони на Київ, обидва збито', 'КР збито, далі чисто'])('shot down is not on its way: %s', (text) => {
    expect(kindsOf(text)).toEqual([]);
  });

  it('an oblast is a target the way a city is', () => {
    expect(kindsOf('Ймовірно балістика на Харків')).toEqual(['ballistic_launch']);
    expect(kindsOf('Ймовірно балістика на Одещину')).toEqual(['ballistic_launch']);
  });
});

describe('take-off beside a relocation', () => {
  it('others moving house do not hide the ones that took off', () => {
    expect(detectEvents('В повітрі 6х Ту-95мс з ае «Оленья», ще 2х борти здійснюють передислокацію на Дягілєво')).toEqual([
      expect.objectContaining({ kind: 'strategic_takeoff', count: 6 }),
    ]);
  });

  it('the same aircraft moving house are still not news', () => {
    expect(kindsOf('⚠️ В повітрі відмічається 2х борти Ту-95мс з аеродрому «Українка», здійснюють передислокацію на аеродром «Дягілєво»')).toEqual([]);
  });
});

describe('news and denials are not warnings', () => {
  it.each([
    'Росія атакувала Харків крилатою ракетою Х-59, двоє поранених',
    'Росія атакувала Харків балістикою, двоє поранених',
    'Росіяни розмістили «Орєшнік» у Білорусі',
    'Загрози Цирконів немає',
    'Загрози застосування стратегічної авіації наразі немає',
    'Немає загрози балістики',
    'Загрози Цирконів немає, балістики теж',
  ])('%s', (text) => {
    expect(kindsOf(text)).toEqual([]);
  });

  it('what is not known about a launch does not cancel it', () => {
    expect(kindsOf('Пуски КР з Ту-95МС, інформації про кількість пусків немає')).toEqual(['cruise_launch']);
  });

  it('«Орєшнік» launched or flying is still told', () => {
    expect(kindsOf('Пуск Орєшніка з Капустиного Яру!')).toEqual(['ballistic_launch']);
    expect(kindsOf('Загроза застосування Орєшніка')).toEqual(['ballistic_threat']);
  });
});
