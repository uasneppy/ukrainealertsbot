/**
 * From an event the watcher announces to the message each chat gets.
 *
 * Two scopes. A nationwide event reaches every chat with a subscription. A
 * regional one — «6 груп КР на Черкаси» while missiles are already flying —
 * reaches only the chats of the region it names, because a channel posts every
 * turn those missiles take and a chat needs the turns that lead to it.
 *
 * Shared by the bot and by the replay tool, so a replay shows what would
 * really have been sent.
 */

import { formatEventNotification, CLOSES } from './eventDetector.js';
import { relevantRegionKeys } from './regionMentions.js';
import { eventPriority, eventTtlMs, quietAtNight } from './notifyPolicy.js';
import { PRIORITY } from '../telegramSender.js';

/** How often one chat hears about the same kind of missile over its region. */
export const DEFAULT_REGIONAL_REPEAT_MS = 10 * 60 * 1000;

/** Something is flying, not merely expected: on the chat's own city, it goes first. */
const IN_THE_AIR = new Set([
  'ballistic_launch', 'zircon_launch', 'kinzhal_launch', 'kh22_launch', 'cruise_launch', 'kalibr_launch', 'cruise_inbound',
]);

/**
 * @param {object} deps
 * @param {{ deliver: Function }} deps.chatNotifier   createChatNotifier()
 * @param {() => Array<{ chatId: string, regions: object[] }>} deps.subscriptions
 *   every chat with a subscription and the regions it follows
 * @param {(chatId: string) => string} deps.getMode   the chat's mode
 * @returns {(event: object) => void}
 */
export function createEventFanout({
  chatNotifier,
  subscriptions,
  getMode,
  repeatMs = DEFAULT_REGIONAL_REPEAT_MS,
  now = () => Date.now(),
}) {
  const told = new Map(); // `${chatId}|${kind}` → at

  /** The chat's own regions that the event names, in the chat's order. */
  function ownRegions(event, regions) {
    return regions.filter((region) => {
      const keys = relevantRegionKeys(region);
      return (event.regions ?? []).some((key) => keys.has(key));
    });
  }

  function nationwide(event, chats) {
    const text = formatEventNotification(event);
    // «Відбій — Київ» is not a warning to anyone in particular.
    const named = new Map(CLOSES[event.kind] ? [] : chats.map(({ chatId, regions }) => [String(chatId), ownRegions(event, regions)]));
    const { sent } = chatNotifier.deliver({
      category: event.category,
      key: event.kind,
      text,
      chatIds: chats.map((c) => c.chatId),
      // A new wave is news even inside the repeat window: the watcher told it
      // apart by content, not by the clock.
      fresh: event.wave === true,
      render: (chatId) => {
        const own = named.get(chatId) ?? [];
        return {
          text: own.length ? formatEventNotification({ ...event, own: own.map((r) => r.name) }) : text,
          sendOpts: {
            quietAtNight: quietAtNight(event.category, getMode(chatId), event.kind),
            ...(own.length && IN_THE_AIR.has(event.kind) ? { priority: PRIORITY.target } : {}),
          },
        };
      },
      sendOpts: { priority: eventPriority(event.category, event.kind) },
    });
    // «Київ — спуск балістики!» told to everyone has told Kyiv; the next line
    // about the same missiles is not another warning for it.
    const t = now();
    const reached = new Set(sent);
    for (const { chatId, regions } of chats) {
      if (reached.has(String(chatId)) && ownRegions(event, regions).length) told.set(`${chatId}|${event.kind}`, t);
    }
  }

  function regional(event, chats) {
    const t = now();
    for (const [key, at] of told) if (t - at >= repeatMs) told.delete(key);
    for (const { chatId, regions } of chats) {
      const own = ownRegions(event, regions);
      const key = `${chatId}|${event.kind}`;
      if (!own.length || told.has(key)) continue;
      const { sent } = chatNotifier.deliver({
        category: event.category,
        text: '',
        chatIds: [chatId],
        // One that expired in the queue is followed by where the region stands.
        context: { region: own[0], kind: 'event' },
        render: () => ({
          text: formatEventNotification(event),
          // "Told" means delivered.
          onSettled: (result) => {
            if (result !== 'sent' && result !== undefined && told.get(key) === t) told.delete(key);
          },
        }),
        sendOpts: { priority: PRIORITY.target, ttlMs: eventTtlMs(event.kind) },
      });
      if (sent.length) told.set(key, t);
    }
  }

  return function announceEvent(event) {
    const chats = subscriptions();
    if (event.scope === 'regions') regional(event, chats);
    else nationwide(event, chats);
  };
}
