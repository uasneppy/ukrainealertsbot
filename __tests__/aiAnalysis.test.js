import { SITUATION_SYSTEM, REGION_SYSTEM } from '../aiAnalysis.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class Anthropic {
    constructor(opts) { this.opts = opts; this.beta = { messages: { create } }; }
  },
}));

const {
  analyzeRegionQuery,
  analyzeAlertSituation,
  buildRegionPrompt,
  buildSituationPrompt,
  getAiHealth,
  DEFAULT_MODEL,
} = await import('../aiAnalysis.js');

// 2026-12-15 23:00 Kyiv (UTC+2)
const NOW = Date.parse('2026-12-15T21:00:00Z');
const post = (minAgo, text, channel = '@kpszsu') => ({ channel, text, at: NOW - minAgo * 60_000 });

describe('buildRegionPrompt', () => {
  it('states the current Kyiv time and embeds query, region and NEPTUN report', () => {
    const prompt = buildRegionPrompt({
      userQuery: 'чому тривога в Києві?',
      regionName: 'м. Київ',
      regionReport: '📍 м. Київ\n🔴 Тривога у м. Київ (з 21:05)',
      posts: [post(3, 'БпЛА курсом на Київ'), post(12, 'Пуски КР з Ту-95МС')],
      now: NOW,
    });
    expect(prompt).toContain('Зараз 23:00 за Києвом.');
    expect(prompt).toContain('«чому тривога в Києві?»');
    expect(prompt).toContain('Регіон запиту: м. Київ.');
    expect(prompt).toContain('🔴 Тривога у м. Київ (з 21:05)');
    // every post carries its time and age — the fix for stale answers
    expect(prompt).toContain('22:57 (3 хв тому) @kpszsu: БпЛА курсом на Київ');
    expect(prompt).toContain('22:48 (12 хв тому) @kpszsu: Пуски КР з Ту-95МС');
  });

  it('says plainly when there are no fresh posts instead of using old ones', () => {
    const prompt = buildRegionPrompt({ userQuery: 'q', regionName: 'R', regionReport: 'report', posts: [], now: NOW });
    expect(prompt).toContain('Свіжих повідомлень каналів за останні 45 хв немає.');
  });

  it('caps each post at 400 characters', () => {
    const prompt = buildRegionPrompt({
      userQuery: 'q', regionName: 'R', regionReport: 'r', posts: [post(1, 'x'.repeat(900))], now: NOW,
    });
    const line = prompt.split('\n').find((l) => l.includes('@kpszsu:'));
    expect(line.split('@kpszsu: ')[1].length).toBe(400);
  });
});

describe('buildSituationPrompt', () => {
  it('puts the time, the NEPTUN situation and dated posts together', () => {
    const prompt = buildSituationPrompt({
      situation: 'Тривога в областях (1): Харківська область (з 22:10)',
      posts: [post(5, 'Група ударних БпЛА на Харківщину')],
      now: NOW,
    });
    expect(prompt).toContain('Зараз 23:00 за Києвом.');
    expect(prompt).toContain('Харківська область (з 22:10)');
    expect(prompt).toContain('22:55 (5 хв тому) @kpszsu: Група ударних БпЛА на Харківщину');
  });
});

describe('Claude calls', () => {
  let savedKey;
  let savedModel;

  beforeEach(() => {
    savedKey = process.env.ANTHROPIC_API_KEY;
    savedModel = process.env.ANTHROPIC_MODEL;
    process.env.ANTHROPIC_API_KEY = 'test-key';
    delete process.env.ANTHROPIC_MODEL;
    create.mockReset();
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
    if (savedModel === undefined) delete process.env.ANTHROPIC_MODEL;
    else process.env.ANTHROPIC_MODEL = savedModel;
  });

  it('throws without ANTHROPIC_API_KEY (bot falls back to the NEPTUN report)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(
      analyzeRegionQuery({ userQuery: 'q', regionName: 'R', regionReport: 'report', posts: [] })
    ).rejects.toThrow('ANTHROPIC_API_KEY is required');
    expect(create).not.toHaveBeenCalled();
  });

  it('sends one request with low effort and server-side fallbacks, and returns only text blocks', async () => {
    create.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: '🔴 <b>Харківщина</b>' },
        { type: 'text', text: ' — БпЛА' },
      ],
    });
    const text = await analyzeAlertSituation({ situation: 's', posts: [], now: NOW });
    expect(text).toBe('🔴 <b>Харківщина</b> — БпЛА');
    const params = create.mock.calls[0][0];
    expect(params.model).toBe(DEFAULT_MODEL);
    expect(params.output_config).toEqual({ effort: 'low' });
    expect(params.fallbacks).toBe('default');
    expect(params.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(params.system).toContain('Правила свіжості');
    expect(params).not.toHaveProperty('temperature');
    expect(params).not.toHaveProperty('thinking');
  });

  it('uses ANTHROPIC_MODEL when set', async () => {
    process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
    create.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
    await analyzeAlertSituation({ situation: 's', now: NOW });
    expect(create.mock.calls[0][0].model).toBe('claude-sonnet-5-5');
    expect(getAiHealth().model).toBe('claude-sonnet-5-5');
  });

  it('treats a refusal as a failure, so the caller sends the factual fallback', async () => {
    create.mockResolvedValue({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] });
    const before = getAiHealth().failures;
    await expect(analyzeAlertSituation({ situation: 's', now: NOW })).rejects.toThrow('Claude declined (cyber)');
    expect(getAiHealth().failures).toBe(before + 1);
    expect(getAiHealth().lastError).toContain('declined');
  });

  it('records API errors in health for /status', async () => {
    create.mockRejectedValue(new Error('401 invalid x-api-key'));
    await expect(analyzeAlertSituation({ situation: 's', now: NOW })).rejects.toThrow('401');
    expect(getAiHealth()).toMatchObject({ configured: true, lastError: '401 invalid x-api-key' });
  });
});

describe('what the bot adds under the answer itself', () => {
  it.each([['SITUATION_SYSTEM', SITUATION_SYSTEM], ['REGION_SYSTEM', REGION_SYSTEM]])(
    '%s knows the carrier is no missile and leaves the lines to the bot', (_, system) => {
      expect(system).toContain('«Зліт МіГ-31К» — це носій у повітрі, а не ракета.');
      expect(system).toContain('Рядки про пуски БпЛА, загрозу балістики, зліт МіГ-31К і недоступні дані бот додасть під твоєю відповіддю сам: враховуй їх, але не переписуй.');
    });
});
