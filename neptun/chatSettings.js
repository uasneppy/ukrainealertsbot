/**
 * Per-chat notification settings: which categories of unprompted message a
 * chat wants. Stored beside subscriptions in the same volume — same reason:
 * a setting silently reset on redeploy is a chat that muted ballistics and
 * gets them again at 3 a.m., or one that wanted them and stops getting them.
 *
 * Only overrides are stored. Every category defaults to on, and a category
 * added later is on for existing chats too — a warning nobody opted out of is
 * better than one nobody knew they could opt into. The one exception is
 * marked `defaultOff`: drone pushes, which are many and local, and which a
 * chat has to ask for.
 *
 * Beside the categories a chat has a mode — how early and how widely it wants
 * to hear about targets. It filters by the `tier` the watcher puts on each
 * event; it never silences an alert, a target over the region or ballistics.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { b, i } from './telegramFormat.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FORMAT_VERSION = 1;

/**
 * The categories, in the order they are shown. `key` is what the code and the
 * callback payload use; everything else is the user-facing label.
 */
export const NOTIFY_CATEGORIES = Object.freeze([
  { key: 'alert',     emoji: '🔴', label: 'Тривога / відбій',      hint: 'початок і кінець тривоги у ваших регіонах, зміна рівня' },
  // Yellow is a drone threat where life largely goes on; a chat that wants to
  // be woken only for red can turn it off. Red, a level rising to red, and
  // the відбій of an alert that reached red always go out under 'alert'.
  { key: 'yellow',    emoji: '🟡', label: 'Жовтий рівень',         hint: 'тривоги через дронову загрозу; вимкніть, щоб отримувати лише червоний рівень' },
  { key: 'targets',   emoji: '🚀', label: 'Цілі поблизу',          hint: 'ракети та КАБи, що наближаються до регіону, зокрема «Бандеролі»' },
  // Off unless asked for: on a bad night there are dozens of Shaheds, and a
  // push for each would get the whole bot muted — alerts included.
  { key: 'drones',    emoji: '🛸', label: 'Дрони поруч',           hint: 'ударні БпЛА біля міста або на підльоті до області; одним повідомленням на кілька цілей', defaultOff: true },
  { key: 'ballistic', emoji: '💥', label: 'Балістика',             hint: 'загроза, пуск і відбій загрози; також «Циркони» та «Онікси»' },
  { key: 'mig31k',    emoji: '🛩', label: 'МіГ-31К / «Кинджал»',   hint: 'зліт носіїв і пуски' },
  { key: 'strategic', emoji: '✈️', label: 'Стратегічна авіація',   hint: 'підготовка, зліт Ту-95/Ту-160/Ту-22М3, пуски Х-101 і Х-22/Х-32, крилаті ракети в повітрі' },
  { key: 'kalibr',    emoji: '🚢', label: '«Калібри»',             hint: 'носії в морі та пуски' },
  { key: 'uav',       emoji: '🛵', label: 'Пуски БпЛА',            hint: 'старт ударних дронів і їх кількість' },
  // Not a kind of message but how one arrives: a launch count at 2 a.m. is
  // news for the morning, not a reason to wake. On by default; tonight's
  // alerts and targets still ring — only the launch counts go quiet.
  { key: 'nightSilent', emoji: '🌙', label: 'Тихо вночі',          hint: 'уночі пуски БпЛА, ознаки підготовки та відбій загрози приходять без звуку; тривоги й цілі — як завжди' },
]);

const CATEGORY_KEYS = new Set(NOTIFY_CATEGORIES.map((c) => c.key));
const DEFAULT_OFF_KEYS = new Set(NOTIFY_CATEGORIES.filter((c) => c.defaultOff).map((c) => c.key));

/**
 * How early and how widely a chat hears about targets. Each mode includes
 * everything the one before it does.
 */
export const CHAT_MODES = Object.freeze([
  { key: 'calm',     short: 'Спокійний',    label: 'спокійний',    hint: 'тривоги, цілі вже над регіоном або курсом на нього, балістика; уночі пуски та зльоти носіїв — без звуку' },
  { key: 'standard', short: 'Стандартний',  label: 'стандартний',  hint: 'те саме й цілі на підльоті: за хвилини до регіону, а не лише за кілометри' },
  { key: 'max',      short: 'Максимальний', label: 'максимальний', hint: 'те саме й цілі на курсі, що ще далеко, та попередження в сусідніх районах' },
]);
export const DEFAULT_CHAT_MODE = 'standard';
const MODE_KEYS = new Set(CHAT_MODES.map((m) => m.key));

export function isNotifyCategory(key) {
  return CATEGORY_KEYS.has(String(key));
}

export function getChatSettingsFile() {
  return process.env.CHAT_SETTINGS_FILE || path.join(__dirname, '..', 'data', 'chatSettings.json');
}

/** chatId (string) → { [category]: false | true } — overrides only. */
let _chats = new Map();
/** chatId (string) → mode key, when it is not the default. */
let _modes = new Map();
/**
 * chatId (string) → forum topic id the chat subscribed from. In a forum group
 * a message without a topic lands in «General», which many groups close or
 * mute; the alerts belong where the subscription was made.
 */
let _threads = new Map();
let _writeChain = Promise.resolve();

function persist() {
  const snapshot = JSON.stringify(
    {
      version: FORMAT_VERSION,
      chats: Object.fromEntries(_chats),
      threads: Object.fromEntries(_threads),
      modes: Object.fromEntries(_modes),
    },
    null,
    2
  );
  const file = getChatSettingsFile();
  _writeChain = _writeChain
    .then(async () => {
      const tmp = `${file}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, snapshot, 'utf8');
      await fs.rename(tmp, file);
    })
    .catch((err) => {
      console.error('[chat-settings] Failed to persist:', err?.message ?? err);
    });
  return _writeChain;
}

export function flushChatSettings() {
  return _writeChain;
}

/** Resets in-memory state (tests only). */
export function __resetChatSettings() {
  _chats = new Map();
  _threads = new Map();
  _modes = new Map();
  _writeChain = Promise.resolve();
}

export async function loadChatSettings() {
  try {
    const raw = await fs.readFile(getChatSettingsFile(), 'utf8');
    const data = JSON.parse(raw);
    for (const [chatId, overrides] of Object.entries(data?.chats ?? {})) {
      // An override is the opposite of the default, and nothing else.
      const entries = Object.entries(overrides ?? {}).filter(
        ([key, value]) => CATEGORY_KEYS.has(key) && value === DEFAULT_OFF_KEYS.has(key)
      );
      if (entries.length) _chats.set(String(chatId), Object.fromEntries(entries));
    }
    for (const [chatId, threadId] of Object.entries(data?.threads ?? {})) {
      if (Number.isInteger(threadId) && threadId > 0) _threads.set(String(chatId), threadId);
    }
    for (const [chatId, mode] of Object.entries(data?.modes ?? {})) {
      if (MODE_KEYS.has(mode) && mode !== DEFAULT_CHAT_MODE) _modes.set(String(chatId), mode);
    }
    console.log(`[chat-settings] Loaded ${_chats.size} chat(s)`);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.error('[chat-settings] Could not read store, starting empty:', err?.message ?? err);
    }
  }
}

/** @returns {Record<string, boolean>} every category → enabled */
export function getChatSettings(chatId) {
  const overrides = _chats.get(String(chatId)) ?? {};
  const settings = {};
  for (const { key, defaultOff } of NOTIFY_CATEGORIES) {
    settings[key] = defaultOff ? overrides[key] === true : overrides[key] !== false;
  }
  return settings;
}

/** @returns {'calm'|'standard'|'max'} */
export function getChatMode(chatId) {
  return _modes.get(String(chatId)) ?? DEFAULT_CHAT_MODE;
}

/** @returns {string|null} the mode now in use, or null for an unknown one */
export function setChatMode(chatId, mode) {
  if (!MODE_KEYS.has(String(mode))) return null;
  const id = String(chatId);
  if (getChatMode(id) === mode) return mode;
  if (mode === DEFAULT_CHAT_MODE) _modes.delete(id);
  else _modes.set(id, mode);
  persist();
  return mode;
}

/** @returns {Record<string, boolean>|null} the new settings, or null for an unknown key */
export function setChatSetting(chatId, key, enabled) {
  if (!CATEGORY_KEYS.has(String(key))) return null;
  const id = String(chatId);
  const overrides = { ...(_chats.get(id) ?? {}) };
  const defaultOn = !DEFAULT_OFF_KEYS.has(String(key));
  if (Boolean(enabled) === defaultOn) delete overrides[key];
  else overrides[key] = Boolean(enabled);
  if (Object.keys(overrides).length) _chats.set(id, overrides);
  else _chats.delete(id);
  persist();
  return getChatSettings(id);
}

/** The forum topic to post into, or null for the chat itself. */
export function getChatThread(chatId) {
  return _threads.get(String(chatId)) ?? null;
}

/** Remembers (or with null, forgets) the topic a chat's alerts go to. */
export function setChatThread(chatId, threadId) {
  const id = String(chatId);
  const value = Number.isInteger(threadId) && threadId > 0 ? threadId : null;
  if ((_threads.get(id) ?? null) === value) return;
  if (value == null) _threads.delete(id);
  else _threads.set(id, value);
  persist();
}

/** Moves settings and topic to a group's new supergroup id (see subscriptions.migrateChat). */
export function migrateChatSettings(oldChatId, newChatId) {
  const from = String(oldChatId);
  const to = String(newChatId);
  if (from === to) return;
  let changed = false;
  if (_chats.has(from)) {
    if (!_chats.has(to)) _chats.set(to, _chats.get(from));
    _chats.delete(from);
    changed = true;
  }
  if (_modes.has(from)) {
    if (!_modes.has(to)) _modes.set(to, _modes.get(from));
    _modes.delete(from);
    changed = true;
  }
  if (_threads.has(from)) {
    // A plain group has no topics; a thread id can't carry over meaningfully,
    // but keep one the new id already has.
    _threads.delete(from);
    changed = true;
  }
  if (changed) persist();
}

export function toggleChatSetting(chatId, key) {
  if (!CATEGORY_KEYS.has(String(key))) return null;
  return setChatSetting(chatId, key, !getChatSettings(chatId)[key]);
}

/** The /settings message body. The buttons under it do the toggling. */
export function formatSettingsMessage(settings, { isGroup = false, mode = DEFAULT_CHAT_MODE } = {}) {
  const current = CHAT_MODES.find((m) => m.key === mode) ?? CHAT_MODES.find((m) => m.key === DEFAULT_CHAT_MODE);
  const lines = [`⚙️ ${b('Сповіщення для цього чату')}`, ''];
  lines.push(`🎚 ${b(`Режим: ${current.label}`)}`);
  lines.push(`      ${i(current.hint)}`);
  lines.push('');
  for (const { key, emoji, label, hint } of NOTIFY_CATEGORIES) {
    lines.push(`${settings[key] ? '✅' : '🔕'} ${emoji} ${b(label)}`);
    lines.push(`      ${i(hint)}`);
  }
  lines.push('');
  lines.push('Верхній ряд кнопок — режим; решта вмикають або вимикають категорію.');
  lines.push(i('Сповіщення надходять лише за регіонами з /subscriptions; загальнодержавні події — якщо є хоч одна підписка.'));
  if (isGroup) lines.push(i('У групі змінювати налаштування можуть лише адміністратори.'));
  return lines.join('\n');
}
