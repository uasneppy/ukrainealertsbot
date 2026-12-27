/**
 * From an event the watcher announces to the message each chat gets.
 *
 * An event the ballistic attack also tells of (`attack: true`) goes only to the
 * chats that have «Балістика» off: the rest hear it in the attack's message.
 *
 * Two scopes. A nationwide event reaches every chat with a subscription. A
 * regional one — «6 груп КР на Черкаси» while missiles are already flying —
 * reaches only the chats of the region it names, because a channel posts every
 * turn those missiles take and a chat needs the turns that lead to it.
 *
 * Shared by the bot and by the replay tool, so a replay shows what would
 * really have been sent.
 */

import { formatEventNotification, quoteMessage, namesWeapon, CLOSES } from './eventDetector.js';
import { mentionedRegions, relevantRegionKeys } from './regionMentions.js';
import { eventPriority, eventTtlMs, quietAtNight } from './notifyPolicy.js';
import { PRIORITY } from '../telegramSender.js';

/** How often one chat hears about the same kind of missile over its region. */
export const DEFAULT_REGIONAL_REPEAT_MS = 10 * 60 * 1000;

/** Something is flying, not merely expected: on the chat's own city, it goes first. */
const IN_THE_AIR = new Set([
  'ballistic_launch', 'zircon_launch', 'kinzhal_launch', 'kh22_launch', 'cruise_launch', 'kalibr_launch', 'cruise_inbound',
]);

/**
 * The words of the post about these regions. One post tells of several groups
 * of missiles, and Умань was warned with the line about Новий Буг.
 */
function quoteFor(event, own) {
  const keys = new Set(own.flatMap((region) => [...relevantRegionKeys(region)]));
  const names = (text) => [...mentionedRegions(text)].some((key) => keys.has(key));
  if (names(event.quote)) return event.quote;
  const lines = String(event.text ?? '').split('\n');
  const at = lines.findIndex(names);
  if (at < 0) return event.quote;
  // «Далі Кам'янський район»: what goes there is said in the line above.
  let from = at;
  while (from > 0 && !namesWeapon(lines[from]) && lines[from - 1].trim()) from -= 1;
  if (!namesWeapon(lines[from])) from = at;
  return quoteMessage(lines.slice(from, at + 1).join('\n').replace(/^[^\p{L}\p{N}]+/u, '').replace(/[.!\s]+$/u, '')) || event.quote;
}

/**
 * @param {object} deps
 * @param {{ deliver: Function, reset: Function }} deps.chatNotifier   createChatNotifier()
 * @param {() => Array<{ chatId: string, regions: object[] }>} deps.subscriptions
 *   every chat with a subscription and the regions it follows
 * @param {(chatId: string) => string} deps.getMode   the chat's mode
 * @param {(chatId: string) => object} [deps.getSettings]  the chat's categories
 * @returns {(event: object) => void}
 */
export function createEventFanout({
  chatNotifier,
  subscriptions,
  getMode,
  getSettings = () => ({}),
  repeatMs = DEFAULT_REGIONAL_REPEAT_MS,
  now = () => Date.now(),
}) {
  // `${chatId}|${kind}|${region}` → at. By region, not by chat: «2х Циркони на
  // Харків» is news to a chat that was told about Київ two minutes ago.
  const told = new Map();
  const toldKeys = (chatId, kind, own) => own.map((region) => `${chatId}|${kind}|${region.cacheKey}`);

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
      if (!reached.has(String(chatId))) continue;
      for (const key of toldKeys(chatId, event.kind, ownRegions(event, regions))) told.set(key, t);
    }
    // What was called off is news when it comes back, also from the map: a
    // NEPTUN risk over the city twelve minutes later used to find the old
    // warning still "just said" and stay silent.
    if (CLOSES[event.kind]) chatNotifier.reset(CLOSES[event.kind]);
  }

  function regional(event, chats) {
    const t = now();
    for (const [key, at] of told) if (t - at >= repeatMs) told.delete(key);
    for (const { chatId, regions } of chats) {
      const own = ownRegions(event, regions);
      const keys = toldKeys(chatId, event.kind, own);
      if (keys.every((key) => told.has(key))) continue; // also when none is its own
      const { sent } = chatNotifier.deliver({
        category: event.category,
        text: '',
        chatIds: [chatId],
        // One that expired in the queue is followed by where the region stands.
        context: { region: own[0], kind: 'event' },
        render: () => ({
          text: formatEventNotification({ ...event, quote: quoteFor(event, own) }),
          // "Told" means delivered.
          onSettled: (result) => {
            if (result === 'sent' || result === undefined) return;
            for (const key of keys) if (told.get(key) === t) told.delete(key);
          },
        }),
        sendOpts: { priority: PRIORITY.target, ttlMs: eventTtlMs(event.kind) },
      });
      if (sent.length) for (const key of keys) told.set(key, t);
    }
  }

  return function announceEvent(event) {
    const chats = event.attack
      ? subscriptions().filter(({ chatId }) => getSettings(String(chatId))?.ballistic === false)
      : subscriptions();
    if (event.scope === 'regions') regional(event, chats);
    else nationwide(event, chats);
  };
}
