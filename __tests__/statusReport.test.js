/**
 * Every degradation in this bot is invisible by design — a dead AI key
 * reads as "the AI had nothing to add". This report is the only place that
 * says so out loud, so its job is to not soften bad news.
 */
import { describe, it, expect } from 'vitest';

import { formatStatusReport } from '../neptun/statusReport.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const NOW = 1_700_000_000_000;
const ENDPOINTS = ['drones', 'drone-launches', 'cruise-missiles', 'guided-bombs', 'ballistic-missiles', 'ballistic-alerts'];
const well = (extra = {}) => ({ lastOkAt: NOW - 4_000, lastError: null, missing: false, slowed: false, ...extra });
const kontur = (overrides = {}) => Object.fromEntries(ENDPOINTS.map((name) => [name, well(overrides[name])]));
const base = {
  now: NOW,
  kontur: kontur(),
  alerts: { lastOkAt: NOW - 6_000, lastError: null, missing: false },
  ai: { configured: true, lastOkAt: NOW - 60_000, lastFailAt: 0, failures: 0, calls: 5 },
  renderQueue: { active: 0, queued: 0, limit: 2 },
  subscriptions: 2,
  watchedRegions: 7,
};
const lines = (facts) => stripHtml(formatStatusReport(facts)).split('\n');
const matching = (facts, word) => lines(facts).filter((line) => line.includes(word));

describe('formatStatusReport', () => {
  it('reports a healthy bot', () => {
    const text = formatStatusReport(base);

    expect(text).toContain('🟢 КОНТУР');
    expect(text).toContain('🟢 alerts.in.ua');
    expect(text).toContain('🟢 AI-аналіз');
    expect(text).toContain('Підписки цього чату: 2');
    expect(text).toContain('Регіонів під наглядом: 7');
  });

  it('says plainly when the AI has never once succeeded', () => {
    // The case users can never see: the fallback text looks identical.
    const text = formatStatusReport({
      ...base,
      ai: { configured: true, lastOkAt: 0, lastFailAt: NOW - 1_000, failures: 12, lastError: '404 model not found' },
    });

    expect(text).toContain('🔴 AI-аналіз');
    expect(text).toContain('404 model not found');
  });

  it('distinguishes a recent blip from a total outage', () => {
    const text = formatStatusReport({
      ...base,
      ai: { configured: true, lastOkAt: NOW - 600_000, lastFailAt: NOW - 1_000, failures: 1, lastError: '429' },
    });

    expect(text).toContain('🟠 AI-аналіз');
  });

  it('says AI is off rather than broken when no key is configured', () => {
    const text = formatStatusReport({ ...base, ai: { configured: false } });

    expect(text).toContain('вимкнено');
    expect(text).not.toContain('🔴 AI');
  });

  it('survives missing facts', () => {
    expect(() => formatStatusReport()).not.toThrow();
    expect(formatStatusReport()).toContain('Стан бота');
  });
});

describe('/status names each source', () => {
  it('collapses the six Kontur endpoints into one line when all are well', () => {
    expect(matching(base, 'КОНТУР')).toEqual(['🟢 КОНТУР: усі 6 джерел відповідають (4 с тому)']);
  });

  it('gives a line to each endpoint in trouble, with its error, and to no other', () => {
    const found = matching({
      ...base,
      kontur: kontur({
        'ballistic-missiles': { lastOkAt: NOW - 120_000, lastError: 'Kontur ballistic-missiles: HTTP 401', missing: true },
        drones: { lastError: 'КОНТУР повторює старий знімок', missing: true, lastOkAt: NOW - 90_000 },
        'guided-bombs': { lastError: 'timeout <1>' },
        'cruise-missiles': { slowed: true },
      }),
    }, 'КОНТУР');
    expect(found).toHaveLength(4);
    expect(found.find((l) => l.includes('ballistic-missiles'))).toMatch(/^🔴.*2 хв тому.*HTTP 401/u);
    expect(found.find((l) => l.startsWith('🔴') && l.includes('drones'))).toContain('повторює старий знімок');
    expect(found.find((l) => l.includes('guided-bombs'))).toMatch(/^🟠.*timeout <1>/u);
    expect(found.find((l) => l.includes('cruise-missiles'))).toMatch(/^🟠.*рідше/u);
  });

  it('says an endpoint without a key never answered, and why', () => {
    const facts = { ...base, kontur: kontur(Object.fromEntries(ENDPOINTS.map((n) => [n, { lastOkAt: null, lastError: 'немає KONTUR_API_KEY', missing: true }]))) };
    const found = matching(facts, 'КОНТУР');
    expect(found).toHaveLength(6);
    expect(found.every((l) => l.startsWith('🔴') && l.includes('ще не відповідав') && l.includes('немає KONTUR_API_KEY'))).toBe(true);
  });

  it('says how alerts.in.ua is doing', () => {
    const at = (alerts) => matching({ ...base, alerts }, 'alerts.in.ua')[0];
    expect(at(base.alerts)).toBe('🟢 alerts.in.ua: відповідь 6 с тому');
    expect(at({ lastOkAt: null, lastError: 'немає ALERTS_IN_UA_TOKEN', missing: true })).toContain('немає ALERTS_IN_UA_TOKEN');
    expect(at({ lastOkAt: NOW - 30_000, lastError: 'HTTP 500', missing: false })).toBe('🟠 alerts.in.ua: остання відповідь 30 с тому — HTTP 500');
  });

  const read = (extra = {}) => ({ lastOkAt: NOW - 5_000, lastError: null, ...extra });
  const feed = (channels, startedAt = NOW - 48 * 3_600_000) => ({ lastPollAt: NOW, lastOkAt: NOW, startedAt, channels });

  it('gives each channel its own line', () => {
    const found = lines({
      ...base,
      channels: {
        '@kpszsu': read(),
        '@dead': { lastOkAt: null, lastError: 'HTTP 429' },
        '@flaky': { lastOkAt: NOW - 600_000, lastError: 'timeout' },
        '@new': { lastOkAt: null, lastError: null },
      },
      eventFeed: feed([{ channel: '@kpszsu', lastPostAt: NOW - 3 * 60_000 }]),
    });
    expect(found).toContain('🟢 @kpszsu: опитано 5 с тому, допис 3 хв тому');
    expect(found).toContain('🔴 @dead: HTTP 429');
    expect(found).toContain('🟠 @flaky: останній успіх 10 хв тому — timeout');
    expect(found).toContain('⚪ @new: ще не опитувався');
  });

  // A channel renamed or gone reads as a quiet one: the Air Force was once ignored that way.
  it('names a channel that went quiet though it answers', () => {
    const found = lines({
      ...base,
      channels: { '@monitorwarr': read(), '@war_monitor': read() },
      eventFeed: feed([{ channel: '@monitorwarr', lastPostAt: 0 }, { channel: '@war_monitor', lastPostAt: NOW - 30 * 3_600_000 }]),
    });
    expect(found.find((l) => l.includes('@monitorwarr'))).toMatch(/^🟠.*жодного допису/u);
    expect(found.find((l) => l.includes('@war_monitor'))).toMatch(/^🟠.*30 год тому/u);
  });

  it('does not call a channel silent minutes after a start', () => {
    const found = lines({
      ...base,
      channels: { '@monitorwarr': read() },
      eventFeed: feed([{ channel: '@monitorwarr', lastPostAt: 0 }], NOW - 5 * 60_000),
    });
    expect(found).toContain('🟢 @monitorwarr: опитано 5 с тому, ще не чути');
  });

  it('says the channels are off instead of listing silent ones', () => {
    const text = stripHtml(formatStatusReport({
      ...base, channels: null, eventFeed: feed([{ channel: '@kpszsu', lastPostAt: 0 }]),
    }));
    expect(text).toContain('⚪ Канали: вимкнено (EVENT_CHANNELS=none)');
    expect(text).not.toContain('@kpszsu');
  });
});

describe('event feed line', () => {
  it('says when the feed is unpolled, failing or healthy', () => {
    expect(formatStatusReport({ ...base, eventFeed: { lastPollAt: 0 } })).toContain('⚪ Стрічка подій: ще не опитувалась');
    expect(formatStatusReport({
      ...base, eventFeed: { lastPollAt: NOW - 1_000, lastOkAt: NOW - 90_000, lastError: 'HTTP 503', announced: 2 },
    })).toContain('🔴 Стрічка подій: помилка — HTTP 503');
    const healthy = formatStatusReport({
      ...base, eventFeed: { lastPollAt: NOW - 5_000, lastOkAt: NOW - 5_000, lastEventAt: NOW - 600_000, announced: 3, lastError: null },
    });
    expect(healthy).toContain('🟢 Стрічка подій: опитано 5 с тому, подій: 3, остання подія 10 хв тому');
  });

  it('omits the line entirely when no feed facts are given', () => {
    expect(formatStatusReport(base)).not.toContain('Стрічка подій');
  });
});

describe('night log', () => {
  it('reports the log size', () => {
    expect(formatStatusReport({ ...base, nightLog: { tracks: 120, messages: 3400 } }))
      .toContain('🌙 Нічний журнал: треків 120, повідомлень 3400');
  });
});

describe('formatStatusReport — the clocks', () => {
  it('says nothing about the clock while it agrees with Kontur', () => {
    expect(formatStatusReport({ ...base, clockSkewMs: 4_000 })).not.toContain('Годинник');
  });

  it('names a server clock that runs ahead, because ages are corrected by it', () => {
    const text = formatStatusReport({ ...base, clockSkewMs: 185_000 });
    expect(text).toContain('🟠 Годинник сервера: спішить на 3 хв 5 с відносно КОНТУР');
  });

  it('names a server clock that runs behind', () => {
    const text = formatStatusReport({ ...base, clockSkewMs: -45_000 });
    expect(text).toContain('🟠 Годинник сервера: відстає на 45 с відносно КОНТУР');
  });
});

describe('event classifier line', () => {
  // The classifier fails silently by design — keywords take over — so /status
  // is the only place an operator can see that it stopped answering.
  const classifier = { configured: true, off: false, model: 'claude-haiku-5-5', paused: false, calls: 12, failures: 1, fallbacks: 1, lastOkAt: NOW - 30_000, lastFailAt: NOW - 600_000, lastError: '429' };

  it('says nothing when the facts carry no classifier', () => {
    expect(formatStatusReport(base)).not.toContain('AI-класифікація');
  });

  it('shows a working classifier with its model and how often keywords had to answer', () => {
    const text = formatStatusReport({ ...base, classifier });
    expect(text).toContain('🟢 AI-класифікація подій: claude-haiku-5-5');
    expect(text).toContain('запитів 12');
    expect(text).toContain('без відповіді 1');
  });

  it('says it is off for lack of a key', () => {
    const text = formatStatusReport({ ...base, classifier: { configured: false, off: false } });
    expect(text).toContain('⚪ AI-класифікація подій: вимкнено (немає ANTHROPIC_API_KEY)');
    expect(text).toContain('ключові слова');
  });

  it('says it is off on request', () => {
    const text = formatStatusReport({ ...base, classifier: { configured: false, off: true } });
    expect(text).toContain('⚪ AI-класифікація подій: вимкнено (AI_CLASSIFY=off)');
  });

  it('flags a classifier that has never answered', () => {
    const text = formatStatusReport({ ...base, classifier: { ...classifier, lastOkAt: 0, lastFailAt: NOW - 1_000, failures: 9, lastError: '401 invalid x-api-key' } });
    expect(text).toContain('🔴 AI-класифікація подій');
    expect(text).toContain('401 invalid x-api-key');
    expect(text).toContain('ключові слова');
  });

  it('flags the pause after repeated failures', () => {
    const text = formatStatusReport({ ...base, classifier: { ...classifier, paused: true, lastFailAt: NOW - 1_000, lastError: 'no answer in 4000 ms' } });
    expect(text).toContain('🔴 AI-класифікація подій: пауза');
    expect(text).toContain('no answer in 4000 ms');
  });

  it('distinguishes a recent blip', () => {
    const text = formatStatusReport({ ...base, classifier: { ...classifier, lastFailAt: NOW - 1_000 } });
    expect(text).toContain('🟠 AI-класифікація подій');
    expect(text).toContain('429');
  });

  it('says so when it has not been asked yet', () => {
    const text = formatStatusReport({ ...base, classifier: { ...classifier, calls: 0, failures: 0, lastOkAt: 0, lastFailAt: 0, lastError: '' } });
    expect(text).toContain('⚪ AI-класифікація подій: ще не викликалась (claude-haiku-5-5)');
  });

  it('escapes the error text', () => {
    const text = formatStatusReport({ ...base, classifier: { ...classifier, lastOkAt: 0, failures: 2, lastFailAt: NOW - 1_000, lastError: '<html>502</html>' } });
    expect(text).toContain('&lt;html&gt;502');
  });
});

describe('privacy mode', () => {
  it('says why ordinary messages go unanswered in this group, and only then', () => {
    expect(formatStatusReport({ commandsOnly: true })).toContain('бачу лише команди');
    expect(formatStatusReport({ commandsOnly: false })).not.toContain('бачу лише команди');
    expect(formatStatusReport({})).not.toContain('бачу лише команди');
  });
});
