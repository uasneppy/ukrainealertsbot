/**
 * Every degradation in this bot is invisible by design — a dead AI key
 * reads as "the AI had nothing to add". This report is the only place that
 * says so out loud, so its job is to not soften bad news.
 */
import { describe, it, expect } from 'vitest';

import { formatStatusReport } from '../neptun/statusReport.js';

const NOW = 1_700_000_000_000;
const base = {
  now: NOW,
  streamConnected: true,
  streamAgeMs: 4_000,
  apiOk: true,
  apiLatencyMs: 280,
  geoAgeMs: 3_600_000,
  ai: { configured: true, lastOkAt: NOW - 60_000, lastFailAt: 0, failures: 0, calls: 5 },
  renderQueue: { active: 0, queued: 0, limit: 2 },
  subscriptions: 2,
  watchedRegions: 7,
};

describe('formatStatusReport', () => {
  it('reports a healthy bot', () => {
    const text = formatStatusReport(base);

    expect(text).toContain('🟢 NEPTUN потік');
    expect(text).toContain('🟢 NEPTUN API');
    expect(text).toContain('🟢 AI-аналіз');
    expect(text).toContain('Підписки цього чату: 2');
    expect(text).toContain('Регіонів під наглядом: 7');
  });

  it('flags a stream that has gone quiet', () => {
    const text = formatStatusReport({ ...base, streamAgeMs: 120_000 });
    expect(text).toContain('🔴 NEPTUN потік');
  });

  it('flags an unreachable API with the reason', () => {
    const text = formatStatusReport({ ...base, apiOk: false, apiError: 'ECONNREFUSED' });

    expect(text).toContain('🔴 NEPTUN API');
    expect(text).toContain('ECONNREFUSED');
  });

  it('reports missing boundary files instead of "Infinity год тому"', () => {
    // geoCacheAgeMs() returns Infinity when any file is absent.
    const text = formatStatusReport({ ...base, geoAgeMs: Infinity });

    expect(text).toContain('🔴 Кеш меж: файли відсутні');
    expect(text).not.toContain('Infinity');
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

describe('event feed line', () => {
  it('says when the feed is disabled, unpolled, failing or healthy', () => {
    expect(formatStatusReport({ ...base, eventFeed: null })).toContain('⚪ Стрічка подій: вимкнено');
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

describe('night log and extra channels', () => {
  it('reports the log size and each extra channel on its own line', () => {
    const text = formatStatusReport({
      ...base,
      nightLog: { tracks: 120, messages: 3400 },
      extraChannels: {
        '@aerisrimor': { lastOkAt: NOW - 30_000, lastError: null },
        '@dead': { lastOkAt: 0, lastError: 'HTTP 429' },
        '@flaky': { lastOkAt: NOW - 600_000, lastError: 'timeout' },
        '@new': { lastOkAt: 0, lastError: null },
      },
    });
    expect(text).toContain('🌙 Нічний журнал: треків 120, повідомлень 3400');
    expect(text).toContain('🟢 @aerisrimor: опитано 30 с тому');
    expect(text).toContain('🔴 @dead: HTTP 429');
    expect(text).toContain('🟠 @flaky: останній успіх 10 хв тому — timeout');
    expect(text).toContain('⚪ @new: ще не опитувався');
  });
});

describe('API data age', () => {
  it('says how old the API\'s data is, not just how fast it answered', () => {
    expect(formatStatusReport({ ...base, apiDataAgeMs: 4_000 })).toContain('🟢 NEPTUN API: відповідає (280 мс), дані 4 с тому');
  });

  it('flags a fast answer that is old — a CDN holding a stale copy', () => {
    expect(formatStatusReport({ ...base, apiDataAgeMs: 300_000 })).toContain('🟠 NEPTUN API: відповідає (280 мс), дані 300 с тому');
  });
});

describe('formatStatusReport — the clocks and the socket after a reconnect', () => {
  it('says nothing about the clock while it agrees with NEPTUN', () => {
    expect(formatStatusReport({ ...base, clockSkewMs: 4_000 })).not.toContain('Годинник');
  });

  it('names a server clock that runs ahead, because ages are corrected by it', () => {
    const text = formatStatusReport({ ...base, clockSkewMs: 185_000 });
    expect(text).toContain('🟠 Годинник сервера: спішить на 3 хв 5 с відносно NEPTUN');
  });

  it('names a server clock that runs behind', () => {
    const text = formatStatusReport({ ...base, clockSkewMs: -45_000 });
    expect(text).toContain('🟠 Годинник сервера: відстає на 45 с відносно NEPTUN');
  });

  it('shows a reconnected socket as waiting for its snapshot, not as dead', () => {
    const text = formatStatusReport({ ...base, streamConnected: false, streamAwaitingSnapshot: true });
    expect(text).toContain('🟠 NEPTUN потік: перепідключено, чекає повного знімка');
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
