/**
 * A source stops and comes back with what it missed. The channel feed, the
 * event watcher, the attack and its messages and the sender run together here:
 * the faults that called off a flying missile sat between them.
 */
import { describe, it, expect } from 'vitest';

import { createAttackRuntime } from '../neptun/attackRuntime.js';
import { createEventWatcher } from '../neptun/eventWatcher.js';
import { isSuperseded } from '../neptun/notifyPolicy.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { createChannelFeed, DEFAULT_CHANNELS } from '../sources/channelFeed.js';
import { KONTUR_ENDPOINTS } from '../sources/konturApi.js';
import { createSender } from '../telegramSender.js';

const T0 = Date.parse('2026-12-17T20:00:00Z');
const GEO = { oblasts: { features: [] }, raions: { features: [] } };
const ALERTS = { oblasts: [], raions: [], cities: [], unknown: false };
const QUIET_LOG = { log() {}, warn() {}, error() {} };

const THREAT = '☄️ Загроза застосування балістичного озброєння!';
const LAUNCH = '🚀 Балістика на Київ!';
const STAND_DOWN = '📢 Відбій загрози застосування балістичного озброєння.';

/** The bot's ballistic half, one second of the clock at a time. */
function world() {
  let t = T0;
  const now = () => t;
  const sources = { telegram: true, kontur: true, threats: [] };
  const posts = [];
  const messages = [];
  const edits = [];

  const feed = createChannelFeed({
    channels: DEFAULT_CHANNELS,
    fetchChannel: async (handle, { after = 0 } = {}) => {
      if (!sources.telegram) throw new Error('t.me is down');
      return posts.filter((p) => p.channel === handle && p.number > after && p.readableAt <= t);
    },
    now,
    log: QUIET_LOG,
  });
  const getSnapshot = async () => (sources.kontur
    ? { threats: sources.threats, facts: [], missing: [], alerts: ALERTS, source: 'live' }
    : { threats: [], facts: [], missing: [...KONTUR_ENDPOINTS], alerts: ALERTS, source: 'live' });

  let runtime;
  const sender = createSender({
    send: async (chatId, text, extra) => {
      messages.push({ at: (t - T0) / 1000, text, silent: Boolean(extra?.disable_notification) });
      return { message_id: messages.length };
    },
    onSent: (sent, message) => runtime.messages.onSent(sent, message),
    validate: (item) => !isSuperseded(item, { attackStep: runtime.attackStep }),
    // Unpaced, so that nothing waits on a timer.
    minIntervalMs: 0,
    perChatIntervalMs: 0,
    sendTimeoutMs: 0,
    now,
    log: QUIET_LOG,
  });
  runtime = createAttackRuntime({
    getSnapshot,
    getGeo: async () => GEO,
    subscriptions: () => [{ chatId: '7', regions: [resolveRegion('київ')] }],
    getSettings: () => ({}),
    send: (chatId, text, opts) => sender.sendTo(chatId, text, opts),
    editor: {
      ready: () => true,
      take: () => true,
      attempt: async ({ messageId, text }) => {
        edits.push({ at: (t - T0) / 1000, messageId, text });
        return 'ok';
      },
    },
    busy: () => sender.hasReady(),
    now,
    log: QUIET_LOG,
  });
  const watcher = createEventWatcher({
    fetchMessages: () => feed.fetchAll(),
    getSnapshot,
    notify: () => {},
    onBallistic: (post) => runtime.hear(post),
    ballisticRunning: () => runtime.attack.running(),
    now,
    log: QUIET_LOG,
  });

  let second = -1;
  let number = 0;
  return {
    sources,
    messages,
    edits,
    attack: runtime.attack,
    /** Everything that happens up to `until` seconds. */
    async run(until) {
      while (second < until) {
        second += 1;
        t = T0 + second * 1000;
        if (second % 10 === 0) await watcher.tick();
        if (second % 3 === 0) await runtime.messages.check();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    /**
     * A channel writes a post now, whether or not anyone can read it; `lag`
     * seconds pass before its preview shows it.
     */
    post(text, channel = '@kpszsu', lag = 0) {
      number += 1;
      posts.push({
        id: `${channel.slice(1)}/${number}`, number, channel, text,
        date: new Date(t).toISOString(), readableAt: t + lag * 1000,
      });
    },
    missile: (id) => ({
      id, type: 'ballistic', endpoint: 'ballistic-missiles', destination: true,
      lat: 50.45, lon: 30.523, locality: 'Київ', region: 'м. Київ', updatedAt: new Date(t).toISOString(),
    }),
    /** What the newest message of the chat reads now. */
    shown: () => edits.findLast((e) => e.messageId === messages.length)?.text ?? messages.at(-1).text,
    everything: () => [...messages, ...edits].map((entry) => entry.text).join('\n'),
    sounds: () => messages.filter((m) => !m.silent),
  };
}

describe('a source that stops and comes back', () => {
  it('t.me returns with a stand-down older than a missile Kontur listed meanwhile', async () => {
    const w = world();
    await w.run(60);
    w.post(THREAT);
    await w.run(300);
    expect(w.sounds()).toHaveLength(1);

    w.sources.telegram = false;
    await w.run(600);
    w.post(STAND_DOWN);
    await w.run(780);
    w.sources.threats = [w.missile('m')];
    await w.run(840);
    expect(w.sounds()).toHaveLength(2);

    w.sources.telegram = true;
    await w.run(1000);
    expect(w.everything()).not.toContain('Відбій');
    expect(w.attack.running()).toBe(true);
    expect(w.shown()).toContain('ціль — Київ');

    w.sources.threats = [];
    w.post(STAND_DOWN);
    await w.run(1030);
    expect(w.attack.running()).toBe(false);
    expect(w.shown()).toContain('⚪️ Відбій загрози балістики — @kpszsu');
    expect(w.sounds()).toHaveLength(2);
  });

  it('Kontur stops and returns while the posts go on', async () => {
    const w = world();
    await w.run(60);
    w.post(THREAT);
    await w.run(120);
    const first = w.missile('a');
    w.sources.threats = [first];
    await w.run(300);

    w.sources.kontur = false;
    await w.run(400);
    w.post(LAUNCH);
    await w.run(1200);
    // Quiet for longer than ends an attack, but nobody can say what is flying.
    expect(w.attack.running()).toBe(true);
    expect(w.shown()).toContain('Дані про балістику недоступні.');
    expect(w.everything()).not.toContain('немає в даних');
    const before = w.sounds().length;

    w.sources.kontur = true;
    w.sources.threats = [first, w.missile('b')];
    await w.run(1230);
    // The new missile rings, the one that was there all along does not.
    expect(w.sounds()).toHaveLength(before + 1);
    expect(w.shown()).not.toContain('недоступні');

    w.sources.kontur = false;
    await w.run(1300);
    w.post(STAND_DOWN);
    await w.run(1330);
    expect(w.shown()).toContain('⚪️ Відбій загрози балістики — @kpszsu');

    w.sources.kontur = true;
    await w.run(1400);
    // Listed still, and called off: it is not told as a new one.
    expect(w.attack.running()).toBe(false);
    expect(w.sounds()).toHaveLength(before + 1);
  });

  it('an unofficial stand-down read late does not call off an older launch read later still', async () => {
    const w = world();
    await w.run(60);
    w.post(THREAT, '@monitorwarr');
    await w.run(598);
    w.post(LAUNCH, '@kpszsu', 42);
    await w.run(600);
    w.post(STAND_DOWN, '@war_monitor', 20);
    await w.run(605);
    w.post(THREAT, '@monitorwarr');
    await w.run(700);
    expect(w.sounds()).toHaveLength(2);
    expect(w.sounds()[1].at).toBeGreaterThanOrEqual(640);
    expect(w.shown()).toContain('Балістика: напрямок — Київ');
    expect(w.everything()).not.toContain('Відбій');
  });
});
