import { describe, expect, it } from 'vitest';

import {
  WHY_WINDOW_MS,
  feedToPosts,
  selectPosts,
  formatPostLines,
  describeNationalSituation,
  formatWhyFallback,
  postsFingerprint,
} from '../neptun/whyContext.js';
import { mentionedRegions } from '../neptun/regionMentions.js';
import { resolveRegion } from '../neptun/regionResolver.js';

// 2026-12-15 23:00 Kyiv (UTC+2)
const NOW = Date.parse('2026-12-15T21:00:00Z');
const ago = (min) => NOW - min * 60_000;
const post = (min, text, channel = '@kpszsu') => ({ channel, text, at: ago(min), regions: [...mentionedRegions(text)] });

describe('feedToPosts', () => {
  it('keeps only dated posts inside the window, newest first', () => {
    const feed = [
      { channel: '@kpszsu', text: 'вчорашнє', date: new Date(ago(600)).toISOString() },
      { channel: '@kpszsu', text: 'без дати', date: null },
      { channel: '@kpszsu', text: 'свіже', date: new Date(ago(4)).toISOString() },
      { channel: '@kpszsu', text: 'трохи старіше', date: new Date(ago(30)).toISOString() },
    ];
    expect(feedToPosts(feed, { now: NOW }).map((p) => p.text)).toEqual(['свіже', 'трохи старіше']);
  });
});

describe('selectPosts', () => {
  it('drops posts older than the window — the old answer reported these as current', () => {
    const posts = [post(5, 'Шахеди на Сумщину'), post(WHY_WINDOW_MS / 60_000 + 5, 'Ракети на Київ')];
    expect(selectPosts({ posts, now: NOW }).map((p) => p.text)).toEqual(['Шахеди на Сумщину']);
  });

  it('dedupes the same post seen through two feeds', () => {
    const posts = [post(5, 'Шахеди на Сумщину', '@kpszsu'), post(5, 'Шахеди на Сумщину', 'kpszsu')];
    expect(selectPosts({ posts, now: NOW })).toHaveLength(1);
  });

  it('for a region keeps posts about it and general posts, not other regions', () => {
    const kyiv = resolveRegion('київ');
    const posts = [
      post(2, 'БпЛА на Одещину'),
      post(4, 'Київщина: БпЛА курсом на Бровари'),
      post(6, 'Пуски ударних БпЛА з Брянська'),
    ];
    const texts = selectPosts({ posts, region: kyiv, now: NOW }).map((p) => p.text);
    expect(texts).toContain('Київщина: БпЛА курсом на Бровари');
    expect(texts).toContain('Пуски ударних БпЛА з Брянська');
    expect(texts).not.toContain('БпЛА на Одещину');
  });
});

describe('formatPostLines', () => {
  it('stamps each post with its Kyiv time and age', () => {
    expect(formatPostLines([post(7, 'КАБи на Харківщину')], NOW)).toEqual([
      '22:53 (7 хв тому) @kpszsu: КАБи на Харківщину',
    ]);
  });
});

describe('describeNationalSituation', () => {
  it('lists alerted oblasts with start times and threats with their quiet ones', () => {
    const text = describeNationalSituation({
      alerts: { oblasts: [{ name: 'Харківська область', since: '2026-12-15T20:10:00Z' }] },
      threats: [
        { type: 'uav', locality: 'Чугуїв', updatedAt: new Date(ago(1)).toISOString() },
        { type: 'uav', locality: 'Ізюм', stale: true },
      ],
      now: NOW,
    });
    expect(text).toContain('Тривога в областях (1): Харківська область (з 22:10)');
    expect(text).toContain('БпЛА ×2');
    expect(text).toContain('1 з них давно без оновлень');
  });

  it('says when there is nothing', () => {
    const text = describeNationalSituation({ alerts: {}, threats: [], now: NOW });
    expect(text).toContain('Повітряних тривог зараз немає.');
    expect(text).toContain('Активних загроз на радарі NEPTUN немає.');
  });
});

describe('formatWhyFallback', () => {
  it('adds fresh posts with times and escapes them', () => {
    const html = formatWhyFallback({ neptunHtml: '<b>NEPTUN</b>', posts: [post(3, 'БпЛА <на> Київ')], now: NOW });
    expect(html).toContain('<b>NEPTUN</b>');
    expect(html).toContain('<b>22:57</b> БпЛА &lt;на&gt; Київ');
  });

  it('says there were no fresh posts rather than showing old ones', () => {
    const html = formatWhyFallback({ neptunHtml: 'x', posts: [], now: NOW });
    expect(html).toContain('Нових повідомлень Повітряних сил за останні 45 хв немає.');
  });
});

describe('postsFingerprint', () => {
  it('changes when a post enters or leaves', () => {
    const a = [post(3, 'a')];
    expect(postsFingerprint(a)).toBe(postsFingerprint([post(3, 'a')]));
    expect(postsFingerprint(a)).not.toBe(postsFingerprint([post(1, 'b'), post(3, 'a')]));
  });
});
