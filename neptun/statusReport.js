/**
 * Operator-facing health summary behind /status.
 *
 * Every degradation in this bot is designed to be invisible to users: a dead
 * AI key reads as "the AI had nothing to add", a source that stands still reads
 * as a quiet sky, a wedged render reads as a text answer. That is right for someone
 * sheltering and useless for whoever has to keep the thing running, so the
 * facts are collected in one place.
 */

import { esc, b } from './telegramFormat.js';

/** Kontur's answers come from a cache; below this the gap is not a clock fault. */
const CLOCK_SKEW_NOTE_MS = 30_000;

/** A trusted channel with no post for this long is worth a look: renamed, or gone. */
const QUIET_CHANNEL_MS = 24 * 3_600_000;

const ago = (timestamp, now) => {
  if (!timestamp) return 'ніколи';
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds} с тому`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} хв тому`;
  return `${Math.round(seconds / 3600)} год тому`;
};

/** One source that answers, or does not: an endpoint of Kontur, or alerts.in.ua. */
function sourceLine(name, s, now) {
  const why = s.lastError ? ` — ${esc(s.lastError)}` : '';
  if (s.missing) {
    return s.lastOkAt
      ? `🔴 ${name}: немає даних, остання відповідь ${ago(s.lastOkAt, now)}${why}`
      : `🔴 ${name}: ще не відповідав${why}`;
  }
  if (s.lastError) return `🟠 ${name}: остання відповідь ${ago(s.lastOkAt, now)}${why}`;
  if (s.slowed) return `🟠 ${name}: опитується рідше після перевищення ліміту, відповідь ${ago(s.lastOkAt, now)}`;
  return `🟢 ${name}: відповідь ${ago(s.lastOkAt, now)}`;
}

/** Six well endpoints are one line: the ones in trouble must not be lost among them. */
function konturLines(stats, now) {
  const all = Object.entries(stats);
  const troubled = all.filter(([, s]) => s.missing || s.lastError || s.slowed);
  if (!troubled.length) {
    const oldest = Math.min(...all.map(([, s]) => s.lastOkAt));
    return [`🟢 КОНТУР: усі ${all.length} джерел відповідають (${ago(oldest, now)})`];
  }
  return troubled.map(([name, s]) => sourceLine(`КОНТУР ${name}`, s, now));
}

/**
 * One line per channel: the t.me preview dies per channel, not all at once. A
 * channel that answers and posts nothing is renamed or gone as far as the bot
 * can tell: the Air Force channel was once ignored exactly this way.
 */
function channelLine(handle, s, eventFeed, now) {
  const name = esc(handle);
  if (s.lastError && !s.lastOkAt) return `🔴 ${name}: ${esc(s.lastError)}`;
  if (s.lastError) return `🟠 ${name}: останній успіх ${ago(s.lastOkAt, now)} — ${esc(s.lastError)}`;
  if (!s.lastOkAt) return `⚪ ${name}: ще не опитувався`;
  const read = `${name}: опитано ${ago(s.lastOkAt, now)}`;
  const heard = eventFeed?.channels?.find((c) => c.channel === handle);
  if (!heard) return `🟢 ${read}`;
  const { lastPostAt } = heard;
  const quiet = now - (lastPostAt || eventFeed.startedAt || now) >= QUIET_CHANNEL_MS;
  if (lastPostAt) return `${quiet ? '🟠' : '🟢'} ${read}, ${quiet ? 'останній ' : ''}допис ${ago(lastPostAt, now)}`;
  return quiet
    ? `🟠 ${read}, жодного допису за ${ago(eventFeed.startedAt, now).replace(' тому', '')} роботи`
    : `🟢 ${read}, ще не чути`;
}

/**
 * @param {object} facts
 * @param {object} [facts.kontur]  liveSnapshot.stats().kontur: endpoint →
 *   { lastOkAt, lastError, missing, slowed }
 * @param {object} [facts.alerts]  liveSnapshot.stats().alerts, the same for alerts.in.ua
 * @param {number|null} [facts.clockSkewMs] our clock minus Kontur's (feedClock.js)
 * @param {object|null} [facts.channels]  the channel feed's stats(): handle →
 *   { lastOkAt, lastError }; null when EVENT_CHANNELS=none
 * @param {object}  facts.ai            from getAiHealth()
 * @param {object}  facts.renderQueue   from renderQueueStats()
 * @param {number}  facts.subscriptions subscriptions for the asking chat
 * @param {number}  facts.watchedRegions distinct regions the watcher polls
 * @param {object} [facts.eventFeed] from eventWatcher.stats()
 * @param {{ tracks: number, messages: number }} [facts.nightLog]
 * @param {boolean} [facts.commandsOnly] asked in a group where Telegram's privacy
 *   mode hides ordinary messages from the bot
 * @param {number}  [facts.now]
 */
export function formatStatusReport(facts = {}) {
  const now = facts.now ?? Date.now();
  const lines = [`🩺 ${b('Стан бота')}`, ''];

  if (facts.kontur) lines.push(...konturLines(facts.kontur, now));
  if (facts.alerts) lines.push(sourceLine('alerts.in.ua', facts.alerts, now));

  // Ages are corrected by this offset, so nothing breaks — but a clock half a
  // minute out is a fault in the host that only shows here.
  if (Number.isFinite(facts.clockSkewMs) && Math.abs(facts.clockSkewMs) >= CLOCK_SKEW_NOTE_MS) {
    const seconds = Math.round(Math.abs(facts.clockSkewMs) / 1000);
    const span = seconds >= 60 ? `${Math.floor(seconds / 60)} хв${seconds % 60 ? ` ${seconds % 60} с` : ''}` : `${seconds} с`;
    lines.push(
      `🟠 Годинник сервера: ${facts.clockSkewMs > 0 ? 'спішить' : 'відстає'} на ${span} відносно КОНТУР (вік даних рахується з поправкою)`
    );
  }

  const ai = facts.ai ?? {};
  if (!ai.configured) {
    lines.push('⚪ AI-аналіз: вимкнено (немає ANTHROPIC_API_KEY)');
  } else if (ai.failures && !ai.lastOkAt) {
    // Every call has failed: the fallback text hides this from users entirely.
    lines.push(`🔴 AI-аналіз: усі запити з помилкою (${ai.failures}) — ${esc(ai.lastError)}`);
  } else if (ai.lastFailAt > ai.lastOkAt) {
    lines.push(`🟠 AI-аналіз: остання помилка ${ago(ai.lastFailAt, now)} — ${esc(ai.lastError)}`);
  } else if (ai.lastOkAt) {
    lines.push(`🟢 AI-аналіз: працює (востаннє ${ago(ai.lastOkAt, now)})`);
  } else {
    lines.push('⚪ AI-аналіз: ще не викликався');
  }

  // The classifier in front of event notifications falls back to keywords
  // without a sound, so a dead one looks like a working bot that has merely
  // gone back to its old mistakes.
  const cls = facts.classifier;
  if (cls) {
    const name = 'AI-класифікація подій';
    const keywords = 'тип визначають ключові слова';
    if (!cls.configured) {
      lines.push(`⚪ ${name}: вимкнено (${cls.off ? 'AI_CLASSIFY=off' : 'немає ANTHROPIC_API_KEY'}) — ${keywords}`);
    } else if (cls.paused) {
      lines.push(`🔴 ${name}: пауза після помилок поспіль, ${keywords} — ${esc(cls.lastError)}`);
    } else if (cls.failures && !cls.lastOkAt) {
      lines.push(`🔴 ${name}: усі запити з помилкою (${cls.failures}), ${keywords} — ${esc(cls.lastError)}`);
    } else if (cls.lastFailAt > cls.lastOkAt) {
      lines.push(`🟠 ${name}: остання помилка ${ago(cls.lastFailAt, now)} — ${esc(cls.lastError)}`);
    } else if (cls.lastOkAt) {
      lines.push(
        `🟢 ${name}: ${esc(cls.model)}, запитів ${cls.calls ?? 0}, без відповіді ${cls.failures ?? 0} (востаннє ${ago(cls.lastOkAt, now)})`
      );
    } else {
      lines.push(`⚪ ${name}: ще не викликалась (${esc(cls.model)})`);
    }
  }

  // «Що летить» simply goes unanswered then, and nothing else says why.
  if (facts.commandsOnly) {
    lines.push('🟠 У цій групі бачу лише команди: щоб відповідав на «що летить» чи «київ», зробіть бота адміністратором або вимкніть privacy mode у @BotFather');
  }

  const q = facts.renderQueue ?? {};
  lines.push(`🖼 Рендер: ${q.active ?? 0}/${q.limit ?? '?'} активних, у черзі ${q.queued ?? 0}`);
  // The event feed fails the same silent way as everything else: a dead
  // source just means no take-offs are ever announced.
  if (facts.eventFeed) {
    const feed = facts.eventFeed;
    if (!feed.lastPollAt) {
      lines.push('⚪ Стрічка подій: ще не опитувалась');
    } else if (feed.lastError && feed.lastPollAt > feed.lastOkAt) {
      lines.push(`🔴 Стрічка подій: помилка — ${esc(feed.lastError)}`);
    } else {
      const last = feed.lastEventAt ? `, остання подія ${ago(feed.lastEventAt, now)}` : '';
      lines.push(`🟢 Стрічка подій: опитано ${ago(feed.lastOkAt, now)}, подій: ${feed.announced ?? 0}${last}`);
    }
  }
  if (facts.channels === null) {
    lines.push('⚪ Канали: вимкнено (EVENT_CHANNELS=none)');
  } else {
    for (const [handle, s] of Object.entries(facts.channels ?? {})) {
      lines.push(channelLine(handle, s, facts.eventFeed, now));
    }
  }
  if (facts.nightLog) {
    lines.push(`🌙 Нічний журнал: треків ${facts.nightLog.tracks ?? 0}, повідомлень ${facts.nightLog.messages ?? 0}`);
  }
  lines.push(`🔔 Підписки цього чату: ${facts.subscriptions ?? 0}`);
  lines.push(`👀 Регіонів під наглядом: ${facts.watchedRegions ?? 0}`);

  return lines.join('\n');
}
