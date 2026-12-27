/**
 * Nationwide events come from sentences in monitoring channels. Every phrasing
 * here is a real one (or a real trap), and the asymmetry matters: a missed
 * take-off is covered by the siren that follows; a false "Kalibr launched" at
 * 3 a.m. gets the bot muted, after which it warns nobody.
 */
import { mentionedRegions } from '../neptun/regionMentions.js';
import { describe, it, expect } from 'vitest';

import { detectEvents, formatEventNotification, quoteMessage, mentionsSubject, EVENT_KINDS } from '../neptun/eventDetector.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const kinds = (text) => detectEvents(text).map((e) => e.kind);
const one = (text) => {
  const events = detectEvents(text);
  expect(events).toHaveLength(1);
  return events[0];
};

describe('detectEvents — MiG-31K / Kinzhal', () => {
  it('take-off with the standard Air Force wording', () => {
    expect(kinds('⚠️ Зліт МіГ-31К з аеродрому «Савастлейка». Загроза застосування авіаційного ракетного комплексу «Кинджал»!'))
      .toEqual(['mig31k_takeoff']);
  });

  it('counts the aircraft', () => {
    expect(one('Зліт 2х МіГ-31К зі Саваслейки')).toMatchObject({ kind: 'mig31k_takeoff', count: 2 });
    expect(one('Пара МіГ-31К в повітрі')).toMatchObject({ kind: 'mig31k_takeoff', count: 2 });
  });

  it('a Kinzhal launch is its own event', () => {
    expect(kinds('Зафіксовано пуск Кинджалів у напрямку Хмельниччини')).toEqual(['kinzhal_launch']);
    expect(kinds('Пуск Кинджала з МіГ-31К')).toEqual(['kinzhal_launch']);
  });

  it('a landing is not a take-off, and an expired threat is not a threat', () => {
    expect(kinds('МіГ-31К здійснив посадку. Загроза застосування Кинджалів минула.')).toEqual([]);
    expect(kinds('МіГ-31К приземлився на аеродромі базування')).toEqual([]);
  });

  it('reads the Russian spelling some channels use', () => {
    expect(kinds('Взлет МиГ-31К с аэродрома Саваслейка. Угроза применения Кинжалов!')).toEqual(['mig31k_takeoff']);
  });
});

describe('detectEvents — strategic aviation and cruise missiles', () => {
  it('take-off, with the number of aircraft', () => {
    expect(one('Зафіксовано зліт 7 бортів стратегічної авіації Ту-95МС з аеродрому Оленья (Мурманська обл.)'))
      .toMatchObject({ kind: 'strategic_takeoff', count: 7 });
    expect(one('Пара Ту-160 злетіла з Енгельса')).toMatchObject({ kind: 'strategic_takeoff', count: 2 });
  });

  it('does not read a designation as a count', () => {
    expect(one('Ту-95МС в повітрі').count).toBeNull();
    expect(one('Зліт Ту-160 з Енгельса').count).toBeNull();
  });

  it('aircraft on the ground are not an event', () => {
    expect(kinds('Стратегічна авіація: 7 бортів Ту-95 на аеродромі Оленья')).toEqual([]);
  });

  it('cruise missile launches from aircraft', () => {
    expect(kinds('Пуски КР з літаків стратегічної авіації Ту-95МС.')).toEqual(['cruise_launch']);
    expect(kinds('Пуски крилатих ракет Х-101 із Ту-95МС')).toEqual(['cruise_launch']);
  });

  it('judges each sentence on its own — a negated launch does not cancel a take-off', () => {
    expect(kinds('Пусків крилатих ракет не зафіксовано. Стратегічна авіація в повітрі.')).toEqual(['strategic_takeoff']);
  });
});

describe('detectEvents — Kalibr', () => {
  it('carriers at sea', () => {
    expect(kinds('Носії Калібрів вийшли в море: 2 Buyan-M, 8 Kalibr')).toEqual(['kalibr_carriers']);
    expect(kinds('У Чорному морі на бойовому чергуванні носії крилатих ракет')).toEqual(['kalibr_carriers']);
  });

  it('launches, including the sea-launched phrasing without the word Kalibr', () => {
    expect(kinds('Пуски Калібрів!')).toEqual(['kalibr_launch']);
    expect(kinds('Пуски крилатих ракет з акваторії Чорного моря!')).toEqual(['kalibr_launch']);
  });
});

describe('detectEvents — ballistics', () => {
  it('"threat of use" wording is a threat', () => {
    expect(kinds('Загроза застосування балістичного озброєння для областей, де оголошено повітряну тривогу!'))
      .toEqual(['ballistic_threat']);
    expect(kinds('Балістична загроза для Києва! Перейдіть в укриття!')).toEqual(['ballistic_threat']);
  });

  it('a concrete report is a launch', () => {
    expect(kinds('Швидкісна ціль на Київ!')).toEqual(['ballistic_launch']);
    expect(kinds('Балістика з Криму на Одещину!')).toEqual(['ballistic_launch']);
    expect(kinds('Пуск балістики з Таганрога')).toEqual(['ballistic_launch']);
  });
});

describe('detectEvents — drones', () => {
  it('launches with counts in every common form', () => {
    expect(one('Пуск шахедів з Приморсько-Ахтарська, орієнтовно 30 одиниць')).toMatchObject({ kind: 'uav_launch', count: 30 });
    expect(one('Стартували ~40 шахедів з Курська')).toMatchObject({ kind: 'uav_launch', count: 40 });
    expect(one('Рій БпЛА (5+) стартував з Курська')).toMatchObject({ kind: 'uav_launch', count: 5 });
    expect(one('Запуск ударних БпЛА, близько 20 шт')).toMatchObject({ kind: 'uav_launch', count: 20 });
  });

  it('a drone already flying is not a launch', () => {
    expect(kinds('🏍 Реактивний БпЛА курсом на Київ з півдня.')).toEqual([]);
    expect(kinds('Ударні БпЛА на півночі Сумщини, курсом на захід.')).toEqual([]);
    expect(kinds('У районі ТЕЦ — активність дрона типу «Молнія»')).toEqual([]);
  });

  it('a city siren notice is not a nationwide event', () => {
    expect(kinds('🛸 Нікополь (Дніпропетровська обл.)\nЗагроза застосування БПЛА. Перейдіть в укриття!')).toEqual([]);
    expect(kinds('💥 Нікополь (Дніпропетровська обл.)\nЗагроза обстрілу! Перейдіть в укриття!')).toEqual([]);
  });
});

describe('detectEvents — status digests', () => {
  // The hourly «Ситуація станом на…» post restates the whole night; "пуски
  // зафіксовано" in it is a summary, not a new launch — and quoting it
  // produced a truncated wall of bullet points in the chat.
  const digest = [
    '💀Ситуація станом на 00:00 05.09.2026',
    '• Авіація:',
    '✈️Стратегічна авіація не активна',
    '🛩Тактична авіація не активна',
    '💣Впродовж доби ворог застосував керовані авіаційні бомби по лінії бойового зіткнення',
    '• БпЛА:',
    '🛸Зафіксовано пуски ударних БпЛА типу "Shahed". Тривають польоти по всій країні.',
  ].join('\n');

  it('is not an event source', () => {
    expect(detectEvents(digest)).toEqual([]);
    expect(detectEvents('Підсумок доби: пуски БпЛА, зліт МіГ-31К о 22:40')).toEqual([]);
  });

  it('"не активна" is not activity', () => {
    expect(detectEvents('Стратегічна авіація не активна')).toEqual([]);
    expect(detectEvents('Стратегічна авіація активна, борти в повітрі')).toEqual([{ kind: 'strategic_takeoff', count: null, sentence: 'Стратегічна авіація активна, борти в повітрі' }]);
  });
});

describe('detectEvents — plumbing', () => {
  it('returns nothing for empty or irrelevant text', () => {
    expect(detectEvents('')).toEqual([]);
    expect(detectEvents(null)).toEqual([]);
    expect(detectEvents('Відбій тривоги у Львівській області')).toEqual([]);
  });

  it('returns the triggering sentence in the channel\'s own casing, without bullets', () => {
    const post = '🛸 Зафіксовано пуски ударних БпЛА типу "Shahed" з Курська, ~25 одиниць.\nСтежте за тривогою.\n\n✙ Розвідка неба ✙';
    expect(detectEvents(post)[0].sentence).toBe('Зафіксовано пуски ударних БпЛА типу "Shahed" з Курська, ~25 одиниць');
  });

  it('every kind it can emit has metadata', () => {
    for (const kind of Object.keys(EVENT_KINDS)) {
      expect(EVENT_KINDS[kind]).toMatchObject({ category: expect.any(String), title: expect.any(String) });
    }
  });
});

describe('quoteMessage / formatEventNotification', () => {
  it('drops channel boilerplate and trims', () => {
    const q = quoteMessage('Зафіксовано зліт Ту-95МС з Оленьї\n\n✙ Розвідка неба ✙\n✙Підтримати канал✙\nhttps://t.me/x\n🇺🇦 Підписатись');
    expect(q).toBe('Зафіксовано зліт Ту-95МС з Оленьї');
    expect(quoteMessage('a'.repeat(400)).length).toBeLessThanOrEqual(280);
  });

  it('cuts a long quote at a sentence or line boundary, never mid-word', () => {
    const long = 'Перше речення. Друге речення досить довге. '.repeat(12);
    const q = quoteMessage(long);
    expect(q.length).toBeLessThanOrEqual(280);
    expect(q.endsWith('.…')).toBe(true);
  });

  it('names the event, quotes the source and shows Kyiv time', () => {
    const text = formatEventNotification({
      kind: 'strategic_takeoff', count: 7, quote: 'Зліт 7 бортів', channel: '@kpszsu', date: '2026-09-04T19:07:13Z',
    });
    expect(stripHtml(text)).toContain('✈️ Зліт стратегічної авіації (×7)');
    expect(text).toContain('<i>«Зліт 7 бортів»</i>');
    expect(text).toContain('@kpszsu · 22:07');
  });

  it('phrases a drone count as an approximate number', () => {
    expect(stripHtml(formatEventNotification({ kind: 'uav_launch', count: 30 }))).toContain('Пуски ударних БпЛА — ≈30');
  });

  it('escapes markup in a quoted post so Telegram never rejects the message', () => {
    const text = formatEventNotification({ kind: 'kalibr_launch', quote: 'Пуск <2> Калібрів & ще', channel: '@kpszsu' });
    expect(text).toContain('&lt;2&gt;');
    expect(text).toContain('&amp;');
  });
});

describe('detectEvents — a retraction covers its own clause only', () => {
  it('an all-clear for one city does not swallow a new launch at another', () => {
    expect(kinds('Відбій по Харкову, але новий пуск балістики на Дніпро')).toEqual(['ballistic_launch']);
    expect(kinds('Загроза для Сум минула, однак зафіксовано пуск балістики на Харків')).toEqual(['ballistic_launch']);
  });

  it('a retraction without a contrast still cancels the whole sentence', () => {
    expect(kinds('Загроза балістики, відбій')).toEqual([]);
    expect(kinds('Пуск балістики не підтвердився, але залишайтесь в укриттях')).toEqual([]);
  });

  it('the negated half of a contrast is never read as an event', () => {
    expect(kinds('Пусків балістики не зафіксовано, але загроза зберігається')).toEqual([]);
  });
});

describe('detectEvents — a timestamp is not a digest, a look back is', () => {
  it('a live report that opens with «станом на» is still an event', () => {
    expect(kinds('Станом на 02:15 зафіксовано пуски балістики з Брянщини курсом на Київ')).toEqual(['ballistic_launch']);
  });

  it('a «станом на» summary with results stays a digest', () => {
    expect(kinds('Станом на 08:00 зафіксовано пуски 40 БпЛА, збито 35')).toEqual([]);
  });

  it('retrospectives are not events, whatever they count', () => {
    expect(kinds('За ніч ворог випустив 5 балістичних ракет')).toEqual([]);
    expect(kinds('Вночі ворог запустив 30 шахедів, збито 25')).toEqual([]);
    expect(kinds('Вчора ввечері був пуск балістики')).toEqual([]);
    expect(kinds('Минулої ночі зафіксовано пуски крилатих ракет з Каспію')).toEqual([]);
    expect(kinds('Протягом ночі противник запустив 60 ударних БпЛА')).toEqual([]);
  });

  it('a night-time live report is not mistaken for a retrospective', () => {
    expect(kinds('Вночі зліт МіГ-31К з Саваслейки')).toEqual(['mig31k_takeoff']);
    expect(kinds('Цієї ночі зафіксовано пуск балістики з Курщини на Харків')).toEqual(['ballistic_launch']);
    expect(kinds('Як і вчора, зліт Ту-95МС з Оленьї')).toEqual(['strategic_takeoff']);
  });
});

// 18 December 2026, @ukrainian_intelligence: one evening outlook post became
// three pushes — «Пуски ударних БпЛА», «Пуск балістики» and «Загроза
// балістики» — though nothing had been launched. The wording below is the
// three sentences the bot quoted, in the list shape such posts have.
const OUTLOOK_POST = `За наявною інформацією, ворог підвіз на пускові локації ударні БпЛА різних видів, а саме:
- Шахед/Герань — до 600 од.
- Гербера — до 200 од.

⚠По балістиці ворог має орієнтовно такий ракетний арсенал:
- Іскандер-М — до 40 од.
- KN-23 — до 20 од.

Тому на сьогоднішню ніч ризик застосування балістичного озброєння підвищено до високого рівня.`;

describe('detectEvents — an outlook is not a launch', () => {
  it('reads the 18 December outlook post as one warning, not as launches', () => {
    expect(kinds(OUTLOOK_POST)).toEqual(['ballistic_threat']);
  });

  it('quotes the forecast sentence for that warning', () => {
    const [event] = detectEvents(OUTLOOK_POST);
    expect(event.sentence).toContain('ризик застосування балістичного озброєння');
    expect(event.count).toBeNull();
  });

  it('«пускові локації» is a place, not a launch', () => {
    expect(kinds('Ворог підвіз на пускові локації ударні БпЛА різних видів')).toEqual([]);
    expect(kinds('На пускових майданчиках у Приморсько-Ахтарську помічено шахеди')).toEqual([]);
  });

  it('a stock of missiles is not a launch', () => {
    expect(kinds('По балістиці ворог має орієнтовно такий ракетний арсенал:')).toEqual([]);
    expect(kinds('Ворог накопичив до 40 ракет Іскандер-М')).toEqual([]);
  });

  it('a real launch inside an outlook post is still announced', () => {
    expect(kinds(`${OUTLOOK_POST}\n\nОНОВЛЕНО: пуск балістики з Брянщини!`)).toEqual(['ballistic_threat', 'ballistic_launch']);
  });

  it('still reads the terse live reports as launches', () => {
    expect(kinds('Балістика на Харків!')).toEqual(['ballistic_launch']);
    expect(kinds('Пуски шахедів з Приморсько-Ахтарська')).toEqual(['uav_launch']);
    expect(kinds('Зафиксировано 5 пусков шахедов из Курска')).toEqual(['uav_launch']);
    expect(kinds('Запуск БпЛА з пускових майданчиків у Брянській області')).toEqual(['uav_launch']);
  });
});

// The outlook rule first held for the whole post, so one forecast sentence
// anywhere silenced a live shout elsewhere in it: «Балістика на Черкаси! Ризик
// повторних атак підвищено.» sent nothing. An outlook starts where it starts;
// what the channel shouted before that is still a launch.
describe('detectEvents — a live report next to a forecast is still a launch', () => {
  it('a shout that comes before the forecast sentence is a launch', () => {
    expect(kinds('Балістика на Черкаси! Ризик повторних атак підвищено.')).toEqual(['ballistic_launch']);
    expect(kinds('Балістика! Ризик повторних пусків високий.')).toEqual(['ballistic_launch']);
    expect(kinds('Балістика з Криму!\nНайближчими годинами залишайтесь в укриттях')).toEqual(['ballistic_launch']);
  });

  it('quotes the shout, not the forecast', () => {
    expect(one('Балістика на Черкаси! Ризик повторних атак підвищено.').sentence).toBe('Балістика на Черкаси');
  });

  it('a named target is a launch wherever it stands in an outlook post', () => {
    expect(kinds('Ризик повторних атак підвищено. Балістика на Старокостянтинів!')).toEqual(['ballistic_launch']);
    expect(kinds('Прогноз на ніч невтішний. Балістика на Черкаси!')).toEqual(['ballistic_launch']);
    expect(kinds('Ворог накопичив ракети. Балістика на Павлоград')).toEqual(['ballistic_launch']);
    expect(kinds(`${OUTLOOK_POST}\n\nБалістика на Херсон!`)).toEqual(['ballistic_threat', 'ballistic_launch']);
  });

  it('once the outlook has begun, a bare mention is still an inventory line', () => {
    expect(kinds('Ворог підвіз ракети на пускові локації. Балістика: Іскандер-М, KN-23')).toEqual([]);
    expect(kinds(OUTLOOK_POST)).toEqual(['ballistic_threat']);
  });

  it('a direction is a launch wherever it stands in an outlook post', () => {
    expect(kinds('Ризик повторних атак підвищено. Балістика з Криму на Одещину!')).toEqual(['ballistic_launch']);
    expect(kinds('Прогноз на ніч невтішний. Балістика на Київщину')).toEqual(['ballistic_launch']);
    expect(kinds('Ворог накопичив ракети. Балістика на Сумську область')).toEqual(['ballistic_launch']);
    expect(kinds('Ворог накопичив ракети. Балістика в напрямку Дніпра')).toEqual(['ballistic_launch']);
    expect(kinds('Ризик повторних атак підвищено.\nБалістика з Криму!')).toEqual(['ballistic_launch']);
    expect(kinds('Ризик повторних атак підвищено.\nБаллистика из Крыма!')).toEqual(['ballistic_launch']);
  });

  it('a one-word shout with an exclamation mark is a launch even after a forecast', () => {
    expect(kinds('Ризик повторних атак підвищено. Балістика!')).toEqual(['ballistic_launch']);
    expect(kinds('Прогноз на ніч невтішний.\n‼️ Балістика!!!')).toEqual(['ballistic_launch']);
    expect(one('Ризик повторних атак підвищено. Балістика!').sentence).toBe('Балістика');
  });

  it('an inventory heading or line is not a shout', () => {
    expect(kinds('Ворог накопичив ракети.\nБалістика:\n- Іскандер-М — до 40 од')).toEqual([]);
    expect(kinds('Ворог накопичив ракети.\nБалістика\n- Іскандер-М — до 40 од')).toEqual([]);
    expect(kinds('Ворог накопичив ракети. Балістика — основна загроза цієї ночі!')).toEqual(['ballistic_threat']);
  });

  it('«на рівні» is not a course on Рівне', () => {
    expect(kinds('Ризик підвищено. Балістика на рівні минулого тижня')).toEqual([]);
  });
});

// Keywords cannot tell «Ризик підвищено. Балістика» from an inventory line.
// They stay silent on it, as the repo's rule on false alarms asks, but hand it
// to the second reader marked unsure instead of dropping it unread.
describe('detectEvents — what the keywords are unsure about', () => {
  const UNSURE = 'Ризик повторних атак підвищено. Балістика';

  it('is not announced by keywords alone', () => {
    expect(detectEvents(UNSURE)).toEqual([]);
  });

  it('is offered to a second reader when asked for', () => {
    expect(detectEvents(UNSURE, { unsure: true }))
      .toEqual([{ kind: 'ballistic_launch', count: null, sentence: 'Балістика', unsure: true }]);
  });

  it('comes after what the keywords are sure of', () => {
    const events = detectEvents(OUTLOOK_POST, { unsure: true });
    expect(events.map((e) => e.kind)).toEqual(['ballistic_threat', 'ballistic_launch']);
    expect(events.map((e) => Boolean(e.unsure))).toEqual([false, true]);
  });

  it('a sure reading of the same kind replaces it', () => {
    const events = detectEvents(`${OUTLOOK_POST}\n\nОНОВЛЕНО: пуск балістики з Брянщини!`, { unsure: true });
    expect(events.map((e) => e.kind)).toEqual(['ballistic_threat', 'ballistic_launch']);
    expect(events.some((e) => e.unsure)).toBe(false);
    expect(events[1].sentence).toContain('пуск балістики з Брянщини');
  });
});

// «Пускові» stopped counting as a launch so that «підвіз на пускові локації»
// would not. Drones reported as coming FROM the launch sites are a launch.
describe('detectEvents — from the launch sites', () => {
  it('«з пускових майданчиків» is a launch', () => {
    expect(kinds('Шахеди з пускових майданчиків Приморсько-Ахтарська')).toEqual(['uav_launch']);
    expect(kinds('Нові групи шахедів із пускових локацій Курська')).toEqual(['uav_launch']);
    expect(kinds('Шахеды с пусковых площадок Курска')).toEqual(['uav_launch']);
  });

  it('delivered TO the launch sites is still not a launch', () => {
    expect(kinds('Ворог підвіз на пускові локації ударні БпЛА різних видів')).toEqual([]);
    expect(kinds('На пускових майданчиках у Приморсько-Ахтарську помічено шахеди')).toEqual([]);
  });
});

describe('mentionsSubject — what a post must name before a kind can be announced', () => {
  it('every kind has a subject to look for', () => {
    for (const kind of Object.keys(EVENT_KINDS)) {
      expect(mentionsSubject(kind, 'Сьогодні сонячно, +3')).toBe(false);
    }
    expect(mentionsSubject('no_such_kind', 'Балістика на Харків')).toBe(false);
  });

  it('finds the subject of each kind in the channels\' wording', () => {
    expect(mentionsSubject('ballistic_launch', 'Балістика на Харків!')).toBe(true);
    expect(mentionsSubject('ballistic_threat', 'Швидкісна ціль на Київ')).toBe(true);
    expect(mentionsSubject('uav_launch', 'Пуски шахедів з Приморсько-Ахтарська')).toBe(true);
    expect(mentionsSubject('strategic_takeoff', 'Зліт Ту-95МС з Оленьї')).toBe(true);
    expect(mentionsSubject('cruise_launch', 'Пуски ракет з бортів Ту-95МС')).toBe(true);
    expect(mentionsSubject('cruise_launch', 'Пуски крилатих ракет')).toBe(true);
    expect(mentionsSubject('kalibr_carriers', 'Носії «Калібрів» вийшли в море')).toBe(true);
    expect(mentionsSubject('kalibr_launch', 'Пуски крилатих ракет з акваторії Чорного моря')).toBe(true);
    expect(mentionsSubject('mig31k_takeoff', 'Зліт МіГ-31К')).toBe(true);
    expect(mentionsSubject('kinzhal_launch', 'Пуск «Кинджала»')).toBe(true);
  });

  it('a post about one weapon does not name another', () => {
    expect(mentionsSubject('kalibr_launch', 'Пуск балістики з Брянщини')).toBe(false);
    expect(mentionsSubject('ballistic_launch', 'Пуски шахедів з Курська')).toBe(false);
    expect(mentionsSubject('uav_launch', 'Зліт МіГ-31К')).toBe(false);
  });
});

describe('reads the posts of 25–26 December right', () => {
  const kinds = (text) => detectEvents(text, { unsure: true }).map((e) => e.kind);

  it.each(['По балістичних цілях чисто.', 'Наразі чисто.', 'По балістиці — чисто.'])(
    '«%s» is neither a launch nor a stand-down', (text) => {
      expect(kinds(text)).toEqual([]);
    });

  it('«чисто» does not take back a launch beside it, nor «чисто балістика»', () => {
    expect(kinds('По балістиці чисто, але пуск на Харків.')).toContain('ballistic_launch');
    expect(kinds('Чисто балістична атака на Київ.')).toContain('ballistic_launch');
  });

  it.each([
    ['Балістика на Київ, по решті чисто.', 'ballistic_launch'],
    ['Балістика на Харків, Київ чисто', 'ballistic_launch'],
    ['2 балістики на Дніпро, по Запоріжжю чисто', 'ballistic_launch'],
    ['Поки чисто, але загроза балістики зберігається.', 'ballistic_threat'],
    ['Балістика на Харків! По Києву чисто.', 'ballistic_launch'],
    ['Чисто балістична атака на Київ.', 'ballistic_launch'],
    ['Чисто. Загроза балістики з Криму триває.', 'ballistic_threat'],
  ])('«чисто» speaks only for its own clause: «%s» is %s', (text, kind) => {
    expect(detectEvents(text).map((e) => e.kind)).toEqual([kind]);
  });

  it.each([
    'По балістичних цілях чисто.', 'По балістиці чисто, відбою ще немає.', 'Балістика вже чисто',
    'Було 3 балістики, зараз чисто.', 'Було 3 балістики на Київ, зараз чисто.',
  ])('«%s» stays nothing, for the second reader too', (text) => {
    expect(kinds(text)).toEqual([]);
  });

  it('«Наближення Циркону» is a Zircon on its way, to both cities', () => {
    const [event, ...rest] = detectEvents('❗ Наближення Циркону Київ/Бровари.');
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ kind: 'zircon_launch', track: true });
    expect([...mentionedRegions('❗ Наближення Циркону Київ/Бровари.')]).toEqual(expect.arrayContaining(['c:київ', 'c:бровари']));
  });

  it('an approach that is only possible stays a warning', () => {
    expect(kinds('Загроза наближення Цирконів.')).toEqual(['zircon_threat']);
    expect(kinds('Можливе наближення Циркону.')).toEqual([]);
  });

  it.each([
    '🚀 Балістика повз Прилуки, курсом на Київщину.', 'Швидкісна ціль на Харків з півночі.', '❗ 6х балістичних ракет на Київ.',
  ])('«%s» is a ballistic launch', (text) => {
    expect(detectEvents(text).map((e) => e.kind)).toEqual(['ballistic_launch']);
  });

  it.each(['☄ Вихід у напрямку Києва', 'Повторний вихід'])('«%s» names no weapon', (text) => {
    expect(kinds(text)).toEqual([]);
  });
});
