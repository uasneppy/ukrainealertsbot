/**
 * The attack and its messages as the bot puts them together: what reaches the
 * sender, what is written down, and what a restart takes over.
 */
import { describe, it, expect, vi } from 'vitest';

import { createAttackRuntime, watchesBallistics } from '../neptun/attackRuntime.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { createSender } from '../telegramSender.js';

const KYIV = resolveRegion('київ');
const T0 = Date.parse('2026-12-17T20:00:00Z');
const GEO = { oblasts: { features: [] }, raions: { features: [] } };
const ballistic = (id, extra = {}) => ({
  id, type: 'ballistic', endpoint: 'ballistic-missiles', destination: true,
  lat: 50.45, lon: 30.523, locality: 'Київ', region: 'м. Київ', updatedAt: new Date(T0).toISOString(), ...extra,
});

function setup(options = {}) {
  let t = T0;
  const sent = [];
  const written = [];
  let threats = [];
  const send = vi.fn(async (chatId, text, opts) => { sent.push({ chatId, text, ...opts }); return 'sent'; });
  const runtime = createAttackRuntime({
    getSnapshot: async () => ({ threats, facts: [], missing: [], alerts: { oblasts: [], raions: [], cities: [], unknown: false } }),
    getGeo: async () => GEO,
    subscriptions: () => [{ chatId: '7', regions: [KYIV] }],
    getSettings: () => ({}),
    send,
    sendExtra: () => ({ message_thread_id: 3 }),
    editor: { ready: () => true, take: () => true, attempt: async () => 'ok' },
    record: (state) => written.push(JSON.parse(JSON.stringify(state))),
    now: () => t,
    log: { warn() {}, error() {} },
    ...options,
  });
  return { runtime, sent, send, written, list: (next) => { threats = next; }, advance: (ms) => { t += ms; } };
}

/** The first read after a start is cautious; this gets it out of the way. */
async function running(options) {
  const box = setup(options);
  await box.runtime.messages.check();
  box.advance(3_000);
  return box;
}

describe('createAttackRuntime', () => {
  it('sends with the forum topic, and silently what must not ring', async () => {
    const box = await running();
    box.list([ballistic('b1', { lat: 49.99, lon: 36.23, locality: 'Харків', region: 'Харківська область' })]);
    await box.runtime.messages.check();
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0].extra).toEqual({ message_thread_id: 3, disable_notification: true });

    box.advance(3_000);
    box.list([ballistic('b2')]);
    await box.runtime.messages.check();
    expect(box.sent[1].extra).toEqual({ message_thread_id: 3 });
  });

  it('gives a post to the attack and checks at once', async () => {
    const box = await running();
    await box.runtime.hear({ kind: 'ballistic_threat', channel: '@kpszsu', at: T0 + 2_000, regions: [] });
    expect(box.sent).toHaveLength(1);
    expect(box.runtime.attack.running()).toBe(true);
  });

  it('writes both states as one, and only when either changed', async () => {
    const box = await running();
    box.runtime.save();
    box.runtime.save();
    expect(box.written).toHaveLength(1);
    await box.runtime.hear({ kind: 'ballistic_threat', channel: '@kpszsu', at: T0 + 2_000, regions: [] });
    box.runtime.save();
    expect(box.written).toHaveLength(2);
    expect(box.written[1].attack.attack.step).toBe('threat');
    expect(Object.keys(box.written[1].messages.chats)).toEqual(['7']);
  });

  it('takes a saved state over: the same attack is not told twice', async () => {
    const first = await running();
    first.list([ballistic('b1')]);
    await first.runtime.messages.check();
    first.runtime.messages.onSent({ chatId: '7', text: first.sent[0].text, meta: first.sent[0].meta }, { message_id: 11 });
    first.runtime.save();

    const second = setup({ initialState: first.written.at(-1) });
    second.list([ballistic('b1')]);
    await second.runtime.messages.check();
    expect(second.sent).toHaveLength(0);
    expect(second.runtime.attack.running()).toBe(true);
  });

  it('tells the sender what step a chat has of this attack and no other', async () => {
    const box = await running();
    box.list([ballistic('b1')]);
    await box.runtime.messages.check();
    const { attack, step } = box.sent[0].meta;
    expect(box.runtime.attackStep('7', attack)).toBe(step);
    expect(box.runtime.attackStep('7', 'another')).toBeNull();
    expect(box.runtime.attackStep('8', attack)).toBeNull();
  });

  it('writes on a beat of 5 s once started, and stops', async () => {
    vi.useFakeTimers();
    try {
      const box = setup();
      box.runtime.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(box.written).toHaveLength(1);
      box.runtime.stop();
      await box.runtime.hear({ kind: 'ballistic_threat', channel: '@kpszsu', at: T0, regions: [] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(box.written).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('watchesBallistics', () => {
  it('watches Kontur unless LIVE_ALERT_TYPES is set and leaves ballistics out', () => {
    expect(watchesBallistics(undefined)).toBe(true);
    expect(watchesBallistics(['missile', 'ballistic'])).toBe(true);
    expect(watchesBallistics(['missile'])).toBe(false);
    expect(watchesBallistics([])).toBe(false);
  });
});

describe('edits beside the real sender', () => {
  const flood = () => Object.assign(new Error('429'), { response: { body: { error_code: 429, parameters: { retry_after: 50 } } } });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  /** The attack message of chat 7, and whatever else the sender holds. */
  async function beside(send) {
    let t = T0;
    let alerts = { oblasts: [], raions: [], cities: [], unknown: false };
    const edits = [];
    let runtime;
    const sender = createSender({
      send: async (chatId, text) => send(chatId, text),
      onSent: (sent, message) => runtime.messages.onSent(sent, message),
      now: () => t,
      sleep: () => new Promise(() => {}),
      sendTimeoutMs: 0,
      log: { warn() {}, error() {} },
    });
    runtime = createAttackRuntime({
      getSnapshot: async () => ({ threats: [], facts: [], missing: [], alerts }),
      getGeo: async () => GEO,
      subscriptions: () => [{ chatId: '7', regions: [KYIV] }],
      getSettings: () => ({}),
      send: (chatId, text, opts) => sender.sendTo(chatId, text, opts),
      editor: { ready: () => true, take: () => true, attempt: async (call) => { edits.push(call.text); return 'ok'; } },
      busy: () => sender.hasReady(),
      now: () => t,
      log: { warn() {}, error() {} },
    });
    await runtime.hear({ kind: 'ballistic_threat', channel: '@kpszsu', at: T0, regions: [] });
    await settled();
    // Past the sender's pacing, which this stopped clock would never leave.
    t += 1_000;
    return {
      sender,
      edits,
      /** The siren goes on and the next check wants to write it. */
      async sirenOn() {
        t += 10_000;
        alerts = { ...alerts, oblasts: [{ key: 'м. київ', name: 'м. Київ', level: 'red', since: new Date(t).toISOString() }] };
        await runtime.messages.check();
      },
    };
  }

  it('go on while another group waits out its flood wait', async () => {
    const h = await beside(async (chatId) => {
      if (chatId === -100) throw flood();
      return { message_id: 1 };
    });
    h.sender.sendTo(-100, 'тривога');
    await settled();
    expect(h.sender.pending()).toBe(1);
    await h.sirenOn();
    expect(h.edits.at(-1)).toContain('Офіційна тривога: Київ');
  });

  it('wait while a message is ready to go', async () => {
    // -100's send never ends, so nothing wakes the sender and the next one
    // stays ready and unsent.
    const h = await beside(async (chatId) => (chatId === -100 ? new Promise(() => {}) : { message_id: 1 }));
    h.sender.sendTo(-100, 'a');
    h.sender.sendTo(-200, 'тривога');
    expect(h.sender.hasReady()).toBe(true);
    // Back to sleep before the clock moves, or it sends that one first.
    await settled();
    await h.sirenOn();
    expect(h.sender.pending()).toBe(2);
    expect(h.edits).toEqual([]);
  });
});
