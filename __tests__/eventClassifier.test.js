/**
 * The classifier asks Claude what a channel post IS — something happening now,
 * a warning about what may happen, or background (stocks, forecasts, recaps).
 * It sits in front of push notifications, so the rules pinned here are mostly
 * about what happens when the model is slow, down, or wrong: a real launch
 * must go out exactly as it did before there was a classifier.
 */
import { describe, it, expect } from 'vitest';

import {
  createEventClassifier,
  createEventClassifierFromEnv,
  classifierOptionsFromEnv,
  CLASSIFIED_KINDS,
  DEFAULT_CLASSIFY_MODEL,
  DEFAULT_CLASSIFY_TIMEOUT_MS,
} from '../neptun/eventClassifier.js';
import { detectEvents } from '../neptun/eventDetector.js';

/** The post behind the 18 December complaint, as the channel wrote it. */
const OUTLOOK_POST = `За наявною інформацією, ворог підвіз на пускові локації ударні БпЛА різних видів, а саме:
- Шахед/Герань — до 600 од.
- Гербера — до 200 од.

⚠По балістиці ворог має орієнтовно такий ракетний арсенал:
- Іскандер-М — до 40 од.
- KN-23 — до 20 од.

Тому на сьогоднішню ніч ризик застосування балістичного озброєння підвищено до високого рівня.`;

const FORECAST_SENTENCE = 'Тому на сьогоднішню ніч ризик застосування балістичного озброєння підвищено до високого рівня';
const LAUNCH = 'Пуск балістики з Брянщини! Курс на Київ';

const reply = (events, extra = {}) => ({
  stop_reason: 'end_turn',
  // Thinking is on by default on this model: the answer is not content[0].
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ events }) }],
  ...extra,
});

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(params);
        return handler(params, calls.length);
      },
    },
  };
}

const quiet = { info() {}, warn() {}, error() {} };
const make = (handler, opts = {}) => {
  const client = fakeClient(handler);
  return { client, classifier: createEventClassifier({ client, log: quiet, ...opts }) };
};
const kinds = (events) => events.map((e) => e.kind);

describe('the request', () => {
  it('asks Claude Haiku 5.5 for a schema-bound verdict at low effort', async () => {
    const { client, classifier } = make(() => reply([]));
    await classifier.classify(LAUNCH, { channel: '@kpszsu', date: '2026-12-18T13:57:00Z' });

    expect(DEFAULT_CLASSIFY_MODEL).toBe('claude-haiku-5-5');
    expect(client.calls).toHaveLength(1);
    const [params] = client.calls;
    expect(params.model).toBe('claude-haiku-5-5');
    expect(params.output_config.effort).toBe('low');
    expect(params.output_config.format.type).toBe('json_schema');
    const event = params.output_config.format.schema.properties.events.items;
    expect(event.properties.kind.enum).toEqual([...CLASSIFIED_KINDS]);
    // A stand-down and a missile over one city are the keywords' call.
    for (const kind of ['ballistic_over', 'mig31k_over', 'missile_local']) expect(CLASSIFIED_KINDS).not.toContain(kind);
    expect(event.properties.status.enum).toEqual(['happening', 'warning', 'background']);
    expect(event.additionalProperties).toBe(false);
    expect(params.max_tokens).toBeGreaterThanOrEqual(512);
  });

  it('sends nothing this model rejects', async () => {
    const { client, classifier } = make(() => reply([]));
    await classifier.classify(LAUNCH);
    const [params] = client.calls;
    // No server-side fallback exists for this model; sampling knobs and a
    // thinking budget are a 400.
    for (const key of ['fallbacks', 'betas', 'temperature', 'top_p', 'top_k', 'thinking']) {
      expect(key in params).toBe(false);
    }
  });

  it('hands the post over as data, with its channel', async () => {
    const { client, classifier } = make(() => reply([]));
    await classifier.classify(LAUNCH, { channel: '@kpszsu' });
    const [params] = client.calls;
    expect(params.messages).toHaveLength(1);
    expect(params.messages[0].role).toBe('user');
    expect(params.messages[0].content).toContain(LAUNCH);
    expect(params.messages[0].content).toContain('@kpszsu');
    expect(typeof params.system).toBe('string');
  });

  it('uses the model it is configured with', async () => {
    const { client, classifier } = make(() => reply([]), { model: 'claude-sonnet-5-5' });
    await classifier.classify(LAUNCH);
    expect(client.calls[0].model).toBe('claude-sonnet-5-5');
  });
});

describe('the verdict', () => {
  it('turns the 18 December outlook post into one warning', async () => {
    const { classifier } = make(() => reply([
      { kind: 'uav_launch', status: 'background', count: 0, quote: 'ворог підвіз на пускові локації ударні БпЛА різних видів' },
      { kind: 'ballistic_launch', status: 'background', count: 0, quote: 'По балістиці ворог має орієнтовно такий ракетний арсенал' },
      { kind: 'ballistic_threat', status: 'warning', count: 0, quote: FORECAST_SENTENCE },
    ]));
    expect(await classifier.classify(OUTLOOK_POST)).toEqual([
      { kind: 'ballistic_threat', count: null, sentence: FORECAST_SENTENCE },
    ]);
  });

  it('a launch the model calls a warning goes out as a warning, never as a launch', async () => {
    const text = 'Балістика на Київ можлива цієї ночі — будьте уважні';
    expect(kinds(detectEvents(text))).toEqual(['ballistic_launch']);
    const { classifier } = make(() => reply([{ kind: 'ballistic_launch', status: 'warning', count: 0, quote: text }]));
    expect(kinds(await classifier.classify(text))).toEqual(['ballistic_threat']);
  });

  it('a launch that is only possible goes out as that weapon\'s threat', async () => {
    const text = 'Можливі пуски крилатих ракет з Ту-95 цієї доби';
    const { classifier } = make(() => reply([{ kind: 'cruise_launch', status: 'warning', count: 0, quote: text }]));
    expect(kinds(await classifier.classify(text))).toEqual(['cruise_threat']);
    const zircon = 'Циркон на Київ можливий';
    const { classifier: other } = make(() => reply([{ kind: 'zircon_launch', status: 'warning', count: 0, quote: zircon }]));
    expect(kinds(await other.classify(zircon))).toEqual(['zircon_threat']);
  });

  it('a warning about a kind that has no advisory is dropped', async () => {
    const text = 'Пуски Калібрів, кажуть, будуть';
    expect(detectEvents(text)).not.toEqual([]);
    const { classifier } = make(() => reply([{ kind: 'kalibr_launch', status: 'warning', count: 0, quote: text }]));
    expect(await classifier.classify(text)).toEqual([]);
  });

  it('missiles already in flight stay in flight, whatever launch the model calls them', async () => {
    const text = '❗️ 3 групи КР Калібр повз Первомайськ у напрямку Голованівська.';
    expect(detectEvents(text)[0]).toMatchObject({ kind: 'cruise_inbound', track: true });
    for (const kind of ['kalibr_launch', 'cruise_launch', 'cruise_inbound']) {
      const { classifier } = make(() => reply([{ kind, status: 'happening', count: 3, quote: 'групи КР Калібр повз Первомайськ' }]));
      expect(await classifier.classify(text)).toEqual([
        { kind: 'cruise_inbound', count: null, sentence: 'групи КР Калібр повз Первомайськ', track: true },
      ]);
    }
  });

  it('keeps the arrival time the keywords found', async () => {
    const text = 'Ворог виконав перші пуски крилатих ракет Х-101.\nВід 05:40 очікуємо перші КР у нашому повітряному просторі.';
    const { classifier } = make(() => reply([{ kind: 'cruise_launch', status: 'happening', count: 0, quote: 'Ворог виконав перші пуски крилатих ракет Х-101' }]));
    expect((await classifier.classify(text))[0].note).toBe('Від 05:40 очікуємо перші КР у нашому повітряному просторі');
  });

  it('is not asked about a stand-down, and cannot cancel one', async () => {
    const { client, classifier } = make(() => reply([]));
    expect(kinds(await classifier.classify('⚪️ Відбій загрози балістики.'))).toEqual(['ballistic_over']);
    expect(client.calls).toHaveLength(0);
    // In a post it is asked about for another reason, the stand-down still stands.
    expect(kinds(await classifier.classify('Відбій загрози балістики. Зліт МіГ-31К'))).toEqual(['ballistic_over']);
    expect(client.calls).toHaveLength(1);
  });

  it('drops what the model calls background', async () => {
    const text = 'Балістика — головна загроза цієї зими, вважають аналітики';
    expect(detectEvents(text)).not.toEqual([]);
    const { classifier } = make(() => reply([{ kind: 'ballistic_launch', status: 'background', count: 0, quote: text }]));
    expect(await classifier.classify(text)).toEqual([]);
  });

  it('an empty verdict means nothing to announce', async () => {
    const { classifier } = make(() => reply([]));
    expect(await classifier.classify('Балістика — тема сьогоднішнього ефіру')).toEqual([]);
  });

  it('keeps a real launch, with the model\'s quote and count', async () => {
    const text = 'Зафіксовано 3 пуски балістики з Брянщини. Курс на Київ';
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 3, quote: 'Зафіксовано 3 пуски балістики з Брянщини' },
    ]));
    expect(await classifier.classify(text)).toEqual([
      { kind: 'ballistic_launch', count: 3, sentence: 'Зафіксовано 3 пуски балістики з Брянщини' },
    ]);
  });

  it('can keep one of the detector\'s two readings and drop the other', async () => {
    const text = 'Балістика! Зліт МіГ-31К з Саваслейки';
    expect(kinds(detectEvents(text))).toEqual(['ballistic_launch', 'mig31k_takeoff']);
    const { classifier } = make(() => reply([{ kind: 'mig31k_takeoff', status: 'happening', count: 0, quote: 'Зліт МіГ-31К з Саваслейки' }]));
    expect(kinds(await classifier.classify(text))).toEqual(['mig31k_takeoff']);
  });

  it('reports a kind once', async () => {
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Пуск балістики з Брянщини' },
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Курс на Київ' },
    ]));
    expect(kinds(await classifier.classify(LAUNCH))).toEqual(['ballistic_launch']);
  });
});

describe('grounding — the model cannot announce what the post does not say', () => {
  it('does not add a weapon the keywords did not flag, even when the post names it', async () => {
    // The detector read the negation and dropped ballistics; the model must
    // not be able to bring it back.
    const text = 'Пуски ударних БпЛА з Приморсько-Ахтарська. Пусків балістики не зафіксовано.';
    expect(detectEvents(text).map((e) => e.kind)).toEqual(['uav_launch']);
    const { client, classifier } = make(() => reply([
      { kind: 'uav_launch', status: 'happening', count: 0, quote: 'Пуски ударних БпЛА з Приморсько-Ахтарська' },
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Пусків балістики' },
    ]));
    expect(kinds(await classifier.classify(text))).toEqual(['uav_launch']);
    // …and it was the rule that kept it out, not a fallback to keywords.
    expect(client.calls).toHaveLength(1);
    expect(classifier.health().fallbacks).toBe(0);
  });

  it('within a weapon the keywords flagged, the model decides the type: a "threat" can be a launch', async () => {
    const text = 'Загроза балістики! Ракета вийшла з Брянщини, летить на Київ';
    expect(detectEvents(text).map((e) => e.kind)).toEqual(['ballistic_threat']);
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Ракета вийшла з Брянщини, летить на Київ' },
    ]));
    expect(await classifier.classify(text)).toEqual([{ kind: 'ballistic_launch', count: null, sentence: 'Ракета вийшла з Брянщини, летить на Київ' }]);
  });

  it('drops a kind whose subject is nowhere in the post', async () => {
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Пуск балістики з Брянщини' },
      { kind: 'kalibr_launch', status: 'happening', count: 0, quote: 'Пуск балістики з Брянщини' },
    ]));
    expect(kinds(await classifier.classify(LAUNCH))).toEqual(['ballistic_launch']);
  });

  it('quotes the channel, not the model: an invented quote is replaced by the detector\'s sentence', async () => {
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Ракети летять на столицю' },
    ]));
    const [event] = await classifier.classify(LAUNCH);
    expect(event.sentence).toBe(detectEvents(LAUNCH)[0].sentence);
  });

  it('a count that is not in the post is not shown', async () => {
    const { classifier } = make(() => reply([
      { kind: 'ballistic_launch', status: 'happening', count: 7, quote: 'Пуск балістики з Брянщини' },
    ]));
    const [event] = await classifier.classify(LAUNCH);
    expect(event.count).toBeNull();
  });

  it('keeps the count the detector read from a number written out in words', async () => {
    const text = 'Пара МіГ-31К в повітрі';
    expect(detectEvents(text)[0].count).toBe(2);
    const { classifier } = make(() => reply([{ kind: 'mig31k_takeoff', status: 'happening', count: 2, quote: text }]));
    expect((await classifier.classify(text))[0].count).toBe(2);
  });
});

describe('cost — the model is asked only about posts that could become a notification', () => {
  it('does not call for a post the detector found nothing in', async () => {
    const { client, classifier } = make(() => reply([]));
    expect(await classifier.classify('Харків — гучно. Працює ППО')).toEqual([]);
    expect(await classifier.classify('Ворог підвіз на пускові локації ударні БпЛА різних видів')).toEqual([]);
    expect(client.calls).toHaveLength(0);
  });

  it('asks once about a post two channels carry', async () => {
    const { client, classifier } = make(() => reply([{ kind: 'ballistic_launch', status: 'happening', count: 0, quote: 'Пуск балістики з Брянщини' }]));
    const [a, b] = await Promise.all([
      classifier.classify(LAUNCH, { channel: '@kpszsu' }),
      classifier.classify(`  ${LAUNCH}\n`, { channel: '@rozvidkaneba' }),
    ]);
    const c = await classifier.classify(LAUNCH, { channel: '@ukrainian_intelligence' });
    expect(client.calls).toHaveLength(1);
    expect(kinds(a)).toEqual(['ballistic_launch']);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('does not remember a failed answer', async () => {
    const { client, classifier } = make((_, n) => {
      if (n === 1) throw new Error('boom');
      return reply([]);
    });
    expect(kinds(await classifier.classify(LAUNCH))).toEqual(['ballistic_launch']);
    expect(await classifier.classify(LAUNCH)).toEqual([]);
    expect(client.calls).toHaveLength(2);
  });
});

describe('when Claude cannot answer, the keyword detector answers — a launch is never lost', () => {
  const expectFallback = async (classifier, text = LAUNCH) => {
    const events = await classifier.classify(text);
    expect(events).toEqual(detectEvents(text));
    expect(kinds(events)).toContain('ballistic_launch');
  };

  it('without a client it never tries', async () => {
    const classifier = createEventClassifier({ client: null, log: quiet });
    await expectFallback(classifier);
    expect(classifier.health().configured).toBe(false);
  });

  it('API error', async () => {
    const { classifier } = make(() => { throw new Error('500 overloaded'); });
    await expectFallback(classifier);
  });

  it('rate limit', async () => {
    const { classifier } = make(() => { throw Object.assign(new Error('429 rate_limit_error'), { status: 429 }); });
    await expectFallback(classifier);
  });

  it('no answer inside the deadline', async () => {
    expect(DEFAULT_CLASSIFY_TIMEOUT_MS).toBeLessThanOrEqual(5000);
    const { classifier } = make(() => new Promise(() => {}), { timeoutMs: 20 });
    const started = Date.now();
    await expectFallback(classifier);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(classifier.health().lastError).toMatch(/20 ms/);
  });

  it('refusal', async () => {
    // Whatever text came with it, a declined request is not a verdict.
    const { classifier } = make(() => ({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [{ type: 'text', text: '{"events":[]}' }] }));
    await expectFallback(classifier);
  });

  it('answer cut off by the token limit', async () => {
    // Even if what arrived happens to parse, the list may be missing its end.
    const { classifier } = make(() => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"events":[]}' }] }));
    await expectFallback(classifier);
  });

  it('answer that is not JSON', async () => {
    const { classifier } = make(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Це схоже на пуск.' }] }));
    await expectFallback(classifier);
  });

  it('answer with no text at all', async () => {
    const { classifier } = make(() => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }] }));
    await expectFallback(classifier);
  });

  it('answer of the wrong shape', async () => {
    const { classifier } = make(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"verdict":"launch"}' }] }));
    await expectFallback(classifier);
  });

  it('answer with a kind or status the bot does not know', async () => {
    const a = make(() => reply([{ kind: 'nuclear_launch', status: 'happening', count: 0, quote: '' }]));
    await expectFallback(a.classifier);
    const b = make(() => reply([{ kind: 'ballistic_launch', status: 'maybe', count: 0, quote: '' }]));
    await expectFallback(b.classifier);
  });
});

// Some posts the keywords will not announce on their own but cannot rule out:
// a bare «Балістика!» after a forecast sentence. Dropping those unread lost a
// live report; they are what a second reader is for.
describe('a post the keywords are unsure about still gets a reader', () => {
  const UNSURE = 'Ризик повторних атак підвищено. Балістика';
  const launch = { kind: 'ballistic_launch', status: 'happening', count: null, quote: 'Балістика' };

  it('the model is asked, and the launch it confirms is announced', async () => {
    const { client, classifier } = make(() => reply([launch]));
    const events = await classifier.classify(UNSURE);
    expect(kinds(events)).toEqual(['ballistic_launch']);
    expect(client.calls).toHaveLength(1);
    expect('unsure' in events[0]).toBe(false);
  });

  it('nothing is sent when the model calls it background', async () => {
    const { classifier } = make(() => reply([{ ...launch, status: 'background' }]));
    expect(await classifier.classify(UNSURE)).toEqual([]);
  });

  it('nothing is sent when the model cannot answer: keywords alone would not have sent it', async () => {
    const { classifier } = make(() => { throw new Error('529 overloaded'); });
    expect(await classifier.classify(UNSURE)).toEqual([]);
    expect(classifier.health().fallbacks).toBe(1);
  });

  it('nothing is sent with no model at all', async () => {
    const classifier = createEventClassifier({ client: null, log: quiet });
    expect(await classifier.classify(UNSURE)).toEqual([]);
  });

  it('what the keywords are sure of still goes out when the model fails', async () => {
    const { classifier } = make(() => { throw new Error('timeout'); });
    const events = await classifier.classify(OUTLOOK_POST);
    expect(kinds(events)).toEqual(['ballistic_threat']);
    expect(events.some((e) => 'unsure' in e)).toBe(false);
  });
});

describe('a dead API must not add its deadline to every post', () => {
  const failing = (opts = {}) => {
    let t = 1_000_000;
    let ok = false;
    const made = make(() => {
      if (!ok) throw new Error('down');
      return reply([]);
    }, { now: () => t, failureThreshold: 3, cooldownMs: 60_000, ...opts });
    return { ...made, advance: (ms) => { t += ms; }, recover: () => { ok = true; } };
  };
  // Distinct posts: a repeat would be answered from the cache.
  const post = (n) => `Пуск балістики з Брянщини, ціль ${n}`;

  it('stops asking after three failures in a row and answers from keywords', async () => {
    const { client, classifier } = failing();
    for (let n = 1; n <= 3; n++) await classifier.classify(post(n));
    expect(client.calls).toHaveLength(3);
    expect(kinds(await classifier.classify(post(4)))).toEqual(['ballistic_launch']);
    expect(client.calls).toHaveLength(3);
    expect(classifier.health().paused).toBe(true);
  });

  it('tries again once the pause is over', async () => {
    const { client, classifier, advance, recover } = failing();
    for (let n = 1; n <= 3; n++) await classifier.classify(post(n));
    advance(60_001);
    recover();
    expect(await classifier.classify(post(5))).toEqual([]);
    expect(client.calls).toHaveLength(4);
    expect(classifier.health().paused).toBe(false);
  });

  it('a success between failures resets the count', async () => {
    let n = 0;
    const { client, classifier } = make(() => {
      n += 1;
      if (n === 3) return reply([]);
      throw new Error('flaky');
    });
    for (let k = 1; k <= 5; k++) await classifier.classify(post(k));
    expect(client.calls).toHaveLength(5);
    expect(classifier.health().paused).toBe(false);
  });
});

describe('health — /status must show a classifier that has quietly stopped working', () => {
  it('counts calls, failures and what went wrong', async () => {
    let t = 5_000;
    const { classifier } = make((_, n) => {
      if (n === 2) throw new Error('401 invalid x-api-key');
      return reply([]);
    }, { now: () => t });
    expect(classifier.health()).toMatchObject({ configured: true, model: 'claude-haiku-5-5', calls: 0, failures: 0, lastOkAt: 0, lastFailAt: 0 });
    await classifier.classify('Пуск балістики, перший');
    t = 6_000;
    await classifier.classify('Пуск балістики, другий');
    expect(classifier.health()).toMatchObject({ calls: 2, failures: 1, lastOkAt: 5_000, lastFailAt: 6_000, lastError: '401 invalid x-api-key' });
  });
});

describe('configuration from the environment', () => {
  it('is on as soon as there is an API key, with the defaults', () => {
    expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: 'sk-test' })).toEqual({
      apiKey: 'sk-test',
      off: false,
      enabled: true,
      model: 'claude-haiku-5-5',
      timeoutMs: 4000,
    });
  });

  it('is off without a key, and off on request', () => {
    expect(classifierOptionsFromEnv({})).toMatchObject({ enabled: false, off: false });
    expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: '  ' })).toMatchObject({ enabled: false });
    for (const value of ['off', 'OFF', '0', 'false', 'no']) {
      expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: 'sk-test', AI_CLASSIFY: value })).toMatchObject({ enabled: false, off: true });
    }
    expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: 'sk-test', AI_CLASSIFY: 'on' })).toMatchObject({ enabled: true, off: false });
  });

  it('takes the model and the deadline from the environment, ignoring nonsense', () => {
    expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: 'k', AI_CLASSIFY_MODEL: ' claude-sonnet-5-5 ', AI_CLASSIFY_TIMEOUT_MS: '2500' }))
      .toMatchObject({ model: 'claude-sonnet-5-5', timeoutMs: 2500 });
    for (const bad of ['', 'abc', '0', '-5']) {
      expect(classifierOptionsFromEnv({ ANTHROPIC_API_KEY: 'k', AI_CLASSIFY_TIMEOUT_MS: bad }).timeoutMs).toBe(4000);
    }
  });

  it('builds a client that does not retry and shares the deadline', async () => {
    const built = [];
    const client = fakeClient(() => reply([]));
    const classifier = createEventClassifierFromEnv(
      { ANTHROPIC_API_KEY: 'sk-test', AI_CLASSIFY_TIMEOUT_MS: '2500', AI_CLASSIFY_MODEL: 'claude-sonnet-5-5' },
      { makeClient: (opts) => { built.push(opts); return client; }, log: quiet },
    );
    expect(built).toEqual([{ apiKey: 'sk-test', timeoutMs: 2500 }]);
    expect(await classifier.classify(LAUNCH)).toEqual([]);
    expect(client.calls[0].model).toBe('claude-sonnet-5-5');
    expect(classifier.health()).toMatchObject({ configured: true, off: false, model: 'claude-sonnet-5-5' });
  });

  it('builds no client when switched off or without a key, and says which', async () => {
    const makeClient = () => { throw new Error('must not be built'); };
    const off = createEventClassifierFromEnv({ ANTHROPIC_API_KEY: 'sk-test', AI_CLASSIFY: 'off' }, { makeClient, log: quiet });
    expect(off.health()).toMatchObject({ configured: false, off: true });
    expect(kinds(await off.classify(LAUNCH))).toEqual(['ballistic_launch']);
    const noKey = createEventClassifierFromEnv({}, { makeClient, log: quiet });
    expect(noKey.health()).toMatchObject({ configured: false, off: false });
  });
});
