/**
 * Operator-facing health summary behind /status.
 *
 * Every degradation in this bot is designed to be invisible to users: a dead
 * AI key reads as "the AI had nothing to add", a dead socket reads as a
 * quiet sky, a wedged render reads as a text answer. That is right for someone
 * sheltering and useless for whoever has to keep the thing running, so the
 * facts are collected in one place.
 */

import { esc, b } from './telegramFormat.js';
import { DEFAULT_REST_STALE_MS as REST_STALE_MS } from './liveState.js';

/** A CDN copy alone is up to ~30 s old; below this the gap is not a clock fault. */
const CLOCK_SKEW_NOTE_MS = 30_000;

/** A trusted channel unheard for this long is worth a look: renamed, or gone from the feed. */
const QUIET_CHANNEL_MS = 24 * 3_600_000;

const ago = (timestamp, now) => {
  if (!timestamp) return 'ніколи';
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds} с тому`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} хв тому`;
  return `${Math.round(seconds / 3600)} год тому`;
};

/**
 * @param {object} facts
 * @param {boolean} facts.streamConnected
 * @param {number}  facts.streamAgeMs
 * @param {boolean} [facts.streamAwaitingSnapshot] reconnected, full snapshot not in yet
 * @param {number|null} [facts.clockSkewMs] our clock minus NEPTUN's (feedClock.js)
 * @param {number|null} [facts.apiDataAgeMs] age of the API snapshot by its serverTime
 * @param {number}  facts.geoAgeMs
 * @param {object}  facts.ai            from getAiHealth()
 * @param {object}  facts.renderQueue   from renderQueueStats()
 * @param {number}  facts.subscriptions subscriptions for the asking chat
 * @param {number}  facts.watchedRegions distinct regions the watcher polls
 * @param {object|null} [facts.eventFeed] from eventWatcher.stats(); null when disabled
 * @param {{ tracks: number, messages: number }} [facts.nightLog]
 * @param {object|null} [facts.extraChannels] channelPoller.stats(): handle → { lastOkAt, lastError }
 * @param {boolean} [facts.commandsOnly] asked in a group where Telegram's privacy
 *   mode hides ordinary messages from the bot
 * @param {number}  [facts.now]
 */
export function formatStatusReport(facts = {}) {
  const now = facts.now ?? Date.now();
  const lines = [`🩺 ${b('Стан бота')}`, ''];

  const streamOk = facts.streamConnected && facts.streamAgeMs < 90_000;
  if (facts.streamAwaitingSnapshot && Number.isFinite(facts.streamAgeMs) && facts.streamAgeMs < 90_000) {
    // Alive, but its state is from before the gap: the bot reads the API until
    // the snapshot arrives. Not an outage, and not to be mistaken for one.
    lines.push('🟠 NEPTUN потік: перепідключено, чекає повного знімка (поки дані з API)');
  } else {
    lines.push(
      `${streamOk ? '🟢' : '🔴'} NEPTUN потік: ${
        Number.isFinite(facts.streamAgeMs)
          ? `дані ${Math.round(facts.streamAgeMs / 1000)} с тому`
          : 'немає зʼєднання'
      }`
    );
  }

  // The map path reads the API on every request, so this is what actually
  // decides whether a reply is possible. The data age is the other half: a
  // cached answer arrives fast, and past REST_STALE_MS the map path stops
  // trusting it (see liveState.js).
  const dataAge = Number.isFinite(facts.apiDataAgeMs) ? facts.apiDataAgeMs : null;
  const apiStale = dataAge != null && dataAge > REST_STALE_MS;
  lines.push(
    `${!facts.apiOk ? '🔴' : apiStale ? '🟠' : '🟢'} NEPTUN API: ${
      facts.apiOk
        ? `відповідає (${facts.apiLatencyMs} мс)${dataAge != null ? `, дані ${Math.round(dataAge / 1000)} с тому` : ''}`
        : `недоступний — ${esc(facts.apiError ?? '?')}`
    }`
  );

  // Ages are corrected by this offset, so nothing breaks — but a clock half a
  // minute out is a fault in the host that only shows here.
  if (Number.isFinite(facts.clockSkewMs) && Math.abs(facts.clockSkewMs) >= CLOCK_SKEW_NOTE_MS) {
    const seconds = Math.round(Math.abs(facts.clockSkewMs) / 1000);
    const span = seconds >= 60 ? `${Math.floor(seconds / 60)} хв${seconds % 60 ? ` ${seconds % 60} с` : ''}` : `${seconds} с`;
    lines.push(
      `🟠 Годинник сервера: ${facts.clockSkewMs > 0 ? 'спішить' : 'відстає'} на ${span} відносно NEPTUN (вік даних рахується з поправкою)`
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
  // geoCacheAgeMs() reports Infinity when any boundary file is missing —
  // "оновлено Infinity год тому" is not a status line.
  lines.push(
    Number.isFinite(facts.geoAgeMs)
      ? `🗺 Кеш меж: оновлено ${ago(now - facts.geoAgeMs, now)}`
      : '🔴 Кеш меж: файли відсутні'
  );
  // The event feed fails the same silent way as everything else: a dead
  // endpoint just means no take-offs are ever announced.
  if (facts.eventFeed === null) {
    lines.push('⚪ Стрічка подій: вимкнено (EVENT_CHANNELS=none)');
  } else if (facts.eventFeed) {
    const feed = facts.eventFeed;
    if (!feed.lastPollAt) {
      lines.push('⚪ Стрічка подій: ще не опитувалась');
    } else if (feed.lastError && feed.lastPollAt > feed.lastOkAt) {
      lines.push(`🔴 Стрічка подій: помилка — ${esc(feed.lastError)}`);
    } else {
      const last = feed.lastEventAt ? `, остання подія ${ago(feed.lastEventAt, now)}` : '';
      lines.push(`🟢 Стрічка подій: опитано ${ago(feed.lastOkAt, now)}, подій: ${feed.announced ?? 0}${last}`);
    }
    // A channel the feed renamed or dropped is indistinguishable from a quiet
    // one: for a while the Air Force channel was ignored exactly this way.
    for (const { channel, lastPostAt } of feed.channels ?? []) {
      const since = lastPostAt || feed.startedAt || now;
      if (now - since >= QUIET_CHANNEL_MS) {
        lines.push(`🟠 ${esc(channel)}: ${lastPostAt ? `останній допис ${ago(lastPostAt, now)}` : `жодного допису за ${ago(feed.startedAt, now).replace(' тому', '')} роботи`}`);
      } else {
        lines.push(`   ${esc(channel)}: ${lastPostAt ? ago(lastPostAt, now) : 'ще не чути'}`);
      }
    }
  }
  if (facts.nightLog) {
    lines.push(`🌙 Нічний журнал: треків ${facts.nightLog.tracks ?? 0}, повідомлень ${facts.nightLog.messages ?? 0}`);
  }
  if (facts.extraChannels && Object.keys(facts.extraChannels).length) {
    // One line per channel: the t.me preview dies per channel, not all at once.
    for (const [handle, s] of Object.entries(facts.extraChannels)) {
      if (s.lastError && !s.lastOkAt) lines.push(`🔴 ${esc(handle)}: ${esc(s.lastError)}`);
      else if (s.lastError) lines.push(`🟠 ${esc(handle)}: останній успіх ${ago(s.lastOkAt, now)} — ${esc(s.lastError)}`);
      else if (s.lastOkAt) lines.push(`🟢 ${esc(handle)}: опитано ${ago(s.lastOkAt, now)}`);
      else lines.push(`⚪ ${esc(handle)}: ще не опитувався`);
    }
  }
  lines.push(`🔔 Підписки цього чату: ${facts.subscriptions ?? 0}`);
  lines.push(`👀 Регіонів під наглядом: ${facts.watchedRegions ?? 0}`);

  return lines.join('\n');
}
