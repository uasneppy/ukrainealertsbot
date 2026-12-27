import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import TelegramBot from 'node-telegram-bot-api';
import dotenv from 'dotenv';

import { fetchLatestChannelMessages, formatChannelMessages, fetchChannelFeed } from './channelMessages.js';
import { analyzeAlertSituation, analyzeRegionQuery, analyzeNightDigest, getAiHealth } from './aiAnalysis.js';
import {
  WHY_WINDOW_MS,
  selectPosts,
  describeNationalSituation,
  postsFingerprint,
  formatWhyFallback,
} from './neptun/whyContext.js';
import { resolveRegion, regionFromCacheKey } from './neptun/regionResolver.js';
import { routeMessage } from './neptun/messageRouter.js';
import {
  mapKeyboard,
  settingsKeyboard,
  decodeCallback,
  CALLBACK_REFRESH,
  CALLBACK_SUBSCRIBE,
  CALLBACK_UNSUBSCRIBE,
  CALLBACK_TOGGLE,
  CALLBACK_NIGHT,
  CALLBACK_MODE,
} from './neptun/keyboards.js';
import { buildRegionStatus, formatRegionReport, fmtKyivTime } from './neptun/regionContext.js';
import { buildEtaBoard, formatEtaBoard, postsForRegion } from './neptun/etaBoard.js';
import { getOrLaunchBrowser, closeBrowser } from './neptun/browser.js';
import { renderNeptunMap, buildNationalReport, renderQueueStats } from './neptun/mapRenderer.js';
import { describeDataTime } from './neptun/mapScene.js';
import { activeLines } from './neptun/activeFacts.js';
import { createLiveSnapshot } from './sources/liveSnapshot.js';
import { createChannelFeed, chooseChannels, DEFAULT_CHANNELS } from './sources/channelFeed.js';
import { createAttackRuntime, watchesBallistics } from './neptun/attackRuntime.js';
import { loadAttackState, getAttackState, recordAttackState, flushAttackState } from './neptun/attackState.js';
import { createMessageEditor } from './neptun/messageEditor.js';
import { getGeoData } from './neptun/fetchGeo.js';
import {
  loadSubscriptions,
  flushSubscriptions,
  subscribe,
  unsubscribe,
  listSubscriptions,
  subscribedRegions,
  subscriptionsByChat,
  migrateChat,
  getSubscriptionsFile,
  MAX_PER_CHAT,
} from './neptun/subscriptions.js';
import { formatStatusReport } from './neptun/statusReport.js';
import { createAlertWatcher } from './neptun/alertWatcher.js';
import { createRegionNotifier } from './neptun/regionNotifier.js';
import { createLiveMessages, liveMessagesEnabled, trackSent } from './neptun/liveMessages.js';
import { createRecorder } from './neptun/recorder.js';
import {
  isSuperseded,
  formatCatchUp,
  createCatchUpGate,
  eventPriority,
  alertRoute,
  threatRoute,
} from './neptun/notifyPolicy.js';

// Category routing lives with the rest of the notification policy (the replay
// tool needs it without starting a bot); re-exported for the tests here.
export { alertRoute, threatRoute, eventPriority };
import { createEventWatcher } from './neptun/eventWatcher.js';
import { createEventFanout } from './neptun/eventFanout.js';
import { loadEventState, recordEventState, flushEventState, getEventState } from './neptun/eventState.js';
import { createEventClassifierFromEnv } from './neptun/eventClassifier.js';
import { createNightLog } from './neptun/nightLog.js';
import { mentionedRegions } from './neptun/regionMentions.js';
import {
  buildNightFacts,
  formatNightLine,
  describeNightFacts,
  formatNightFallback,
  nightFactsFingerprint,
} from './neptun/nightDigest.js';
import { HTML, esc, b, i, sanitizeAiHtml } from './neptun/telegramFormat.js';
import {
  NOTIFY_CATEGORIES,
  loadChatSettings,
  getChatSettings,
  toggleChatSetting,
  flushChatSettings,
  formatSettingsMessage,
  getChatThread,
  setChatThread,
  migrateChatSettings,
  CHAT_MODES,
  getChatMode,
  setChatMode,
} from './neptun/chatSettings.js';
import { createAdminGate, isGroupChat } from './neptun/adminGate.js';
import { replyingTo, addressedTo, isWelcomeMoment, formatWelcome } from './neptun/groupReplies.js';
import { createChatNotifier } from './neptun/chatNotifier.js';
import {
  loadAlertState,
  recordAlertState,
  flushAlertState,
  getAlertState,
} from './neptun/alertState.js';
import { createSender, PRIORITY, GROUP_COMMANDS_PER_WINDOW } from './telegramSender.js';
import { parseQuietHours, isQuietHour } from './neptun/quietHours.js';
import { createTargetDedupe } from './neptun/targetDedupe.js';
import { createTargetPresence } from './neptun/targetPresence.js';
import { createFrameCache } from './neptun/frameCache.js';

dotenv.config();

/**
 * The two keys, with the blanks a pasted value brings taken off. Without one the
 * bot still starts; that source is missing, which is never read as «nothing
 * there».
 */
export function readSourceKeys(env = process.env) {
  const konturKey = String(env.KONTUR_API_KEY ?? '').trim();
  const alertsToken = String(env.ALERTS_IN_UA_TOKEN ?? '').trim();
  const unset = [!konturKey && 'KONTUR_API_KEY', !alertsToken && 'ALERTS_IN_UA_TOKEN'].filter(Boolean);
  return { konturKey, alertsToken, unset };
}

const token = process.env.BOT_TOKEN;
const isTestEnv = process.env.NODE_ENV === 'test';
if (!token && !isTestEnv) throw new Error('BOT_TOKEN is required');

export const CHANNEL_MESSAGE_LIMIT = 20;

export async function handleChannelMessageRequest({
  botInstance,
  chatId,
  limit = CHANNEL_MESSAGE_LIMIT,
  fetchMessages = fetchLatestChannelMessages,
  formatMessages = formatChannelMessages,
} = {}) {
  if (!botInstance || typeof botInstance.sendMessage !== 'function') {
    throw new Error('A Telegram bot instance with sendMessage is required');
  }

  if (typeof chatId === 'undefined' || chatId === null) {
    throw new Error('A valid chatId is required');
  }

  const messages = await fetchMessages({ limit });
  const formatted = formatMessages(messages);
  await botInstance.sendMessage(chatId, formatted, { ...HTML, disable_web_page_preview: true });
}

// Every outbound message is Telegram HTML (see neptun/telegramFormat.js);
// these are the send options that go with that.
const htmlOpts = (extra = {}) => ({ ...HTML, disable_web_page_preview: true, ...extra });

// ── Live data — shared by /map, тривога and the watchers ──────────────────────

// One snapshot for everybody: maps, reports, «чому тривога», the watchers, the
// attack and /status. Kontur and alerts.in.ua are polled on their own clocks
// (see sources/liveSnapshot.js), so a question never causes a request to them
// and every answer says the same thing at the same moment.
const sourceKeys = readSourceKeys(process.env);
const liveSnapshot = createLiveSnapshot({
  konturKey: sourceKeys.konturKey,
  alertsToken: sourceKeys.alertsToken,
  getGeo: getGeoData,
});

// ── Night log ─────────────────────────────────────────────────────────────────
// The sources keep no history, so "what flew over Kyiv tonight" is answered
// from what the bot remembered on the way past: every track it saw (on each
// change and from every map request) and every channel post the watchers
// fetched. Loaded and flushed inside the live-bot block; recording is a
// no-op-cheap in-memory write, so it is wired into the shared data path here.
const nightLog = createNightLog({ mentions: mentionedRegions });

/** Channels whose posts count as nationwide event sources for the digest. */
let eventChannelNames = DEFAULT_CHANNELS;

/** What the night log keeps of a snapshot: the targets, and the launches. */
export function recordNight(log, snap) {
  log.recordThreats(snap.threats);
  log.recordFacts(snap.facts);
}

async function getMapData() {
  const data = await liveSnapshot.get();
  recordNight(nightLog, data);
  return data;
}

/** When a snapshot's data was true and what it lacks — for the map's clock and captions. */
export const dataStamp = (snap) => ({ dataAt: snap?.dataAt, dataAgeMs: snap?.dataAgeMs, missing: snap?.missing, facts: snap?.facts });
const dataTimeOf = (snap) => describeDataTime({ ...dataStamp(snap), now: Date.now() });

async function nightFactsFor(region, geo) {
  return buildNightFacts({ region, log: nightLog, geo: geo ?? (await getGeoData()), eventChannels: new Set(eventChannelNames) });
}

// Every snapshot the watcher reads is also what targetPresence goes by when the
// sender asks whether a queued warning's targets are gone.
const targetPresence = createTargetPresence();
const watcherSnapshot = targetPresence.watching({ get: () => liveSnapshot.getOrNull() });

const jsonCompare = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));

/**
 * Stable fingerprint of the data that ends up on a rendered map and its
 * caption. Two calls with the same threats + alerts + facts produce the same
 * hash, so a cached image may be reused ONLY while the underlying data is
 * truly unchanged.
 */
export function dataFingerprint({ threats = [], alerts = {}, missing = [], facts = [], dataAgeMs } = {}) {
  // The picture also says when its data is late and what it lacks, so that is
  // part of what "the same picture" means: a frame drawn without the warning is
  // not reused once the same data has gone late. The data time itself is not in
  // the key — it moves with every poll, and unchanged data drawn a few seconds
  // ago is still the same picture.
  const note = describeDataTime({ dataAt: Number.isFinite(dataAgeMs) ? 0 : null, dataAgeMs });
  const stable = {
    t: [...threats].sort((a, b) => String(a?.id).localeCompare(String(b?.id))),
    a: {
      raions: [...(alerts.raions ?? [])].sort(jsonCompare),
      oblasts: [...(alerts.oblasts ?? [])].sort(jsonCompare),
      cities: [...(alerts.cities ?? [])].sort(jsonCompare),
      unknown: Boolean(alerts.unknown),
    },
    m: [...missing].sort(),
    f: [...facts].sort((a, b) => String(a?.id).localeCompare(String(b?.id))),
    ...(note.lag ? { n: note.lag } : {}),
  };
  return createHash('sha1').update(JSON.stringify(stable)).digest('hex');
}

// ── Live map rendering ────────────────────────────────────────────────────────
// The map is ALWAYS rendered from the current data. A rendered frame is reused
// only while the fingerprint of the live data still matches (nothing changed),
// and even then no longer than MAP_REUSE_MS — spam protection that can never
// serve an outdated picture.
const MAP_REUSE_MS = 15_000;

// The frame is keyed on a fingerprint of the data, so a picture is only ever
// reused while nothing has moved. See neptun/frameCache.js for why coalescing
// on "a render is running" (without checking the data) served stale maps.
const mapFrames = createFrameCache({
  render: ({ threats, alerts, geo, stamp }) => renderNeptunMap({ threats, alerts, geo, ...stamp }),
  reuseMs: MAP_REUSE_MS,
});

async function getLiveMap() {
  const [snap, geo] = await Promise.all([getMapData(), getGeoData()]);
  const { threats, alerts } = snap;
  const fp = dataFingerprint(snap);
  return mapFrames.get(fp, { threats, alerts, geo, stamp: dataStamp(snap) });
}

// ── «чому тривога» — live state + only fresh, dated posts ────────────────────
// The answer used to come from the last 20 undated @kpszsu posts, which after
// a quiet hour are last evening's — and were reported as the current reason.
// Now the model gets the time, the live alerts and threats, and only posts
// from the last WHY_WINDOW_MS with their times (see neptun/whyContext.js).
// The answer is reused only while those inputs are unchanged.

const ANALYSIS_TTL_MS = 120_000;
let analysisCache = { text: null, fp: null, takenAt: 0 };
let analysisInFlight = null; // { fp, promise }

/**
 * Fresh posts for a «чому» answer. The night log already holds what the event
 * watcher read; when it has nothing from the Air Force in the window (channels
 * off, or a fresh boot) @kpszsu is read directly and its dated posts go into
 * the log too.
 */
async function gatherWhyPosts(region = null, now = Date.now()) {
  let pool = nightLog.messagesSince(now - WHY_WINDOW_MS);
  if (!pool.some((p) => /kpszsu/i.test(p.channel))) {
    try {
      nightLog.recordMessages(await fetchChannelFeed('kpszsu'));
      pool = nightLog.messagesSince(now - WHY_WINDOW_MS);
    } catch (err) {
      console.warn('[why] @kpszsu feed unavailable:', err?.message ?? err);
    }
  }
  return selectPosts({ posts: pool, region, now });
}

export async function getWhyInputs({ getData = getMapData, getPosts = gatherWhyPosts } = {}) {
  const now = Date.now();
  const [snap, posts] = await Promise.all([getData(), getPosts(null, now)]);
  const { threats, alerts } = snap;
  // The whole snapshot: picking fields is how one gets left out unnoticed.
  return { threats, alerts, posts, now, data: dataTimeOf(snap), situation: describeNationalSituation({ ...snap, now }) };
}

/**
 * The model's answer with the launches, the alerts and the unavailable lists
 * under it. It is told not to write them, and may leave out what is on.
 */
export function withActiveLines(text, data) {
  const lines = activeLines(data?.active, { esc, b, i });
  return lines.length ? `${text}\n\n${lines.join('\n')}` : text;
}

async function getLiveAnalysis() {
  const { posts, now, situation, data } = await getWhyInputs();
  const fp = createHash('sha1').update(situation + '\n' + postsFingerprint(posts)).digest('hex');
  const cached = analysisCache;
  if (cached.text && cached.fp === fp && Date.now() - cached.takenAt < ANALYSIS_TTL_MS) {
    return cached.text;
  }
  // Join an in-flight call only when it is analysing the same inputs — the
  // same rule frameCache enforces for renders. Joining on "a call is running"
  // alone would hand a caller holding fresher data the older answer.
  if (analysisInFlight?.fp === fp) return analysisInFlight.promise;
  const promise = (async () => {
    try {
      const text = withActiveLines(sanitizeAiHtml(await analyzeAlertSituation({ situation, posts, now })), data);
      analysisCache = { text, fp, takenAt: Date.now() };
      return text;
    } finally {
      if (analysisInFlight?.fp === fp) analysisInFlight = null;
    }
  })();
  analysisInFlight = { fp, promise };
  return promise;
}

/** The same facts without the model: the summary, then the fresh posts. */
async function buildWhyFallbackText() {
  const { threats, alerts, posts, now, data } = await getWhyInputs();
  return `${formatWhyFallback({ liveHtml: buildNationalReport({ threats, alerts, data }), posts, now })}\n\n${i('⚠️ AI-аналіз тимчасово недоступний — вище живі дані КОНТУР і свіжі повідомлення.')}`;
}

// ── Region-scoped queries ─────────────────────────────────────────────────────
// "тривога в києві" → zoomed map of the region; "чому тривога в києві" →
// AI analysis scoped to the region and the user's exact question.

// Region replies follow the same rule as the country map: data is fetched
// fresh every time, cached renders/answers are reused only while the data
// fingerprint is unchanged.
const REGION_MAP_REUSE_MS = 15_000;
const REGION_WHY_TTL_MS = 90_000;
const regionMapCache = new Map(); // cacheKey → { buffer, caption, fp, takenAt }
const regionWhyCache = new Map(); // cacheKey → { text, fp, takenAt }

function pruneCache(map, maxEntries = 40) {
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

/**
 * Writes to an insertion-ordered cache, refreshing the key's position first.
 * Map.set on an existing key keeps its original slot, so without the delete
 * the most-requested region is evicted on the same schedule as a cold one.
 */
function setCacheEntry(map, key, value, maxEntries = 40) {
  map.delete(key);
  map.set(key, value);
  pruneCache(map, maxEntries);
}

function regionMarkup(chatId, region) {
  const subscribed = listSubscriptions(chatId).some((s) => s.cacheKey === region.cacheKey);
  return mapKeyboard({ cacheKey: region.cacheKey, subscribed, night: true });
}

/**
 * Renders a region frame, reusing the cached one while the data fingerprint is
 * unchanged. Shared by the message path (sendRegionMap) and the 🔄 refresh
 * button, so both get the same fingerprint-gated reuse.
 */
async function renderRegionFrame(region, { threats, alerts, geo, fp, stamp }) {
  // The night summary is part of the caption, so it is part of the key: a
  // new track over the region must refresh the line even if the live map is
  // unchanged.
  const night = await nightFactsFor(region, geo);
  const captionExtra = formatNightLine(night);
  fp = `${fp}:${nightFactsFingerprint(night)}`;
  const cached = regionMapCache.get(region.cacheKey);
  if (cached && cached.fp === fp && Date.now() - cached.takenAt < REGION_MAP_REUSE_MS) {
    return { buffer: cached.buffer, caption: cached.caption };
  }
  const { buffer, caption } = await renderNeptunMap({ threats, alerts, geo, focus: region, captionExtra, ...stamp });
  setCacheEntry(regionMapCache, region.cacheKey, { buffer, caption, fp, takenAt: Date.now() });
  return { buffer, caption };
}

async function sendRegionMap(botInstance, chatId, region) {
  botInstance.sendChatAction(chatId, 'upload_photo').catch(() => {});
  const [snap, geo] = await Promise.all([getMapData(), getGeoData()]);
  const { threats, alerts } = snap;
  const fp = dataFingerprint(snap);
  try {
    const { buffer, caption } = await renderRegionFrame(region, { threats, alerts, geo, fp, stamp: dataStamp(snap) });
    await botInstance.sendPhoto(chatId, buffer, {
      caption: caption ?? undefined,
      ...HTML,
      reply_markup: regionMarkup(chatId, region),
    });
  } catch (error) {
    // Chromium died, the render timed out, the queue is wedged — the answer is
    // still known, it just can't be drawn. Sending "не вдалося" here throws away
    // facts we are holding: alert state, what's in the region, distances,
    // headings. A text report is a degraded answer; an apology is no answer.
    console.error('Region render failed, sending text report:', error?.message ?? error);
    const status = buildRegionStatus({ region, threats, alerts, geo });
    const nightLine = formatNightLine(await nightFactsFor(region, geo));
    await botInstance.sendMessage(
      chatId,
      `${formatRegionReport(status, { html: true, data: dataTimeOf(snap) })}\n\n${nightLine}\n\n${i('🗺 Мапу зараз не вдалося побудувати.')}`,
      htmlOpts({ reply_markup: regionMarkup(chatId, region) })
    );
  }
}

// ── «Що летить» / «підліт київ» ───────────────────────────────────────────────

const ETA_FAILED = 'Не вдалося отримати дані про цілі. Це не означає, що їх немає — орієнтуйтеся на офіційну тривогу.';

/** The chat's own regions are answered first; more than a few is a wall of text. */
const ETA_OWN_REGIONS = 3;

/**
 * Text, not a picture: it is asked mid-raid, and a render takes seconds that a
 * ballistic missile does not leave.
 * @param {Array} [posts]  what the channels last reported (eventWatcher.recent())
 */
async function sendEta(botInstance, chatId, region, posts = []) {
  botInstance.sendChatAction(chatId, 'typing').catch(() => {});
  const [snap, geo] = await Promise.all([
    getMapData(),
    // Boundaries only place oblasts; a city, or the whole country, does without.
    getGeoData().catch((err) => {
      console.error('[eta] boundaries unavailable:', err?.message ?? err);
      return {};
    }),
  ]);
  const own = region
    ? []
    : (subscriptionsByChat().find((c) => c.chatId === String(chatId))?.regions ?? []).filter((r) => r.kind !== 'country');
  const board = buildEtaBoard({
    threats: snap.threats,
    geo,
    now: Date.now() - (snap.skewMs ?? 0),
    region,
    own: own.slice(0, ETA_OWN_REGIONS),
  });
  const alertLine = region
    ? formatSubscribeStatus(buildRegionStatus({ region, threats: snap.threats, alerts: snap.alerts, geo }))
    : '';
  const text = formatEtaBoard(board, { alertLine, data: dataTimeOf(snap), recent: postsForRegion(posts, region) });
  await botInstance.sendMessage(chatId, text, htmlOpts());
}

// ── Night digest ──────────────────────────────────────────────────────────────
// Claude reads the night's posts for the region — the phrasing a regex can't
// ("наче мінус", "далі на центр"). The answer is reused only while nothing
// new came in (fingerprint of the facts), and without a key or on failure the
// deterministic fallback still answers with the numbers and the latest posts.
const NIGHT_DIGEST_TTL_MS = 3 * 60_000;
const nightDigestCache = new Map(); // cacheKey → { text, fp, takenAt }

async function buildNightDigestText(region) {
  const facts = await nightFactsFor(region);
  const fp = nightFactsFingerprint(facts);
  const cached = nightDigestCache.get(region.cacheKey);
  if (cached && cached.fp === fp && Date.now() - cached.takenAt < NIGHT_DIGEST_TTL_MS) return cached.text;

  let text;
  try {
    const digest = await analyzeNightDigest({ regionName: region.name, factsText: describeNightFacts(facts) });
    text = `${sanitizeAiHtml(digest)}\n\n${i('🛰 За даними КОНТУР і повідомленнями каналів')} · 🗺 /map ${esc(region.name)}`;
  } catch (error) {
    // No key, or the AI call failed: the facts are still in hand — say them plainly.
    console.error('Night digest analysis failed, sending facts:', error?.message ?? error);
    text = formatNightFallback(facts);
  }
  setCacheEntry(nightDigestCache, region.cacheKey, { text, fp, takenAt: Date.now() });
  return text;
}

async function sendNightDigest(botInstance, chatId, region) {
  botInstance.sendChatAction(chatId, 'typing').catch(() => {});
  const text = await buildNightDigestText(region);
  await botInstance.sendMessage(chatId, text, htmlOpts({ reply_markup: regionMarkup(chatId, region) }));
}

async function sendRegionWhy(botInstance, chatId, region, userQuery) {
  botInstance.sendChatAction(chatId, 'typing').catch(() => {});
  const now = Date.now();
  const [snap, geo, posts] = await Promise.all([
    getMapData(),
    getGeoData(),
    gatherWhyPosts(region, now),
  ]);
  const { threats, alerts } = snap;
  const data = dataTimeOf(snap);
  const fp =
    dataFingerprint(snap) +
    ':' +
    createHash('sha1').update(postsFingerprint(posts)).digest('hex');
  const cached = regionWhyCache.get(region.cacheKey);
  if (cached && cached.fp === fp && Date.now() - cached.takenAt < REGION_WHY_TTL_MS) {
    await botInstance.sendMessage(chatId, cached.text, htmlOpts());
    return;
  }
  const status = buildRegionStatus({ region, threats, alerts, geo });
  let text;
  try {
    text = withActiveLines(sanitizeAiHtml(await analyzeRegionQuery({
      userQuery,
      regionName: region.name,
      regionReport: formatRegionReport(status, { data }),
      posts,
      now,
    })), data);
  } catch (error) {
    // No ANTHROPIC_API_KEY or an API error — the live report and the fresh
    // posts still answer the question factually.
    console.error('Region AI analysis failed, sending the live report:', error?.message ?? error);
    text = `${formatWhyFallback({ liveHtml: formatRegionReport(status, { html: true, data }), posts, now })}\n\n${i('⚠️ AI-аналіз тимчасово недоступний — вище живі дані КОНТУР і свіжі повідомлення.')}`;
  }
  setCacheEntry(regionWhyCache, region.cacheKey, { text, fp, takenAt: Date.now() });
  await botInstance.sendMessage(chatId, text, htmlOpts());
}

// ── Flood control ─────────────────────────────────────────────────────────────
// Reusing a rendered frame bounds render cost, but every triggering message
// still produces a *send*. Passive triggers fire on any message containing
// "тривога", so during a raid an active group is one photo per message and a
// fast route to Telegram's 429s.
//
// The window is per (chat, reply kind) rather than per chat: a generic
// "тривога" must not silently swallow a deliberate "чому тривога в києві"
// seconds later — different questions deserve answers, it's the repetition
// that needs damping. Explicit commands (/map) are exempt: silently swallowing
// a command reads as a broken bot.

export const CHAT_COOLDOWN_MS = 20_000;
/** Refresh-button damping — shorter than the message cooldown: a tap is a
 * deliberate request, it just must not become a render per tap. */
export const CALLBACK_REFRESH_COOLDOWN_MS = 5_000;
const lastReplyAt = new Map(); // "chatId:kind" → epoch ms

export function isOnCooldown(key, now = Date.now(), cooldownMs = CHAT_COOLDOWN_MS) {
  const last = lastReplyAt.get(key) ?? 0;
  if (now - last < cooldownMs) return true;
  setCacheEntry(lastReplyAt, key, now, 500);
  return false;
}

/**
 * Releases a consumed cooldown slot. The slot is taken before the reply is
 * attempted, so when the attempt ends in an apology instead of an answer the
 * user's retry seconds later must not be silently swallowed — the cooldown
 * exists to damp repetition of answers, not repetition of failures.
 */
export function clearCooldown(key) {
  lastReplyAt.delete(key);
}

// ── Subscription replies ──────────────────────────────────────────────────────
// Text builders kept separate from the handlers so they can be unit-tested.

/**
 * Kontur's terms forbid passing its data off as official and give the official
 * alert priority. It also happens to be true: this bot reads open sources, and a
 * push that arrives late or wrong must not be what anyone waits for instead of
 * the siren.
 */
export const OFFICIAL_ALERTS_NOTE =
  'Цілі — КОНТУР (kontur.systems), тривоги — alerts.in.ua. Це неофіційне зведення відкритих джерел: орієнтуйтесь на сирени та офіційний застосунок „Повітряна тривога“.';

/** /start and /help: what to type, what to subscribe to, and what this is not. */
export function formatHelp() {
  return [
    `🗺 ${b('Карта повітряних загроз')}`,
    '',
    b('Напиши в чат:'),
    `  • ${b('тривога')} — мапа загроз України`,
    `  • ${b('київ')} або ${b('тривога харків')} — мапа регіону`,
    `  • ${b('що летить')} — ракети в повітрі й час до міст`,
    `  • ${b('підліт київ')} — що летить на місто і за скільки буде`,
    `  • ${b('чому тривога')} — що пишуть канали моніторингу`,
    `  • ${b('що за ніч київ')} — підсумок ночі`,
    '',
    b('Команди:'),
    `  • /map ${esc('<регіон>')} — мапа`,
    `  • /eta ${esc('<місто>')} — підліт ракет`,
    `  • /subscribe ${esc('<регіон>')} — тривога й відбій (жовтий і червоний рівні), цілі поблизу`,
    '  • /settings — що саме надсилати',
    `  • /night ${esc('<регіон>')} — підсумок ночі`,
    '  • /status — стан бота',
    '',
    i(OFFICIAL_ALERTS_NOTE),
  ].join('\n');
}

/**
 * One line on where the region stands right now, for the reply to /subscribe.
 * Without it a chat that subscribes mid-alert hears nothing until the відбій,
 * and a відбій for an alert it never heard of reads like a mistake.
 * Empty when there's no fresh data — better nothing than a stale "спокійно".
 */
export function formatSubscribeStatus(status) {
  if (!status) return '';
  // Sirens that cannot be read are not a quiet sky.
  if (status.alertUnknown) return '⚪ Стан тривоги невідомий.';
  if (!status.alertActive) return '🟢 Зараз тривоги немає.';
  const since = fmtKyivTime(status.alertSince);
  const known = status.alertLevelKnown !== false;
  const emoji = known && status.alertLevel === 'red' ? '🔴' : known && status.alertLevel === 'yellow' ? '🟡' : '🚨';
  const where = status.alertScope === 'raions' ? 'в окремих районах області' : 'у регіоні';
  return `${emoji} ${b(`Зараз ${where} тривога${since ? ` з ${since}` : ''}.`)}`;
}

/**
 * What is in the air over the region at the moment of subscribing. The
 * watcher takes a new subscription's first look silently — it can't tell a
 * target that just appeared from one that was there all along — so this line
 * is the only way a chat that subscribes mid-raid learns of it. Counts
 * objects, not markers: «Група БпЛА (5+)» is five.
 */
export function formatSubscribeTargets(status) {
  if (!status) return '';
  const count = (list) => (list ?? []).reduce((n, t) => n + (t?.count ?? 1), 0);
  const parts = [];
  // A target's point can be where it is heading, which is not being there.
  const inRegion = count((status.threatsIn ?? []).filter((t) => !t?.destination));
  const aimed = count((status.threatsIn ?? []).filter((t) => t?.destination));
  const near = count(status.threatsNear);
  if (inRegion) parts.push(`у регіоні ${inRegion}`);
  if (aimed) parts.push(`курсом на регіон ${aimed}`);
  if (near) parts.push(`поблизу ${near}`);
  if (!parts.length) return '';
  return `⚠️ За даними моніторингу цілей зараз: ${parts.join(', ')}. ${i('Мапа: /map')}`;
}

export function formatSubscribeReply(result, query, statusLine = '', targetsLine = '') {
  if (result.ok && result.region.kind === 'country') {
    return [
      `✅ ${b('Підписано на сповіщення:')} ${b(result.region.name)}`,
      '',
      'Надсилатиму лише загальнодержавні загрози: зліт стратегічної авіації, МіГ-31К, пуски крилатих ракет і «Калібрів», балістику, пуски БпЛА.',
      `Тривог і цілей конкретного міста не надсилатиму — для них додай своє: ${b('/subscribe київ')}`,
      '',
      `⚙️ Що саме надсилати: /settings`,
      '',
      i(OFFICIAL_ALERTS_NOTE),
    ].join('\n');
  }
  if (result.ok) {
    return [
      `✅ ${b('Підписано на сповіщення:')} ${b(result.region.name)}`,
      ...(statusLine ? [statusLine] : []),
      ...(targetsLine ? [targetsLine] : []),
      '',
      'Надсилатиму тривогу та відбій (зокрема зміну жовтого й червоного рівнів), цілі поблизу та загальнодержавні загрози (балістика, МіГ-31К, авіація, «Калібри», пуски БпЛА).',
      '',
      `⚙️ Що саме надсилати: /settings`,
      '',
      i(OFFICIAL_ALERTS_NOTE),
    ].join('\n');
  }
  switch (result.reason) {
    case 'duplicate':
      return `ℹ️ Підписка на ${b(result.region.name)} вже активна.`;
    case 'limit':
      return `⚠️ Досягнуто ліміт підписок (${MAX_PER_CHAT}). Спочатку відпишись від зайвого: /unsubscribe`;
    default:
      // The query is the user's own text — escaped, never trusted as markup.
      return `❓ Не вдалося розпізнати регіон «${esc(query)}».\n${i('Спробуй: /subscribe київ, /subscribe харківщина або /subscribe україна')}`;
  }
}

export function formatSubscriptionList(subs) {
  if (!subs.length) {
    return `Підписок немає.\n${i('Додати: /subscribe <регіон>, напр. /subscribe київщина')}`;
  }
  const lines = subs.map((sub) => `  • ${esc(sub.name)}`);
  return [
    `🔔 ${b(`Активні підписки (${subs.length})`)}`,
    ...lines,
    '',
    `${i('Відписатися:')} /unsubscribe &lt;регіон&gt; або /unsubscribe all`,
    `${i('Що надсилати:')} /settings`,
  ].join('\n');
}

/**
 * Parses a comma list env var for channels/types. Unset or empty → default
 * (docker compose passes "" for an unset variable, which must not disable
 * anything); "none"/"off" → disabled (empty list); otherwise the list.
 */
export function parseListEnv(raw, fallback) {
  const value = String(raw ?? '').trim();
  if (!value) return fallback;
  if (/^(none|off)$/i.test(value)) return [];
  return value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Brings the live side up. The map needs a browser and the boundary files;
 * the warnings must not wait for either. With everything in one `try`, a
 * Chromium that would not start (or boundary files that could not be read at
 * boot) left the bot answering commands and never warning anyone: the polling
 * and the watchers were simply never started.
 *
 * The order that matters is kept: saved state before the first look at the
 * world, that look before the previous run's queue is replayed, and only then
 * the watchers. The watcher asks for the boundaries again on every check, so
 * a failed download here costs one check, not the night.
 */
export async function startLiveServices({
  warmBrowser, startPolling, loadGeo, loadState, firstTick, restoreOutbox, startWatchers, warmUp,
  log = console.error,
}) {
  const attempt = (label, fn) => Promise.resolve().then(fn).then(
    () => true,
    (err) => { log(`[startup] ${label}:`, err?.message ?? err); return false; },
  );
  // Not awaited: a browser that hangs while starting holds up nothing but the
  // map warm-up, and every map request launches it again on demand.
  attempt('Browser did not start (maps retry on demand)', warmBrowser)
    .then((ok) => (ok ? attempt('Warm-up failed', warmUp) : null));
  await attempt('Polling did not start', startPolling);
  await Promise.all([
    attempt('Boundaries not loaded (the watcher retries on every check)', loadGeo),
    attempt('Saved state not loaded', loadState),
  ]);
  await attempt('First watcher tick failed', firstTick);
  await attempt('Outbox not restored', restoreOutbox);
  await attempt('Watchers did not start', startWatchers);
}

// ── Bot ───────────────────────────────────────────────────────────────────────

// `!isTestEnv` matters: tests import the helpers above, and a real BOT_TOKEN in
// a local .env would otherwise start long-polling (and a browser) mid-suite.
if (token && !isTestEnv) {
  const bot = new TelegramBot(token, { polling: true });

  for (const name of sourceKeys.unset) {
    console.warn(`[startup] ${name} is not set: that source is missing until it is`);
  }
  if ((process.env.EXTRA_CHANNELS ?? '').trim()) {
    console.warn('[startup] EXTRA_CHANNELS is no longer read: list the channels in EVENT_CHANNELS');
  }

  // Pre-warm on startup: browser, geo cache, polling, first render.
  // Warm-ups only prime the browser/AI path — every user request still reads
  // the latest data and re-renders whenever that data has changed.
  // ── Alert watcher ───────────────────────────────────────────────────────────
  // Only ever reasons about data it can trust: a null snapshot is what stops a
  // silent source from being read as "відбій" for every subscriber.
  // Fan-out goes through a paced queue: one alert can mean a message to every
  // subscribed chat at once, and a burst past Telegram's ~30/s ceiling comes
  // back as 429s — dropping exactly the messages nobody knows to ask for again.
  // Each chat has its own lane: a 429 or a slow chat holds only that chat, and
  // within a free moment the most urgent message across all chats goes first
  // (a missile over the city before a launch count somewhere else).
  // One message per attack, kept current by silent edits (LIVE_MESSAGES=on).
  // Off unless asked for; when off nothing below exists and warnings stay as
  // they were sent. Edits wait whenever anything is queued: an edit never
  // spends a second a new warning needs.
  let notificationSender = null;
  // Built once the saved state has been read (see loadState), before the first
  // look at the world and the previous run's queue.
  let attack = null;
  // One editor for the live messages and the attack: Telegram's limit is per bot.
  const editor = createMessageEditor({
    edit: ({ chatId, messageId, text }) => bot.editMessageText(text, htmlOpts({ chat_id: chatId, message_id: messageId })),
  });
  // Edits keep out of the way of warnings that could go now, and only of those.
  const busy = () => notificationSender?.hasReady() ?? false;
  const liveMessages = liveMessagesEnabled(process.env.LIVE_MESSAGES)
    ? createLiveMessages({ editor, busy })
    : null;

  /** A chat with no subscription left is told nothing more about the attack. */
  const forgetIfUnsubscribed = (chatId) => {
    if (!listSubscriptions(chatId).length) attack?.messages.forget(chatId);
  };

  let liveFlushTimer = null;
  notificationSender = createSender({
    send: (chatId, text, extra) => bot.sendMessage(chatId, text, htmlOpts(extra ?? {})),
    onSent: (sent, message) => {
      attack?.messages.onSent(sent, message);
      if (liveMessages) trackSent(liveMessages, sent, message);
    },
    // A chat that blocked or deleted the bot would otherwise be retried on
    // every alert forever.
    onDeadChat: (chatId) => {
      const { removed } = unsubscribe(chatId);
      if (removed) console.log(`[alert-watcher] dropped ${removed} subscription(s) for ${chatId}`);
      liveMessages?.forget(chatId);
      attack?.messages.forget(chatId);
    },
    // A group upgraded to a supergroup changed its id, not its mind: the
    // subscriptions follow it instead of being dropped as a dead chat.
    onMigrate: (oldChatId, newChatId) => {
      const moved = migrateChat(oldChatId, newChatId);
      migrateChatSettings(oldChatId, newChatId);
      attack?.messages.move(oldChatId, newChatId);
      console.log(`[alert-watcher] chat ${oldChatId} → ${newChatId}, moved ${moved} subscription(s)`);
    },
    // The forum topic the chat subscribed from was deleted: post to the chat
    // itself from now on rather than not at all.
    onThreadGone: (chatId) => setChatThread(chatId, null),
    onChange: () => scheduleOutboxWrite(),
    // A queue is a delay. Asked just before a message goes out and when the
    // previous run's backlog is restored: «тривога» after the відбій was
    // confirmed, or a target that every source has lost, is withheld.
    validate: (item) => !isSuperseded(item, {
      alertState: (cacheKey) => getAlertState()[cacheKey] ?? null,
      targetsGone: (ids, when) => targetPresence.gone(ids, when),
      attackStep: attack?.attackStep,
    }),
  });

  // What is still queued survives a deploy: written a moment after each
  // change, re-queued on boot if it's recent. A redeploy mid-fan-out would
  // otherwise silently skip the rest of the chats.
  const outboxFile = process.env.OUTBOX_FILE
    || path.join(path.dirname(getSubscriptionsFile()), 'outbox.json');
  let outboxTimer = null;
  let outboxChain = Promise.resolve();
  const writeOutbox = () => {
    const body = JSON.stringify(notificationSender.snapshot());
    outboxChain = outboxChain
      .then(() => fs.writeFile(outboxFile, body, 'utf8'))
      .catch((err) => console.error('[outbox] write failed:', err?.message ?? err));
    return outboxChain;
  };
  function scheduleOutboxWrite() {
    if (outboxTimer) return;
    outboxTimer = setTimeout(() => {
      outboxTimer = null;
      writeOutbox();
    }, 2_000);
    outboxTimer.unref?.();
  }

  // Filled in by the pre-warm below, before the watcher starts ticking. Holds
  // what subscribers were last told, so a restart mid-raid doesn't swallow the
  // transition that happened while the process was down.
  const persistedAlertState = {};

  // Live per-target alerts tuning. Unset OR empty → watcher defaults (empty is
  // important: `docker compose` sets `${LIVE_ALERT_TYPES:-}` to "" when unset,
  // and that must not silently disable the feature). Explicit "none"/"off"
  // disables it; a comma list overrides the type set.
  const liveAlertTypes = parseListEnv(process.env.LIVE_ALERT_TYPES, undefined);
  // `Number(x) || undefined` would turn an explicit 0 into "unset" — and 0 is a
  // meaningful value for these knobs (CONFIRM_OFF_MS=0 = announce відбій at
  // once). Empty/absent/garbage → undefined → the watcher's default.
  const numEnv = (name) => {
    const raw = (process.env[name] ?? '').trim();
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const liveAlertKm = numEnv('LIVE_ALERT_KM');
  const watcherIntervalMs = numEnv('WATCHER_INTERVAL_MS');
  // How long an all-clear must hold before it's announced (flap guard). Lower =
  // faster "відбій", at the cost of a bigger chance of a premature one.
  const confirmOffMs = numEnv('CONFIRM_OFF_MS');
  // How long further KAB messages for an oblast are held back after one went
  // out (counted and named in the next one). 0 = every KAB, as before.
  const kabOblastQuietMs = numEnv('KAB_OBLAST_QUIET_MS');
  // A live target still queued after this long is no longer news ("наближається"
  // two minutes late is worse than nothing) and is dropped instead of sent.
  // 0 = never drop.
  // Unset → by type (a ballistic warning ages in a minute, a cruise missile's
  // in three); a number applies to every type.
  const targetTtlMs = numEnv('TARGET_TTL_MS');
  // Kyiv hours in which drone-launch counts arrive without sound, for chats
  // that keep «Тихо вночі» on. QUIET_HOURS=off disables it.
  const quietHours = parseQuietHours(process.env.QUIET_HOURS);
  const targetDedupe = createTargetDedupe();

  // Recipient-side options: the forum topic the chat subscribed from, and
  // silence at night for news that can wait.
  const sendExtra = (chatId, { quietAtNight = false } = {}) => {
    const extra = {};
    const thread = getChatThread(chatId);
    if (thread) extra.message_thread_id = thread;
    if (quietAtNight && getChatSettings(chatId).nightSilent !== false && isQuietHour(Date.now(), quietHours)) {
      extra.disable_notification = true;
    }
    return extra;
  };

  // Every unprompted message passes through here: the chat's category settings
  // decide whether it wants this kind of warning, and a per-chat window keeps
  // the same warning from arriving twice by two routes.
  const chatNotifier = createChatNotifier({
    sendTo: (chatId, text, opts = {}) => notificationSender.sendTo(chatId, text, {
      priority: opts.priority ?? PRIORITY.alert,
      urgency: opts.urgency ?? null,
      ttlMs: opts.ttlMs ?? null,
      meta: opts.meta ?? null,
      extra: sendExtra(chatId, opts),
    }),
    getSettings: getChatSettings,
    onUndelivered: (info) => {
      sendCatchUp(info).catch((err) => console.error('[catch-up] failed:', err?.message ?? err));
    },
  });

  // A warning that expired in the queue or failed to send is not repeated —
  // its words describe a minute that has passed. The chat gets where its
  // region stands now, once, and only if something is still going on.
  const catchUpGate = createCatchUpGate();
  async function sendCatchUp({ chatId, context }) {
    const region = context?.region;
    if (!region?.cacheKey) return;
    if (!listSubscriptions(chatId).some((sub) => sub.cacheKey === region.cacheKey)) return;
    if (!catchUpGate.allow(chatId, region.cacheKey)) return;
    // No fresh data, nothing true to say (the data-gap notice covers that).
    const snapshot = await watcherSnapshot.get();
    if (!snapshot) return;
    const geo = await getGeoData();
    const status = buildRegionStatus({ region, threats: snapshot.threats, alerts: snapshot.alerts, geo });
    const count = (list) => (list ?? []).reduce((n, t) => n + (t?.count ?? 1), 0);
    const text = formatCatchUp({
      region,
      statusLine: formatSubscribeStatus(status),
      inRegion: count((status.threatsIn ?? []).filter((t) => !t.destination)),
      aimed: count((status.threatsIn ?? []).filter((t) => t.destination)),
      near: count(status.threatsNear),
      alertActive: status.alertActive,
    });
    if (!text) return;
    // Straight to the sender: a catch-up that fails is not caught up again.
    notificationSender.sendTo(chatId, text, { priority: PRIORITY.alert, extra: sendExtra(chatId) });
  }

  // Watcher events → per-chat messages (modes, opt-in drones, data notices).
  const notifyRegionEvent = createRegionNotifier({
    chatNotifier,
    targetDedupe,
    getMode: getChatMode,
    routes: { alertRoute, threatRoute },
    ...(targetTtlMs !== undefined ? { targetTtlMs } : {}),
  });

  // When the previous process was last known alive (its final heartbeat). The
  // remembered alert state is trusted if the outage was short, however long
  // ago the region's last transition was. Read before this process's first
  // beat overwrites it.
  const heartbeatFile = process.env.HEARTBEAT_FILE
    || path.join(path.dirname(getSubscriptionsFile()), 'heartbeat');
  let lastAliveAt = null;
  try {
    const value = Number(readFileSync(heartbeatFile, 'utf8').trim());
    if (Number.isFinite(value) && value > 0) lastAliveAt = value;
  } catch {
    // First boot, or no heartbeat yet: fall back to the state's own times.
  }

  // RECORD_FILE: write down what the watcher is shown and the channel posts,
  // to replay the night later (scripts/replay.js). Off when unset.
  const recordFile = (process.env.RECORD_FILE ?? '').trim();
  const recorder = recordFile
    ? createRecorder({
      file: recordFile,
      ...(numEnv('RECORD_MAX_BYTES') !== undefined ? { maxBytes: numEnv('RECORD_MAX_BYTES') } : {}),
    })
    : null;
  if (recorder) console.log(`[recorder] recording to ${recordFile}`);

  const alertWatcher = createAlertWatcher({
    initialStates: persistedAlertState,
    lastAliveAt,
    onStateChange: recordAlertState,
    ...(watcherIntervalMs !== undefined ? { intervalMs: watcherIntervalMs } : {}),
    ...(confirmOffMs !== undefined ? { confirmOffMs } : {}),
    // null when nothing trustworthy is available, so the tick skips.
    getSnapshot: recorder
      ? () => watcherSnapshot.get().then((snapshot) => recorder.snapshot(snapshot))
      : () => watcherSnapshot.get(),
    getGeo: getGeoData,
    ...(liveAlertTypes ? { liveAlertTypes } : {}),
    ...(liveAlertKm !== undefined ? { liveAlertKm } : {}),
    ...(kabOblastQuietMs !== undefined ? { kabOblastQuietMs } : {}),
    // The all-clear waits this long while targets are still in or near the
    // region; drones, ballistics and the data-gap notice have their own knobs.
    ...(numEnv('CONFIRM_OFF_THREAT_MS') !== undefined ? { confirmOffThreatMs: numEnv('CONFIRM_OFF_THREAT_MS') } : {}),
    ...(numEnv('BALLISTIC_ALERT_KM') !== undefined ? { ballisticKm: numEnv('BALLISTIC_ALERT_KM') } : {}),
    ...(numEnv('BALLISTIC_NO_COURSE_KM') !== undefined ? { ballisticNoCourseKm: numEnv('BALLISTIC_NO_COURSE_KM') } : {}),
    ...(numEnv('DRONE_ALERT_KM') !== undefined ? { droneKm: numEnv('DRONE_ALERT_KM') } : {}),
    ...(numEnv('DRONE_QUIET_MS') !== undefined ? { droneQuietMs: numEnv('DRONE_QUIET_MS') } : {}),
    ...(numEnv('DATA_LOST_MS') !== undefined ? { dataLostMs: numEnv('DATA_LOST_MS') } : {}),
    // Re-linking a track that came back under a new id is off unless asked
    // for: a wrong link silences a new missile.
    trackLinking: /^(1|on|true|yes)$/i.test(String(process.env.TRACK_LINKING ?? '').trim()),
    // Where each announced target is now, once a tick, for the live messages.
    ...(liveMessages ? {
      onLive: (tick) => {
        liveMessages.update(tick).catch((err) => console.error('[live] update failed:', err?.message ?? err));
      },
    } : {}),
    // Enqueue and return: the tick must not sit waiting on a fan-out that is
    // paced over seconds, or ticks would overlap during a nationwide alert.
    notify: notifyRegionEvent,
  });

  // ── Nationwide events (strategic aviation, MiG-31K, Kalibr, drone launches) ──
  // Read from monitoring channels and Kontur's facts; announced once per kind
  // to every chat with a subscription that hasn't muted the category. The same
  // fetch feeds the night log, so it polls even with no subscribers: a chat
  // asking «що за ніч» needs the posts whether or not anyone subscribed.
  // EVENT_CHANNELS=none reads no channel; Kontur's launches, alerts and MiG-31K
  // are still announced, and the attack still runs.
  // What kind of event a post announces is read by Claude when a key is set;
  // the keyword detector stays in front (it decides which posts are worth a
  // request at all) and behind (it answers whenever Claude is slow, down, or
  // rate-limited), so a launch is never lost to the API.
  const eventClassifier = createEventClassifierFromEnv(process.env);
  {
    const c = eventClassifier.health();
    console.log(c.configured
      ? `[event-classifier] on: ${c.model}`
      : `[event-classifier] off (${c.off ? 'AI_CLASSIFY=off' : 'no ANTHROPIC_API_KEY'}) — keywords decide alone`);
  }
  const listedChannels = parseListEnv(process.env.EVENT_CHANNELS, undefined);
  // The feed logs the names it has to ignore, so the watcher is given the
  // chosen handles and does not log them again.
  const channelFeed = listedChannels?.length === 0 ? null : createChannelFeed({ channels: listedChannels });
  const channels = channelFeed ? chooseChannels(listedChannels).channels : null;
  if (channels) eventChannelNames = channels;

  const eventWatcher = createEventWatcher({
    fetchMessages: channelFeed ? () => channelFeed.fetchAll() : async () => [],
    ...(channels ? { channels } : {}),
    getSnapshot: () => watcherSnapshot.get(),
    detect: (text, meta) => eventClassifier.classify(text, meta),
    onMessages: (list) => {
      recorder?.posts(list);
      nightLog.recordMessages(list);
    },
    // A ballistic post joins the attack message instead of going out alone.
    // Not waited for: the channels are not held up by a slow edit.
    onBallistic: (post) => {
      attack?.hear(post).catch((err) => console.error('[attack] post failed:', err?.message ?? err));
    },
    ballisticRunning: () => attack?.attack.running() ?? false,
    ...(numEnv('EVENT_POLL_MS') !== undefined ? { intervalMs: numEnv('EVENT_POLL_MS') } : {}),
    ...(numEnv('EVENT_COOLDOWN_MS') !== undefined ? { cooldownMs: numEnv('EVENT_COOLDOWN_MS') } : {}),
    ...(numEnv('EVENT_UAV_COOLDOWN_MS') !== undefined ? { uavCooldownMs: numEnv('EVENT_UAV_COOLDOWN_MS') } : {}),
    // What was read and told before a restart, so a launch posted while the
    // bot was down is announced and nothing is said twice.
    initialState: getEventState,
    onState: recordEventState,
    // Nationwide to everyone, a missile over one region to its chats.
    notify: createEventFanout({
      chatNotifier,
      subscriptions: subscriptionsByChat,
      getMode: getChatMode,
      getSettings: getChatSettings,
    }),
  });

  // ── The ballistic attack ─────────────────────────────────────────────────────
  // One message per chat, kept up to date (neptun/attackMessages.js). It does
  // not depend on LIVE_MESSAGES.
  const buildAttack = () => createAttackRuntime({
    initialState: getAttackState(),
    record: recordAttackState,
    getSnapshot: () => watcherSnapshot.get(),
    getGeo: getGeoData,
    subscriptions: subscriptionsByChat,
    getSettings: getChatSettings,
    send: (chatId, text, opts) => notificationSender.sendTo(chatId, text, opts),
    sendExtra: (chatId) => sendExtra(chatId),
    editor,
    busy,
    watchTargets: watchesBallistics(liveAlertTypes),
    ...(numEnv('BALLISTIC_WAVE_GAP_MS') !== undefined ? { gapMs: numEnv('BALLISTIC_WAVE_GAP_MS') } : {}),
  });

  // Re-queues what the previous process left unsent. Only recent messages:
  // an alert from an hour ago would read as news.
  const outboxMaxAgeMs = numEnv('OUTBOX_MAX_AGE_MS') ?? 10 * 60_000;
  async function restoreOutbox() {
    try {
      const list = JSON.parse(await fs.readFile(outboxFile, 'utf8'));
      const cutoff = Date.now() - outboxMaxAgeMs;
      const recent = (Array.isArray(list) ? list : []).filter((e) => Number(e?.createdAt) >= cutoff);
      const count = notificationSender.restore(recent);
      if (count) console.log(`[outbox] re-queued ${count} message(s) left from the previous run`);
    } catch (err) {
      if (err?.code !== 'ENOENT') console.error('[outbox] could not read:', err?.message ?? err);
    }
  }

  // Settings changes in a group are an admin's call — see neptun/adminGate.js.
  const adminGate = createAdminGate({
    getChatMember: (chatId, userId) => bot.getChatMember(chatId, userId),
  });

  startLiveServices({
    warmBrowser: () => getOrLaunchBrowser(),
    startPolling: () => liveSnapshot.start(),
    loadGeo: () => getGeoData(),
    loadState: async () => {
      const attackState = loadAttackState();
      try {
        const [, alertState] = await Promise.all([
          loadSubscriptions(),
          loadAlertState(),
          // eventWatcher reads it at its first poll.
          loadEventState(),
          loadChatSettings(),
          nightLog.load(),
        ]);
        // Object.assign so the watcher's captured reference sees it — the
        // watcher is constructed before this async pre-warm finishes.
        Object.assign(persistedAlertState, alertState);
      } finally {
        // With or without what was saved: an attack that is not built warns
        // nobody.
        await attackState;
        attack = buildAttack();
      }
    },
    // One look at the world before the previous run's queue is replayed, so
    // what it meant to say can be checked against what is true now. It waits
    // for the first answers of the sources.
    firstTick: async () => {
      await liveSnapshot.get().catch(() => {});
      await alertWatcher.tick();
    },
    restoreOutbox: () => restoreOutbox(),
    startWatchers: () => {
      alertWatcher.start();
      attack?.start();
      // Endings held back while the queue was busy, and edits a flood wait
      // postponed, go out on this beat rather than on the next change.
      if (liveMessages) {
        liveFlushTimer = setInterval(() => {
          liveMessages.flush().catch((err) => console.error('[live] flush failed:', err?.message ?? err));
        }, 5_000);
        liveFlushTimer.unref();
      }
      // React the moment a source says something new, instead of only on the
      // periodic poll. wake() coalesces bursts.
      liveSnapshot.onChange(({ endpoint }) => {
        alertWatcher.wake();
        attack?.messages.check().catch((err) => console.error('[attack] check failed:', err?.message ?? err));
        if (endpoint === 'ballistic-alerts' || endpoint === 'drone-launches') {
          eventWatcher.tickFacts().catch((err) => console.error('[events] facts failed:', err?.message ?? err));
        }
        liveSnapshot.getOrNull()
          .then((snap) => {
            if (!snap) return;
            recordNight(nightLog, snap);
          })
          .catch((err) => console.error('[night-log] failed:', err?.message ?? err));
      });
      eventWatcher.start();
      // Seed now rather than one poll interval from now, so the first real
      // event after boot is caught that much sooner.
      eventWatcher.tick().catch((err) => console.error('[startup] Event seed failed:', err?.message ?? err));
    },
    warmUp: () => {
      getLiveMap().catch((err) =>
        console.error('[startup] Map warm-up failed:', err?.message ?? err)
      );
      getLiveAnalysis().catch((err) =>
        console.error('[startup] Analysis warm-up failed:', err?.message ?? err)
      );
    },
  });

  // Who we are: our name, to tell our commands from another bot's, and whether
  // Telegram shows us ordinary messages in groups (privacy mode). Neither is
  // worth waiting for at start-up.
  let me = null;
  const learnMe = async () => {
    me ??= await bot.getMe();
    return me;
  };
  learnMe()
    .then(({ can_read_all_group_messages: readsAll }) => {
      if (!readsAll) {
        console.log('[telegram] privacy mode is on: in groups only commands reach the bot, unless it is an admin there');
      }
    })
    .catch((err) => console.error('[telegram] getMe failed:', err?.message ?? err));

  /** True where people's ordinary messages do not reach us. Not knowing is not "true". */
  async function seesOnlyCommands(chat) {
    if (!isGroupChat(chat)) return false;
    try {
      const self = await learnMe();
      if (self.can_read_all_group_messages) return false;
      const { status } = await bot.getChatMember(chat.id, self.id);
      return status !== 'administrator'; // privacy mode does not apply to an admin
    } catch {
      return false;
    }
  }

  /** Answers go under the question, in its topic. */
  const answering = (msg) => replyingTo(bot, msg);
  const onCommand = (pattern, handler) => bot.onText(pattern, (msg, match) => {
    if (!addressedTo(msg.text, me?.username)) return undefined;
    // Someone tapping /map over and over must not leave the group without its
    // warnings: the last few messages of the minute are not for answers.
    if (!notificationSender.takeRoom(msg.chat.id, GROUP_COMMANDS_PER_WINDOW)) {
      console.warn(`[telegram] ${msg.chat.id}: too many answers this minute, a command was not answered`);
      return undefined;
    }
    return handler(msg, match);
  });

  // ── Added to a group ───────────────────────────────────────────────────────
  // Silence after being added reads as a broken bot, and nothing is sent until
  // someone knows to subscribe.
  bot.on('my_chat_member', async (update) => {
    if (!isWelcomeMoment(update)) return;
    const chatId = update.chat.id;
    // Added back, or a group that became a supergroup: it knows us already.
    if (listSubscriptions(chatId).length) return;
    try {
      const canReadAll = !(await seesOnlyCommands(update.chat));
      await notificationSender.sendTo(chatId, formatWelcome({ canReadAll, note: OFFICIAL_ALERTS_NOTE }), { priority: PRIORITY.event });
    } catch (error) {
      console.error('Failed to send welcome:', error?.message ?? error);
    }
  });

  bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    // A group upgraded to a supergroup: Telegram's service message names the
    // new id. Move the chat's subscriptions now, before the next alert finds
    // the old id dead.
    if (msg.migrate_to_chat_id) {
      const moved = migrateChat(chatId, msg.migrate_to_chat_id);
      migrateChatSettings(chatId, msg.migrate_to_chat_id);
      attack?.messages.move(chatId, msg.migrate_to_chat_id);
      if (moved) console.log(`[subscriptions] chat ${chatId} → ${msg.migrate_to_chat_id}, moved ${moved}`);
      return;
    }
    const { kind, region: focusRegion, cooldownKey } = routeMessage(msg.text);

    // Ordinary chatter never consumes a cooldown slot; the slot is scoped to
    // the kind of reply and, for region queries, to the region asked about.
    // Replies that end in an apology give the slot back (clearCooldown): the
    // damping is for repeated answers, not for retries after a failure.
    const slotKey = `${chatId}:${cooldownKey}`;
    if (!kind) return;
    // A group that has had its minute's worth from us: what is left of
    // Telegram's allowance belongs to the warnings. Commands have a little more.
    if (!notificationSender.hasRoom(chatId)) return;
    if (isOnCooldown(slotKey)) return;
    notificationSender.takeRoom(chatId);

    if (kind === 'eta') {
      try {
        await sendEta(out, chatId, focusRegion, eventWatcher.recent());
      } catch (error) {
        console.error('Failed to send arrival times:', error);
        clearCooldown(slotKey);
        await out.sendMessage(chatId, ETA_FAILED);
      }
      return;
    }

    if (kind === 'region-night') {
      try {
        await sendNightDigest(out, chatId, focusRegion);
      } catch (error) {
        console.error('Failed to send night digest:', error);
        clearCooldown(slotKey);
        await out.sendMessage(chatId, 'Не вдалося зібрати підсумок ночі.');
      }
      return;
    }

    if (kind === 'region-why') {
      try {
        await sendRegionWhy(out, chatId, focusRegion, msg.text ?? '');
      } catch (error) {
        console.error('Failed to send region analysis:', error);
        clearCooldown(slotKey);
        await out.sendMessage(chatId, 'Не вдалося отримати аналіз по регіону.');
      }
      return;
    }

    // ── "чому тривога" — live state + fresh posts, read by Claude ──
    if (kind === 'channel-why') {
      out.sendChatAction(chatId, 'typing').catch(() => {});
      try {
        const analysis = await getLiveAnalysis();
        await out.sendMessage(chatId, analysis ?? 'Не вдалося отримати аналіз.', htmlOpts());
      } catch (error) {
        console.error('Failed to send analysis:', error);
        try {
          // The same facts without the model are still a real answer — keep
          // the cooldown. Never the undated channel digest: that was the
          // stale answer this path replaced.
          await out.sendMessage(chatId, await buildWhyFallbackText(), htmlOpts());
        } catch (fallbackError) {
          console.error('Fallback also failed:', fallbackError);
          clearCooldown(slotKey);
          await out.sendMessage(chatId, 'Не вдалося отримати інформацію з каналу @kpszsu.');
        }
      }
      return;
    }

    // ── Region map: "тривога в <місті/області>" ──
    if (kind === 'region-map') {
      try {
        await sendRegionMap(out, chatId, focusRegion);
      } catch (error) {
        console.error('Failed to send region map:', error);
        clearCooldown(slotKey);
        await out.sendMessage(chatId, 'Не вдалося побудувати мапу регіону.');
      }
      return;
    }

    // ── "тривога" — the live map ──
    if (kind === 'national-map') {
      out.sendChatAction(chatId, 'upload_photo').catch(() => {});
      try {
        const { buffer, caption } = await getLiveMap();
        if (buffer) {
          await out.sendPhoto(chatId, buffer, {
            caption: caption ?? undefined,
            ...HTML,
            reply_markup: mapKeyboard({}),
          });
        } else {
          clearCooldown(slotKey);
          await out.sendMessage(chatId, 'Не вдалося отримати мапу загроз.');
        }
      } catch (error) {
        // Same reasoning as the region path: the data is known even when it
        // can't be drawn, so answer in text rather than apologising.
        console.error('Failed to send the map (тривога):', error?.message ?? error);
        try {
          const snap = await getMapData();
          await out.sendMessage(
            chatId,
            `${buildNationalReport({ threats: snap.threats, alerts: snap.alerts, data: dataTimeOf(snap) })}\n\n${i('🗺 Мапу зараз не вдалося побудувати.')}`,
            htmlOpts()
          );
        } catch {
          clearCooldown(slotKey);
          await out.sendMessage(chatId, 'Не вдалося отримати мапу загроз.');
        }
      }
      return;
    }
  });

  // ── /start, /help — what the bot does and what it is not ────────────────────
  // Telegram sends /start on first contact; without a handler the first thing a
  // new user got was silence.
  onCommand(/^\/(?:start|help)(?:@\S+)?(?:\s.*)?$/, async (msg) => {
    try {
      await answering(msg).sendMessage(msg.chat.id, formatHelp(), htmlOpts());
    } catch (error) {
      console.error('Failed to send help:', error?.message ?? error);
    }
  });

  // ── /map command — the map on demand; "/map київ" renders a region ──────────
  onCommand(/^\/map(?:@\S+)?(?:\s+(.+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    const regionArg = match?.[1]?.trim();
    if (regionArg) {
      const region = resolveRegion(regionArg);
      if (region && region.kind !== 'country') {
        try {
          await sendRegionMap(out, chatId, region);
        } catch (error) {
          console.error('Failed to send the region map (/map):', error);
          await out.sendMessage(chatId, 'Не вдалося побудувати мапу регіону. Спробуй пізніше.');
        }
        return;
      }
    }
    out.sendChatAction(chatId, 'upload_photo').catch(() => {});
    try {
      // Same source as every other reply, so /map can't disagree with «тривога».
      const [snap, geo] = await Promise.all([getMapData(), getGeoData()]);
      const { buffer, caption } = await renderNeptunMap({ threats: snap.threats, alerts: snap.alerts, geo, ...dataStamp(snap) });
      await out.sendPhoto(chatId, buffer, { caption: caption ?? undefined, ...HTML });
    } catch (error) {
      console.error('Failed to send the map (/map):', error);
      await out.sendMessage(chatId, 'Не вдалося побудувати мапу загроз. Спробуй пізніше.');
    }
  });

  // ── /eta [місто] — missiles in the air and when they arrive ────────────────
  onCommand(/^\/eta(?:@\S+)?(?:\s+(.+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    const regionArg = match?.[1]?.trim();
    const region = regionArg ? resolveRegion(regionArg) : null;
    try {
      if (regionArg && !region) {
        await out.sendMessage(chatId, `❓ Не вдалося розпізнати регіон «${esc(regionArg)}».`, htmlOpts());
        return;
      }
      await sendEta(out, chatId, region?.kind === 'country' ? null : region, eventWatcher.recent());
    } catch (error) {
      console.error('Failed to send arrival times (/eta):', error);
      await out.sendMessage(chatId, ETA_FAILED).catch(() => {});
    }
  });

  // ── /night <регіон> — what flew over it since the evening ──────────────────
  onCommand(/^\/night(?:@\S+)?(?:\s+(.+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    const regionArg = match?.[1]?.trim();
    const region = regionArg ? resolveRegion(regionArg) : null;
    if (!region || region.kind === 'country') {
      await out.sendMessage(chatId, `🌙 Вкажи регіон: ${b('/night київ')}, ${b('/night харківщина')}`, htmlOpts());
      return;
    }
    try {
      await sendNightDigest(out, chatId, region);
    } catch (error) {
      console.error('Failed to send night digest (/night):', error);
      await out.sendMessage(chatId, 'Не вдалося зібрати підсумок ночі. Спробуй пізніше.');
    }
  });

  // ── Subscription commands ───────────────────────────────────────────────────

  // The region's state right now, from the same fresh snapshot the watcher
  // reads. Empty when the feed is stale or anything fails: the subscription
  // itself must not depend on it.
  async function subscribeStatusLines(region) {
    try {
      const snapshot = await watcherSnapshot.get();
      if (!snapshot) return ['', ''];
      const geo = await getGeoData();
      const status = buildRegionStatus({ region, threats: snapshot.threats, alerts: snapshot.alerts, geo });
      return [formatSubscribeStatus(status), formatSubscribeTargets(status)];
    } catch (err) {
      console.error('[subscribe] status line failed:', err?.message ?? err);
      return ['', ''];
    }
  }

  onCommand(/^\/subscribe(?:@\S+)?(?:\s+(.+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    const query = match?.[1]?.trim();
    if (!query) {
      await out.sendMessage(
        chatId,
        `🔔 Вкажи регіон: ${b('/subscribe київ')}, ${b('/subscribe харківщина')}\n${i('Поточні підписки: /subscriptions')}`,
        htmlOpts()
      );
      return;
    }
    try {
      // Who gets alerted in a group is the admins' call, like its settings.
      const { allowed } = await adminGate.canManage({ chat: msg.chat, from: msg.from, senderChat: msg.sender_chat });
      if (!allowed) {
        await out.sendMessage(chatId, `🔔 ${i('Підписки в групі можуть змінювати лише адміністратори.')}`, htmlOpts());
        return;
      }
      const result = subscribe(chatId, query);
      // Subscribed from inside a forum topic: alerts go to that topic, not to
      // «General» (often closed or muted). From the main chat: forget it.
      if (result.ok && msg.chat?.is_forum) {
        setChatThread(chatId, msg.is_topic_message ? msg.message_thread_id : null);
      }
      const [statusLine, targetsLine] = result.ok && result.region.kind !== 'country' ? await subscribeStatusLines(result.region) : ['', ''];
      await out.sendMessage(chatId, formatSubscribeReply(result, query, statusLine, targetsLine), htmlOpts());
    } catch (error) {
      console.error('Failed to subscribe:', error);
      await out.sendMessage(chatId, 'Не вдалося оформити підписку. Спробуй пізніше.');
    }
  });

  onCommand(/^\/unsubscribe(?:@\S+)?(?:\s+(.+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    const arg = match?.[1]?.trim();
    try {
      const { allowed } = await adminGate.canManage({ chat: msg.chat, from: msg.from, senderChat: msg.sender_chat });
      if (!allowed) {
        await out.sendMessage(chatId, `🔔 ${i('Підписки в групі можуть змінювати лише адміністратори.')}`, htmlOpts());
        return;
      }
      if (!arg || arg.toLowerCase() === 'all' || arg.toLowerCase() === 'всі') {
        const { removed } = unsubscribe(chatId);
        liveMessages?.forget(chatId);
        forgetIfUnsubscribed(chatId);
        await out.sendMessage(
          chatId,
          removed ? `✅ ${b(`Скасовано підписок: ${removed}`)}` : 'Підписок не було.',
          htmlOpts()
        );
        return;
      }
      const region = resolveRegion(arg);
      if (!region) {
        await out.sendMessage(chatId, `❓ Не вдалося розпізнати регіон «${esc(arg)}».`, htmlOpts());
        return;
      }
      const { removed } = unsubscribe(chatId, region.cacheKey);
      liveMessages?.forget(chatId, region.cacheKey);
      forgetIfUnsubscribed(chatId);
      await out.sendMessage(
        chatId,
        removed ? `✅ ${b('Підписку скасовано:')} ${b(region.name)}` : `Підписки на ${b(region.name)} не було.`,
        htmlOpts()
      );
    } catch (error) {
      console.error('Failed to unsubscribe:', error);
      await out.sendMessage(chatId, 'Не вдалося скасувати підписку. Спробуй пізніше.');
    }
  });

  onCommand(/^\/status(?:@\S+)?$/, async (msg) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    try {
      const { kontur, alerts } = liveSnapshot.stats();
      await out.sendMessage(chatId, formatStatusReport({
        kontur,
        alerts,
        channels: channelFeed?.stats() ?? null,
        clockSkewMs: liveSnapshot.skewMs(),
        ai: getAiHealth(),
        renderQueue: renderQueueStats(),
        subscriptions: listSubscriptions(chatId).length,
        watchedRegions: subscribedRegions().length,
        classifier: channelFeed ? eventClassifier.health() : null,
        eventFeed: eventWatcher.stats(),
        nightLog: nightLog.size(),
        commandsOnly: await seesOnlyCommands(msg.chat),
      }), htmlOpts());
    } catch (error) {
      console.error('Failed to send status:', error);
      await out.sendMessage(chatId, 'Не вдалося зібрати стан.');
    }
  });

  // ── /settings — which notification categories this chat wants ─────────────
  onCommand(/^\/settings(?:@\S+)?$/, async (msg) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    try {
      const { allowed } = await adminGate.canManage({ chat: msg.chat, from: msg.from, senderChat: msg.sender_chat });
      if (!allowed) {
        await out.sendMessage(chatId, `⚙️ ${i('Налаштування сповіщень у групі можуть змінювати лише адміністратори.')}`, htmlOpts());
        return;
      }
      const settings = getChatSettings(chatId);
      const mode = getChatMode(chatId);
      await out.sendMessage(chatId, formatSettingsMessage(settings, { isGroup: isGroupChat(msg.chat), mode }), htmlOpts({
        reply_markup: settingsKeyboard(settings, NOTIFY_CATEGORIES, { modes: CHAT_MODES, mode }),
      }));
    } catch (error) {
      console.error('Failed to send settings:', error);
      await out.sendMessage(chatId, 'Не вдалося показати налаштування.');
    }
  });

  onCommand(/^\/subscriptions(?:@\S+)?$/, async (msg) => {
    const chatId = msg.chat.id;
    const out = answering(msg);
    try {
      await out.sendMessage(chatId, formatSubscriptionList(listSubscriptions(chatId)), htmlOpts());
    } catch (error) {
      console.error('Failed to list subscriptions:', error);
      await out.sendMessage(chatId, 'Не вдалося отримати список підписок.');
    }
  });

  // ── Inline button callbacks ─────────────────────────────────────────────────

  bot.on('callback_query', async (query) => {
    const chatId = query?.message?.chat?.id;
    const messageId = query?.message?.message_id;
    const { action, cacheKey } = decodeCallback(query?.data);
    // Telegram shows a spinner on the button until this is answered.
    const ack = (text) => bot.answerCallbackQuery(query.id, text ? { text } : undefined).catch(() => {});

    if (!chatId || !action) {
      await ack();
      return;
    }

    if (action === CALLBACK_TOGGLE || action === CALLBACK_MODE) {
      try {
        const chat = query.message.chat;
        const { allowed } = await adminGate.canManage({ chat, from: query.from });
        if (!allowed) {
          await ack('Лише адміністратори групи можуть змінювати налаштування');
          return;
        }
        let settings;
        if (action === CALLBACK_MODE) {
          const chosen = setChatMode(chatId, cacheKey);
          if (!chosen) {
            await ack('Невідомий режим');
            return;
          }
          settings = getChatSettings(chatId);
          await ack(`🎚 Режим: ${CHAT_MODES.find((m) => m.key === chosen)?.label ?? chosen}`);
        } else {
          settings = toggleChatSetting(chatId, cacheKey);
          if (!settings) {
            await ack('Невідомий параметр');
            return;
          }
          await ack(`${settings[cacheKey] ? '✅ Увімкнено' : '🔕 Вимкнено'}`);
        }
        const mode = getChatMode(chatId);
        await bot
          .editMessageText(formatSettingsMessage(settings, { isGroup: isGroupChat(chat), mode }), {
            chat_id: chatId,
            message_id: messageId,
            ...HTML,
            reply_markup: settingsKeyboard(settings, NOTIFY_CATEGORIES, { modes: CHAT_MODES, mode }),
          })
          .catch(() => {});
      } catch (error) {
        console.error('Settings toggle failed:', error?.message ?? error);
        await ack('Не вдалося змінити налаштування');
      }
      return;
    }

    const region = cacheKey ? regionFromCacheKey(cacheKey) : null;

    if (action === CALLBACK_NIGHT) {
      if (!region) {
        await ack('Регіон не розпізнано');
        return;
      }
      // An AI call per tap would be expensive; same damping as refresh.
      const nightSlot = `${chatId}:night:${cacheKey}`;
      if (isOnCooldown(nightSlot, Date.now(), CALLBACK_REFRESH_COOLDOWN_MS)) {
        await ack('Щойно надіслано — зачекай кілька секунд');
        return;
      }
      if (!notificationSender.takeRoom(chatId, GROUP_COMMANDS_PER_WINDOW)) {
        clearCooldown(nightSlot);
        await ack('Забагато відповідей за хвилину — спробуй трохи згодом');
        return;
      }
      await ack('Збираю підсумок ночі…');
      try {
        await sendNightDigest(answering(query.message), chatId, region);
      } catch (error) {
        console.error('Night digest callback failed:', error?.message ?? error);
        clearCooldown(nightSlot);
        await answering(query.message).sendMessage(chatId, 'Не вдалося зібрати підсумок ночі.').catch(() => {});
      }
      return;
    }

    try {
      if (action === CALLBACK_SUBSCRIBE || action === CALLBACK_UNSUBSCRIBE) {
        if (!region) {
          await ack('Регіон не розпізнано');
          return;
        }
        const { allowed } = await adminGate.canManage({ chat: query.message.chat, from: query.from });
        if (!allowed) {
          await ack('Лише адміністратори групи можуть змінювати підписки');
          return;
        }
        if (action === CALLBACK_SUBSCRIBE) {
          const result = subscribe(chatId, region.name);
          const source = query.message;
          if (result.ok && source?.chat?.is_forum) {
            setChatThread(chatId, source.is_topic_message ? source.message_thread_id : null);
          }
          await ack(result.ok ? `🔔 Підписано: ${region.name}` : 'Підписка вже активна');
        } else {
          const { removed } = unsubscribe(chatId, region.cacheKey);
          liveMessages?.forget(chatId, region.cacheKey);
          forgetIfUnsubscribed(chatId);
          await ack(removed ? `🔕 Підписку скасовано` : 'Підписки не було');
        }
        // Flip the button to match the new state.
        await bot
          .editMessageReplyMarkup(regionMarkup(chatId, region) ?? { inline_keyboard: [] }, {
            chat_id: chatId,
            message_id: messageId,
          })
          .catch(() => {});
        return;
      }

      if (action === CALLBACK_REFRESH) {
        // The refresh button invites repeated taps, so it gets the same two
        // defences as message triggers: a short per-chat cooldown, and renders
        // that go through the fingerprint-gated frame caches instead of
        // straight to Puppeteer — otherwise every tap is a full render on a
        // memory-capped container.
        if (isOnCooldown(`${chatId}:refresh:${cacheKey || 'map'}`, Date.now(), CALLBACK_REFRESH_COOLDOWN_MS)) {
          await ack('Щойно оновлено — зачекай кілька секунд');
          return;
        }
        await ack('Оновлюю…');
        let buffer;
        let caption;
        if (region) {
          const [snap, geo] = await Promise.all([getMapData(), getGeoData()]);
          const { threats, alerts } = snap;
          const fp = dataFingerprint(snap);
          ({ buffer, caption } = await renderRegionFrame(region, { threats, alerts, geo, fp, stamp: dataStamp(snap) }));
        } else {
          ({ buffer, caption } = await getLiveMap());
        }
        const markup = region ? regionMarkup(chatId, region) : mapKeyboard({});

        // Editing keeps the chat from filling with near-identical maps. If the
        // API shape or the message disagrees, fall back to a new message rather
        // than leaving the user with nothing.
        try {
          await bot.editMessageMedia(
            { type: 'photo', media: buffer, caption: caption ?? undefined, ...HTML },
            { chat_id: chatId, message_id: messageId, reply_markup: markup }
          );
        } catch (err) {
          console.error('[callback] editMessageMedia failed, resending:', err?.message ?? err);
          await answering(query.message).sendPhoto(chatId, buffer, { caption: caption ?? undefined, ...HTML, reply_markup: markup });
        }
      }
    } catch (error) {
      console.error('Callback handling failed:', error?.message ?? error);
      // A failed refresh must not hold its cooldown slot — same rule as the
      // message paths: damping is for answers, not for failures.
      clearCooldown(`${chatId}:refresh:${cacheKey || 'map'}`);
      await ack('Не вдалося виконати дію');
    }
  });

  // ── Process-level resilience ────────────────────────────────────────────────

  // Long-poll failures (network blips, 409 from a second instance, Telegram
  // 5xx) are emitted here; unhandled they surface as bare stack traces.
  bot.on('polling_error', (err) => {
    console.error('[telegram] Polling error:', err?.code ?? '', err?.message ?? err);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[process] Unhandled rejection:', reason);
  });

  // Graceful shutdown. docker-compose already grants a 20 s stop_grace_period
  // and runs tini as PID 1 — this is the piece that actually uses them, so a
  // deploy stops polling cleanly and doesn't leave Chromium behind.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received — stopping…`);

    const timer = setTimeout(() => {
      console.error('[shutdown] Timed out after 15 s — forcing exit');
      process.exit(1);
    }, 15_000);
    timer.unref();

    try {
      if (typeof bot.stopPolling === 'function') {
        await bot.stopPolling({ cancel: true });
      }
    } catch (err) {
      console.error('[shutdown] stopPolling failed:', err?.message ?? err);
    }

    alertWatcher.stop();
    clearInterval(liveFlushTimer);
    attack?.stop();
    eventWatcher.stop();
    liveSnapshot.stop();
    // Deliver whatever is still queued — an alert notification abandoned
    // mid-fan-out is one nobody will ever be told about.
    // Bounded, so the flushes below still fit in the 15 s budget; whatever is
    // left goes to the outbox and is sent by the next process.
    const drained = await notificationSender.drain({ timeoutMs: 8_000 });
    if (!drained) console.error(`[shutdown] ${notificationSender.pending()} message(s) left for the next run`);
    clearTimeout(outboxTimer);
    await writeOutbox();
    // Once more after the drain, which can still have delivered messages.
    attack?.save();
    // Let any queued subscription/state write land before the process goes away.
    await Promise.all([flushSubscriptions(), flushAlertState(), flushEventState(), flushAttackState(), flushChatSettings(), nightLog.flush(), recorder?.flush()]);
    await closeBrowser();
    console.log('[shutdown] Done');
    process.exit(0);
  };

  // Liveness beacon for the container healthcheck. A crashed process is caught
  // by Docker already; this catches the nastier case of a process that is still
  // "up" while its event loop is wedged and it answers nobody.
  // (heartbeatFile is defined above, next to the alert watcher.)
  const beat = () => {
    fs.writeFile(heartbeatFile, String(Date.now()), 'utf8').catch(() => {});
  };
  beat();
  const heartbeatTimer = setInterval(beat, 30_000);
  heartbeatTimer.unref?.();

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
