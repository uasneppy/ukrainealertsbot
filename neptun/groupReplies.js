/**
 * How the bot behaves in a group: where an answer goes, and what it says when
 * it is added.
 *
 * An answer goes into the topic it was asked in and is attached to the
 * question. Without the first, a forum got its maps in «General», where nobody
 * was looking; without the second, three people asking at once could not tell
 * whose answer was whose.
 */

import { isGroupChat } from './adminGate.js';
import { b, i } from './telegramFormat.js';

/** The topic to post into, for a message that was written in one. */
function topicOf(msg) {
  // Outside a forum `message_thread_id` marks a chain of replies, and sending
  // into one is an error: only a topic message names a topic.
  return msg?.is_topic_message && msg.message_thread_id != null ? { message_thread_id: msg.message_thread_id } : {};
}

/** Send options that put an answer under the message it answers. */
export function replyOptions(msg) {
  if (!isGroupChat(msg?.chat)) return {};
  return {
    ...topicOf(msg),
    ...(msg.message_id != null
      // The question may be deleted while a map renders; the answer still goes.
      ? { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }
      : {}),
  };
}

/**
 * The bot, as seen by code that answers `msg`: the same send methods, already
 * aimed at the right topic and message.
 */
export function replyingTo(bot, msg) {
  const reply = replyOptions(msg);
  return {
    sendMessage: (chatId, text, opts = {}) => bot.sendMessage(chatId, text, { ...reply, ...opts }),
    sendPhoto: (chatId, photo, opts = {}, ...rest) => bot.sendPhoto(chatId, photo, { ...reply, ...opts }, ...rest),
    sendChatAction: (chatId, action) => bot.sendChatAction(chatId, action, topicOf(msg)),
  };
}

/**
 * Whether a command is for this bot. In a group with several, «/help@other_bot»
 * reaches everyone who can read the chat, and only one of them was asked.
 */
export function addressedTo(text, username) {
  const named = /^\/\w+@(\w+)/u.exec(String(text ?? ''))?.[1];
  return !named || !username || named.toLowerCase() === username.toLowerCase();
}

const OUTSIDE = new Set(['left', 'kicked']);

/** A `my_chat_member` update that means: just added to a group, and may write there. */
export function isWelcomeMoment(update) {
  if (!isGroupChat(update?.chat)) return false;
  const status = update.new_chat_member?.status;
  return OUTSIDE.has(update.old_chat_member?.status) && (status === 'member' || status === 'administrator');
}

/**
 * @param {object} opts
 * @param {boolean} opts.canReadAll  false when Telegram's privacy mode hides
 *   ordinary messages from the bot: offering «що летить» there would teach the
 *   group a question that is never answered
 * @param {string} opts.note         the "not an official warning system" line
 */
export function formatWelcome({ canReadAll, note = '' }) {
  return [
    `👋 ${b('Попереджаю групу про повітряні загрози')}`,
    '',
    'Щоб почати, адміністратор має назвати ваше місто чи область:',
    `  • ${b('/subscribe київ')} — тривоги, відбої, цілі поблизу, пуски`,
    `  • ${b('/subscribe україна')} — лише загальнодержавне: авіація, пуски ракет`,
    '',
    'Запитати може кожен:',
    ...(canReadAll
      ? [`  • ${b('«що летить»')}, ${b('«підліт київ»')} — ракети й час до міст`, `  • ${b('«київ»')}, ${b('«тривога»')} — мапа`]
      : [
        '  • /eta київ — ракети й час до міста',
        '  • /map київ — мапа',
        i('Звичайних повідомлень я тут не бачу, лише команди. Щоб відповідав на «що летить», зробіть мене адміністратором.'),
      ]),
    '',
    'Що саме надсилати: /settings · Усе інше: /help',
    ...(note ? ['', i(note)] : []),
  ].join('\n');
}
