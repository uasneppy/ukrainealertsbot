/**
 * Cities people ask about that are nobody's oblast centre. A group in Бровари
 * could only follow Kyiv or the whole oblast, and «6 груп КР на Старкон» named
 * a place the bot did not know. The danger of adding names is the opposite
 * one: a word people use every day that starts like a town.
 */
import { describe, it, expect } from 'vitest';

import { resolveRegion, resolveRegionStrict, regionFromCacheKey, __testables } from '../neptun/regionResolver.js';
import { mentionedRegions, relevantRegionKeys } from '../neptun/regionMentions.js';
import { routeMessage } from '../neptun/messageRouter.js';

const name = (text) => resolveRegion(text)?.name ?? null;

describe('smaller cities', () => {
  it.each([
    ['Бровари', ['бровари', 'броварах', 'броварів', 'броварський район']],
    ['Бориспіль', ['бориспіль', 'борисполі', 'борисполя', 'бориспільський район']],
    ['Обухів', ['обухів', 'обухові', 'обухова']],
    ['Вишгород', ['вишгород', 'вишгороді']],
    ['Ірпінь', ['ірпінь', 'ірпені', 'ірпеня']],
    ['Буча', ['буча', 'бучі', 'бучу']],
    ['Фастів', ['фастів', 'фастові']],
    ['Васильків', ['васильків', 'василькові']],
    ['Умань', ['умань', 'умані', 'уманський район']],
    ['Канів', ['канів', 'каневі', 'канева']],
    ['Нікополь', ['нікополь', 'нікополі', 'нікополя']],
    ['Павлоград', ['павлоград', 'павлограді']],
    ["Кам'янське", ["кам'янське", 'кам’янському', 'камянське']],
    ['Синельникове', ['синельникове', 'синельниковому']],
    ['Старокостянтинів', ['старокостянтинів', 'старокостянтинові', 'старкон', 'старокон']],
    ["Кам'янець-Подільський", ["кам'янець-подільський", "кам'янці-подільському", "кам'янець"]],
    ['Шепетівка', ['шепетівка', 'шепетівці', 'шепетівку']],
    ['Конотоп', ['конотоп', 'конотопі']],
    ['Шостка', ['шостка', 'шостці', 'шостку']],
    ['Ромни', ['ромни', 'ромнах']],
    ['Охтирка', ['охтирка', 'охтирці']],
    ['Ізюм', ['ізюм', 'ізюмі', 'ізюмський район']],
    ['Чугуїв', ['чугуїв', 'чугуєві']],
    ["Куп'янськ", ["куп'янськ", 'купянську']],
    ['Лозова', ['лозова', 'лозовій', 'лозову']],
    ['Лубни', ['лубни', 'лубнах']],
    ['Миргород', ['миргород', 'миргороді']],
    ['Олександрія', ['олександрія', 'олександрії', 'олександрію']],
    ['Ніжин', ['ніжин', 'ніжині']],
    ['Прилуки', ['прилуки', 'прилуках']],
    ['Калуш', ['калуш', 'калуші']],
    ['Коломия', ['коломия', 'коломиї']],
    ['Дрогобич', ['дрогобич', 'дрогобичі']],
    ['Стрий', ['стрий', 'стрию', 'стрия']],
    ['Ковель', ['ковель', 'ковелі']],
    ['Коростень', ['коростень', 'коростені']],
    ['Бердичів', ['бердичів', 'бердичеві']],
    ['Звягель', ['звягель', 'звягелі', 'новоград-волинський']],
    ['Вознесенськ', ['вознесенськ', 'вознесенську']],
    ['Первомайськ', ['первомайськ', 'первомайську']],
    ['Південноукраїнськ', ['південноукраїнськ', 'південноукраїнську', 'южноукраїнськ']],
    ['Ізмаїл', ['ізмаїл', 'ізмаїлі']],
    ['Краматорськ', ['краматорськ', 'краматорську']],
    ["Слов'янськ", ["слов'янськ", 'слов’янську']],
    ['Мукачево', ['мукачево', 'мукачеві']],
  ])('%s', (city, forms) => {
    for (const form of forms) expect(name(form), form).toBe(city);
    const region = resolveRegion(forms[0]);
    expect(region).toMatchObject({ kind: 'city', raionKey: expect.stringMatching(/ий$/u) });
    expect(region.radiusKm).toBeGreaterThan(0);
    // The subscribe button carries this key; a longer one cannot be sent.
    expect(regionFromCacheKey(region.cacheKey)).toEqual(region);
    expect(Buffer.byteLength(`s|${region.cacheKey}`)).toBeLessThanOrEqual(64);
  });

  it('leaves the names already known as they were', () => {
    for (const [form, city] of [['києві', 'Київ'], ['харкові', 'Харків'], ['хмельницькому', 'Хмельницький'], ['кременчуці', 'Кременчук'],
      ['миколаєві', 'Миколаїв'], ['кам\'янка', null], ['донецьку', 'Донецьк']]) expect(name(form), form).toBe(city);
    expect(resolveRegion('волині')).toMatchObject({ geoKey: 'волинська' });
  });

  it.each([
    'сміливо', 'сміла', 'чорноморського флоту', 'броня', 'бучацький', 'стримай', 'стривай', 'олександр', 'олександрі', 'шостий', 'шоста',
    'камінь', 'канал', 'каністра', 'лозунг', 'ромашка', 'уманити', 'дубна', 'калібр', 'коломойський', 'ніжно', 'обухом', 'вознесіння', 'первомай', 'ізмір',
  ])('«%s» is not a city', (word) => {
    expect(name(word)).toBeNull();
  });

  it('a town\'s name alone asks for its map, a sentence with it does not', () => {
    expect(routeMessage('бровари')).toMatchObject({ kind: 'region-map', region: { name: 'Бровари' } });
    expect(routeMessage('підліт старкон')).toMatchObject({ kind: 'eta', region: { name: 'Старокостянтинів' } });
    expect(resolveRegionStrict('їду в умань на вихідні')).toBeNull();
    expect(routeMessage('їдемо в бровари').kind).toBeNull();
  });

  it('every city has its own key, coordinates in the country and no shared prefix', () => {
    const { CITY_DEFS } = __testables;
    expect(new Set(CITY_DEFS.map((c) => c.name)).size).toBe(CITY_DEFS.length);
    for (const c of CITY_DEFS) {
      expect(c.lat).toBeGreaterThan(44);
      expect(c.lat).toBeLessThan(52.5);
      expect(c.lon).toBeGreaterThan(22);
      expect(c.lon).toBeLessThan(40.5);
    }
    const prefixes = CITY_DEFS.flatMap((c) => c.prefixes);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});

describe('a post that names a town', () => {
  it('concerns the big city it stands beside, and the other way round', () => {
    const inPost = (text, city) => [...mentionedRegions(text)].some((key) => relevantRegionKeys(resolveRegion(city)).has(key));
    expect(inPost('Ракета на Бровари!', 'київ')).toBe(true);
    expect(inPost('Ракета на Київ!', 'бровари')).toBe(true);
    expect(inPost('КР на Старокостянтинів', 'хмельниччина')).toBe(true);
    // Eighty kilometres is another city's missile.
    expect(inPost('КР на Білу Церкву', 'київ')).toBe(false);
    expect(inPost('КР на Умань', 'київ')).toBe(false);
  });
});
