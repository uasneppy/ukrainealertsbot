/**
 * From a watcher event to the messages each chat gets.
 *
 * The watcher reasons per region and knows nothing about chats; the chat
 * notifier knows categories and repeats but nothing about targets. This is
 * the piece between them:
 *   • a chat's mode decides which tiers of a threat event it hears,
 *   • a target is said once per chat per stage, across regions — and only
 *     counts as said if the message was actually delivered,
 *   • every queued message carries what it claims (`meta`), how long it stays
 *     news (`ttlMs`) and how urgent it is, so the sender can drop or withhold
 *     it honestly instead of delivering the past,
 *   • drone pushes go only to chats that asked for them,
 *   • an outage of a source is one message per chat, naming that chat's regions.
 */

import {
  formatAlertNotification,
  formatThreatNotification,
  formatAdvisoryNotification,
  formatDroneNotification,
  formatDataNotification,
} from './alertWatcher.js';
import { sirenLine } from './sourceNotes.js';
import { eventsForMode, ttlForEvents, urgencyForEvents } from './notifyPolicy.js';
import { PRIORITY } from '../telegramSender.js';

/** Drones queue behind every missile, bomb and jet (see notifyPolicy TYPE_URGENCY). */
const DRONE_URGENCY = 600;
const DATA_LOST_TTL_MS = 2 * 60_000;
const DATA_RESTORED_TTL_MS = 5 * 60_000;

const idsOf = (events) => events.map((e) => e?.threat?.id).filter((id) => id != null).map(String);

/**
 * @param {object} deps
 * @param {{ deliver: Function }} deps.chatNotifier   createChatNotifier()
 * @param {{ filter: Function, forget: Function }} deps.targetDedupe
 * @param {(chatId: string) => string} deps.getMode   the chat's mode
 * @param {{ alertRoute, advisoryRoute, threatRoute }} deps.routes  category routing (bot.js)
 * @param {number} [deps.targetTtlMs]   TARGET_TTL_MS override; unset → by type
 * @returns {(event: object) => void}
 */
export function createRegionNotifier({ chatNotifier, targetDedupe, getMode, routes, targetTtlMs = undefined }) {
  const { alertRoute, advisoryRoute, threatRoute } = routes;

  function notifyAlert(event) {
    chatNotifier.deliver({
      category: alertRoute(event),
      text: formatAlertNotification(event),
      chatIds: event.chatIds,
      context: { region: event.region, kind: 'alert' },
      sendOpts: {
        priority: PRIORITY.alert,
        meta: { kind: 'alert', region: event.region.cacheKey, active: Boolean(event.active) },
      },
    });
  }

  // Shared by missiles and drones: per-chat content, queued with what it
  // claims, and un-told again if it never arrived.
  function deliverTargets({ event, category, events, heldKab = 0, optIn = false, format, urgency = null, byMode = true }) {
    // Carried with the message so that an edit can replace the line (liveMessages.js).
    const siren = event.status ? sirenLine({ statuses: [event.status] }) : '';
    chatNotifier.deliver({
      category,
      optIn,
      text: '',
      chatIds: event.chatIds,
      context: { region: event.region, kind: 'threat' },
      render: (chatId) => {
        const wanted = byMode ? eventsForMode(events, getMode(chatId)) : events;
        const fresh = targetDedupe.filter(chatId, wanted);
        // The held-back count alone is still a message: those bombs were
        // counted for this chat and never said.
        if (!fresh.length && !(heldKab > 0)) return null;
        return {
          text: format({ ...event, events: fresh, heldKab }),
          sendOpts: {
            priority: PRIORITY.target,
            urgency: urgency ?? urgencyForEvents(fresh),
            ttlMs: ttlForEvents(fresh.length ? fresh : [{ threat: { type: 'kab' } }], targetTtlMs),
            // `live: false`: the watcher's live picture lists missiles only, so
            // a drone warning has nothing to be kept current from.
            meta: { kind: 'threat', region: event.region.cacheKey, ids: idsOf(fresh), ...(siren ? { siren } : {}), ...(optIn ? { live: false } : {}) },
          },
          // "Told" means delivered (expired, failed and withheld are not).
          onSettled: (result) => {
            if (result !== 'sent' && result !== undefined) targetDedupe.forget(chatId, fresh);
          },
        };
      },
    });
  }

  function notifyThreat(event) {
    // One message per category, as for advisories. Each chat gets only the
    // targets it hasn't already heard about at this stage — a chat subscribed
    // to both Київ and Київщина hears a missile once, not twice.
    const buckets = new Map();
    for (const item of event.events ?? []) {
      const category = threatRoute(item.threat.type);
      if (!buckets.has(category)) buckets.set(category, []);
      buckets.get(category).push(item);
    }
    // Bombs counted during the quiet window ride with the KAB category's
    // message — or go out by themselves when it has nothing else to say.
    const held = event.heldKab ?? 0;
    const kabCategory = threatRoute('kab');
    if (held > 0 && !buckets.has(kabCategory)) buckets.set(kabCategory, []);
    for (const [category, events] of buckets) {
      deliverTargets({
        event,
        category,
        events,
        heldKab: category === kabCategory ? held : 0,
        format: formatThreatNotification,
      });
    }
  }

  function notifyDrones(event) {
    deliverTargets({
      event,
      category: 'drones',
      optIn: true,
      events: event.events ?? [],
      format: ({ region, events, status }) => formatDroneNotification({ region, events, status }),
      urgency: DRONE_URGENCY,
      // Asking for drone pushes is its own choice; the mode is about missiles.
      byMode: false,
    });
  }

  function notifyAdvisory(event) {
    // Usually one advisory; if several types land at once, one message per
    // category so a muted category never drags another along with it.
    const buckets = new Map();
    for (const item of event.events) {
      const route = advisoryRoute(item.threat.type, event.region.cacheKey);
      const bucket = buckets.get(route.key) ?? { ...route, events: [] };
      bucket.events.push(item);
      buckets.set(route.key, bucket);
    }
    for (const { category, key, events } of buckets.values()) {
      chatNotifier.deliver({
        category,
        key,
        text: '',
        chatIds: event.chatIds,
        context: { region: event.region, kind: 'advisory' },
        // An advisory for the region itself reaches every mode; one declared
        // next door only the modes that asked to hear further out.
        render: (chatId) => {
          const wanted = eventsForMode(events, getMode(chatId));
          return wanted.length ? formatAdvisoryNotification({ region: event.region, events: wanted }) : null;
        },
        sendOpts: { priority: PRIORITY.advisory },
      });
    }
  }

  function notifyData(event) {
    const byChat = new Map();
    for (const { region, chatIds } of event.regions ?? []) {
      for (const chatId of chatIds ?? []) {
        const id = String(chatId);
        if (!byChat.has(id)) byChat.set(id, []);
        byChat.get(id).push(region);
      }
    }
    const { source, missing, state } = event;
    // Lost sirens matter to whoever wants the alert; lost targets to whoever
    // relies on target data, and to none that wants only the official alert.
    const relies = (settings) => (source === 'alerts'
      ? settings?.alert !== false
      : settings?.targets !== false || settings?.ballistic !== false || settings?.drones === true);
    for (const [chatId, regions] of byChat) {
      chatNotifier.deliver({
        // No single category owns this.
        category: [],
        text: '',
        chatIds: [chatId],
        render: (_id, settings) =>
          relies(settings) ? formatDataNotification({ source, missing, state, regions }) : null,
        sendOpts: {
          priority: PRIORITY.alert,
          ttlMs: event.state === 'restored' ? DATA_RESTORED_TTL_MS : DATA_LOST_TTL_MS,
        },
      });
    }
  }

  return function notifyRegionEvent(event) {
    switch (event?.kind) {
      case 'alert': return notifyAlert(event);
      case 'threat': return notifyThreat(event);
      case 'drones': return notifyDrones(event);
      case 'advisory': return notifyAdvisory(event);
      case 'data': return notifyData(event);
      default: return undefined;
    }
  };
}
