import Anthropic from '@anthropic-ai/sdk';

import { formatPostLines, kyivNow, WHY_WINDOW_MS } from './neptun/whyContext.js';

/**
 * Every AI text the bot sends — «чому тривога», the region "why" and the
 * night digest — goes through one Claude call here. Nothing in alerting
 * depends on this module, and every caller has a factual answer to send when
 * it throws. (The one Claude call that sits in front of a notification — what
 * kind of event a channel post reports — lives in neptun/eventClassifier.js,
 * with its own model, deadline and keyword fallback.)
 *
 * Config (env): ANTHROPIC_API_KEY (required), ANTHROPIC_MODEL (optional).
 */
export const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 4000;
const TIMEOUT_MS = 45_000;

export function aiModel() {
  return process.env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
}

/**
 * Every caller falls back gracefully when the API fails, which is right for
 * the user and terrible for the operator: a key that stopped working, or a
 * model name that 404s, looks exactly like "the AI had nothing to add"
 * forever. /status reads this so the degradation is visible.
 */
const _health = { lastOkAt: 0, lastFailAt: 0, lastError: '', calls: 0, failures: 0 };

export function getAiHealth() {
  return {
    configured: Boolean(process.env.ANTHROPIC_API_KEY),
    model: aiModel(),
    ..._health,
  };
}

function recordOk() {
  _health.calls += 1;
  _health.lastOkAt = Date.now();
}

function recordFailure(err) {
  _health.calls += 1;
  _health.failures += 1;
  _health.lastFailAt = Date.now();
  _health.lastError = String(err?.message ?? err).slice(0, 200);
}

let _client = null;
let _clientKey = null;
function client(apiKey) {
  // Rebuilt only when the key changes (tests, a rotated secret).
  if (!_client || _clientKey !== apiKey) {
    _client = new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: 2 });
    _clientKey = apiKey;
  }
  return _client;
}

function requireKey() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required');
  return apiKey;
}

/**
 * One call path for every prompt, so health tracking can't drift between them.
 * Effort is low: these are short summaries of facts handed over in full, and a
 * Telegram user is waiting on the answer. Server-side fallbacks let a request
 * the model declines be answered by the fallback model within the same call.
 */
async function generate({ system, prompt }) {
  const apiKey = requireKey();
  try {
    const response = await client(apiKey).beta.messages.create({
      model: aiModel(),
      max_tokens: MAX_TOKENS,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      ...(system ? { system } : {}),
      messages: [{ role: 'user', content: prompt }],
    });
    if (response.stop_reason === 'refusal') {
      throw new Error(`Claude declined (${response.stop_details?.category ?? 'refusal'})`);
    }
    const text = (response.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    if (!text) throw new Error(`Claude returned no text (stop_reason: ${response.stop_reason})`);
    recordOk();
    return text;
  } catch (err) {
    recordFailure(err);
    throw err;
  }
}

const WINDOW_MIN = Math.round(WHY_WINDOW_MS / 60_000);

const FORMAT_RULES = `Формат: звичайний текст для Telegram, можна emoji та символ •. Для виділення дозволені ЛИШЕ HTML-теги <b>…</b> та <i>…</i>; жодного markdown (зірочок, підкреслень, заголовків #). Відповідай українською.`;

/**
 * The rules that fix the stale answers: the model is told what time it is,
 * every post carries its time, and it says "no fresh data" rather than reach
 * for something older.
 */
const FRESHNESS_RULES = `Правила свіжості:
- Відповідай про те, що відбувається ЗАРАЗ. Поточний час указано на початку даних.
- Дані радара КОНТУР і тривоги alerts.in.ua — живі. Повідомлення каналів мають час публікації; новіші важливіші за старіші. Якщо пізніше повідомлення скасовує чи уточнює раніше (відбій, «мінус», зміна курсу) — бери пізніше.
- Повідомлення старші за 20 хвилин можуть уже не відповідати ситуації: не подавай їх як поточні, а коли згадуєш — вказуй час.
- Загроза з позначкою «давно без оновлень» — це трек, який КОНТУР давно не оновлював; не називай її активною.
- Не вигадуй. Якщо свіжих даних про причину немає — так і скажи.
- Якщо стан тривоги невідомий або дані про цілі недоступні — так і скажи; не пиши, що тривоги немає чи нічого не летить.
- «Пуски БпЛА» — дрони запущено, але куди вони летять, ще невідомо. «Загроза балістики» — це попередження, а не ракета в повітрі. «Зліт МіГ-31К» — це носій у повітрі, а не ракета. Не пиши, що вони летять на конкретне місце.
- Рядки про пуски БпЛА, загрозу балістики, зліт МіГ-31К і недоступні дані бот додасть під твоєю відповіддю сам: враховуй їх, але не переписуй.`;

function postsBlock(posts, now) {
  const lines = formatPostLines(posts, now);
  return lines.length
    ? `Повідомлення каналів моніторингу за останні ${WINDOW_MIN} хв (від найновіших; час київський):\n${lines.join('\n')}`
    : `Свіжих повідомлень каналів за останні ${WINDOW_MIN} хв немає.`;
}

/** Prompt for the national «чому тривога». Exported for tests. */
export function buildSituationPrompt({ situation, posts = [], now = Date.now() }) {
  return `Зараз ${kyivNow(now)} за Києвом.

Стан за даними радара КОНТУР і alerts.in.ua:
${situation}

${postsBlock(posts, now)}`;
}

export const SITUATION_SYSTEM = `Ти — асистент з моніторингу повітряних тривог в Україні. Користувач у Telegram-чаті запитав «чому тривога». Поясни коротко, з чим пов'язані тривоги зараз.

${FRESHNESS_RULES}

Структура (заголовки розділів — жирним; пропусти розділ, якщо даних для нього немає):
🔴 <b>Під загрозою:</b>
• [область / місто — тип загрози і напрямок, якщо відомо]
⚡ <b>Що летить:</b>
• [дрони, ракети, КАБи, балістика, авіація — звідки й куди]
🕐 <b>Останнє оновлення:</b> [час найновішого повідомлення або «лише дані КОНТУР і alerts.in.ua»]

До 120 слів. ${FORMAT_RULES}`;

/** National «чому тривога»: the live state + fresh dated posts. */
export async function analyzeAlertSituation({ situation, posts = [], now = Date.now() }) {
  return generate({ system: SITUATION_SYSTEM, prompt: buildSituationPrompt({ situation, posts, now }) });
}

/** Prompt for a region-scoped "чому тривога в X". Exported for tests. */
export function buildRegionPrompt({ userQuery, regionName, regionReport, posts = [], now = Date.now() }) {
  return `Зараз ${kyivNow(now)} за Києвом.
Запитання користувача: «${userQuery}»
Регіон запиту: ${regionName}.

Живі дані радара КОНТУР і alerts.in.ua для регіону:
${regionReport}

${postsBlock(posts, now)}`;
}

export const REGION_SYSTEM = `Ти — асистент з моніторингу повітряних тривог в Україні. Користувач у Telegram-чаті питає про тривогу в конкретному регіоні. Дай відповідь саме на його запитання щодо цього регіону:
- Якщо тривога активна — поясни ймовірну причину: які загрози в регіоні чи прямують до нього (тип, звідки, напрямок), спираючись передусім на дані КОНТУР, потім на свіжі повідомлення.
- Якщо тривоги немає — так і скажи; коротко згадай найближчі загрози, лише якщо вони можуть стосуватися регіону.
- Якщо про регіон немає свіжих підтверджених даних — скажи, що точна причина з наявних джерел невідома.

${FRESHNESS_RULES}

До 100 слів; назву регіону й головну загрозу — жирним. ${FORMAT_RULES}`;

/** Region-scoped answer for "чому тривога в <регіон>". */
export async function analyzeRegionQuery({ userQuery, regionName, regionReport, posts = [], now = Date.now() }) {
  return generate({
    system: REGION_SYSTEM,
    prompt: buildRegionPrompt({ userQuery, regionName, regionReport, posts, now }),
  });
}

/**
 * Builds the prompt for the night digest. `factsText` is describeNightFacts()
 * from neptun/nightDigest.js: КОНТУР tallies first, then the channel posts.
 * The rules are the whole point — the posts are terse, slangy and sometimes
 * contradictory, and the model must summarise them, not improve on them.
 */
export function buildNightPrompt({ regionName, factsText }) {
  return `Ти — асистент з моніторингу повітряних загроз в Україні. Склади короткий підсумок ночі для регіону «${regionName}» для Telegram-чату.

Вхідні дані (лише вони; нічого поза ними не існує):

${factsText}

Правила:
- Спирайся ТІЛЬКИ на наведені дані. Не вигадуй цілей, кількостей, часу чи напрямків. Якщо чогось у даних немає — пропусти або напиши «невідомо».
- Кількості цілей з КОНТУР — це треки, не підтверджені цілі; пуски — повідомлення про запуск; кількості з каналів — «за повідомленнями». Так і пиши.
- Повідомлення каналів — це заяви, часто уривчасті («наче мінус», «курс північ»). Узагальнюй їх, не переказуй дослівно; якщо вони суперечать одне одному — скажи, що дані розходяться.
- Час — київський, у форматі ГГ:ХХ.
- Звичайний текст, emoji та • дозволені. Для виділення дозволені ЛИШЕ HTML-теги <b>…</b> та <i>…</i>; жодного markdown (зірочок, підкреслень). До 120 слів.

Формат (заголовок і назви пунктів — жирним, як показано):
🌙 <b>${regionName} — за ніч</b>

• <b>Що летіло:</b> [типи та кількості над регіоном / поблизу, з приблизним часом]
• <b>Пуски та події:</b> [пуски БпЛА з кількістю, зліт авіації, балістика, «Калібри» — з часом]
• <b>Зараз:</b> [одним реченням, що каже останнє повідомлення або КОНТУР]`;
}

/** Night digest from Claude; throws without a key or on API failure. */
export async function analyzeNightDigest({ regionName, factsText }) {
  return generate({ prompt: buildNightPrompt({ regionName, factsText }) });
}
