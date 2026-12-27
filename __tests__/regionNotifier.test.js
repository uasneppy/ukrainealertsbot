/**
 * From a watcher event to the messages each chat gets: tiers against the
 * chat's mode, opt-in drones, one data notice per chat, and "told" meaning
 * delivered.
 */
import { describe, it, expect } from 'vitest';

import { createRegionNotifier } from '../neptun/regionNotifier.js';
import { createChatNotifier } from '../neptun/chatNotifier.js';
import { createTargetDedupe } from '../neptun/targetDedupe.js';
import { PRIORITY } from '../telegramSender.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';
import { alertRoute, advisoryRoute, threatRoute } from '../bot.js';

const KYIV = resolveRegion('київ');
const OBLAST = resolveRegion('київська область');

const threat = (id, type = 'missile', extra = {}) => ({
  id, type, title: type === 'kab' ? 'КАБ' : type === 'uav' ? 'БпЛА' : 'Ракета', name: 'Ракета', emoji: '🚀',
  count: 1, distanceKm: 40, direction: 'на північ', locality: 'Васильків', inRegion: false, ...extra,
});
const item = (id, stage, tier, extra = {}) => ({ stage, tier, threat: threat(id, extra.type ?? 'missile', extra.threat), ...(extra.etaMin ? { etaMin: extra.etaMin } : {}) });

function make({ settings = {}, modes = {}, results = {}, targetTtlMs = undefined } = {}) {
  const sent = [];
  const undelivered = [];
  const pending = [];
  const chatNotifier = createChatNotifier({
    sendTo: (chatId, text, opts) => {
      sent.push({ chatId, text: stripHtml(text), opts });
      const outcome = Promise.resolve(results[chatId] ?? 'sent');
      pending.push(outcome);
      return outcome;
    },
    getSettings: (chatId) => ({ alert: true, yellow: true, targets: true, ballistic: true, drones: false, ...(settings[chatId] ?? {}) }),
    onUndelivered: (info) => undelivered.push(info),
  });
  const notify = createRegionNotifier({
    chatNotifier,
    targetDedupe: createTargetDedupe(),
    getMode: (chatId) => modes[chatId] ?? 'standard',
    routes: { alertRoute, advisoryRoute, threatRoute },
    targetTtlMs,
  });
  const settle = async () => { await Promise.all(pending); await new Promise((r) => setTimeout(r, 0)); };
  return { notify, sent, undelivered, settle };
}

describe('threat events', () => {
  const event = () => ({
    kind: 'threat', region: KYIV, chatIds: ['calm', 'std', 'max'],
    events: [item('a', 'in', 'calm', { threat: { inRegion: true } }), item('b', 'near', 'standard', { etaMin: 6 }), item('c', 'far', 'max', { etaMin: 18 })],
  });

  it('gives each chat the targets its mode asks for', () => {
    const { notify, sent } = make({ modes: { calm: 'calm', max: 'max' } });
    notify(event());
    const of = (chatId) => sent.find((m) => m.chatId === chatId).text;
    expect(sent).toHaveLength(3);
    expect(of('calm')).not.toContain('наближається');
    expect(of('std')).toContain('наближається');
    expect(of('std')).not.toContain('ще далеко');
    expect(of('max')).toContain('ще далеко');
  });

  it('sends nothing to a chat whose mode filters every target out', () => {
    const { notify, sent } = make({ modes: { calm: 'calm' } });
    notify({ kind: 'threat', region: KYIV, chatIds: ['calm', 'std'], events: [item('b', 'near', 'standard', { etaMin: 6 })] });
    expect(sent.map((m) => m.chatId)).toEqual(['std']);
  });

  it('queues with the target priority, a lifetime by type, an urgency and the ids it speaks of', () => {
    const { notify, sent } = make();
    notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [item('m', 'near', 'standard', { etaMin: 4 }), item('bal', 'near', 'calm', { type: 'ballistic' })] });
    expect(sent).toHaveLength(2);
    const ballistic = sent.find((m) => m.opts.meta.ids.includes('bal'));
    const cruise = sent.find((m) => m.opts.meta.ids.includes('m'));
    expect(ballistic.opts).toMatchObject({ priority: PRIORITY.target, ttlMs: 60_000, meta: { kind: 'threat', region: KYIV.cacheKey } });
    expect(cruise.opts.ttlMs).toBe(180_000);
    expect(ballistic.opts.urgency).toBeLessThan(cruise.opts.urgency);
  });

  it('honours TARGET_TTL_MS for every type, with 0 meaning never drop', () => {
    const fixed = make({ targetTtlMs: 45_000 });
    fixed.notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    expect(fixed.sent[0].opts.ttlMs).toBe(45_000);
    const never = make({ targetTtlMs: 0 });
    never.notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    expect(never.sent[0].opts.ttlMs).toBeNull();
  });

  it('says a target once to a chat that follows both the city and its oblast', () => {
    const { notify, sent } = make();
    notify({ kind: 'threat', region: OBLAST, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    expect(sent).toHaveLength(1);
  });

  // A3: the first message expired in the queue — the chat heard nothing, so
  // the next region's word about the same missile must still reach it.
  it('does not count a target as told when its message was never delivered', async () => {
    const { notify, sent, undelivered, settle } = make({ results: { 1: 'expired' } });
    notify({ kind: 'threat', region: OBLAST, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    await settle();
    notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [item('m', 'near', 'standard')] });
    expect(sent).toHaveLength(2);
    expect(undelivered[0]).toMatchObject({ chatId: '1', result: 'expired', context: { region: OBLAST, kind: 'threat' } });
  });

  it('sends the held-back KAB count on its own when the window ends with nothing new', () => {
    const { notify, sent } = make({ modes: { calm: 'calm' } });
    notify({ kind: 'threat', region: OBLAST, chatIds: ['calm', 'std'], events: [], heldKab: 3 });
    expect(sent).toHaveLength(2);
    expect(sent[0].text).toContain('ще 3 КАБ');
    expect(sent[0].opts.meta).toMatchObject({ kind: 'threat', ids: [] });
  });

  it('still says the held-back count to a chat that already heard every new target', () => {
    const { notify, sent } = make();
    const kabEvent = item('k', 'in', 'calm', { type: 'kab', threat: { inRegion: true } });
    notify({ kind: 'threat', region: KYIV, chatIds: ['1'], events: [kabEvent] });
    notify({ kind: 'threat', region: OBLAST, chatIds: ['1'], events: [kabEvent], heldKab: 4 });
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain('ще 4 КАБ');
  });

  it('attaches the held-back count only to the message that has KABs', () => {
    const { notify, sent } = make();
    notify({
      kind: 'threat', region: OBLAST, chatIds: ['1'], heldKab: 2,
      events: [item('k', 'in', 'calm', { type: 'kab', threat: { inRegion: true } }), item('bal', 'near', 'calm', { type: 'ballistic' })],
    });
    const kabMessage = sent.find((m) => m.opts.meta.ids.includes('k'));
    const ballistic = sent.find((m) => m.opts.meta.ids.includes('bal'));
    expect(kabMessage.text).toContain('2 КАБ');
    expect(ballistic.text).not.toContain('КАБ по області');
  });
});

describe('drone events', () => {
  const event = () => ({
    kind: 'drones', region: KYIV, chatIds: ['off', 'on'],
    events: [{ stage: 'in', tier: 'standard', threat: threat('d1', 'uav', { emoji: '🛵', name: 'БпЛА', distanceKm: 12 }) }],
  });

  it('reach only the chats that switched them on', () => {
    const { notify, sent } = make({ settings: { on: { drones: true } } });
    notify(event());
    expect(sent.map((m) => m.chatId)).toEqual(['on']);
    expect(sent[0].text).toContain('БпЛА');
    expect(sent[0].opts).toMatchObject({ priority: PRIORITY.target, ttlMs: 180_000 });
  });

  it('are checked against the present like any target, but not followed by a live message', () => {
    // The watcher's live picture lists missiles, not drones.
    const { notify, sent } = make({ settings: { on: { drones: true } } });
    notify(event());
    notify({ kind: 'threat', region: KYIV, chatIds: ['on'], events: [item('m', 'near', 'standard', { etaMin: 5 })] });
    expect(sent[0].opts.meta).toMatchObject({ kind: 'threat', ids: ['d1'], live: false });
    expect(sent[1].opts.meta).toMatchObject({ kind: 'threat', ids: ['m'] });
    expect(sent[1].opts.meta.live).not.toBe(false);
  });

  it('go after missiles in the queue', () => {
    const { notify, sent } = make({ settings: { on: { drones: true } } });
    notify(event());
    notify({ kind: 'threat', region: KYIV, chatIds: ['on'], events: [item('m', 'far', 'max', { etaMin: 20 })] });
    const drone = sent[0].opts.urgency;
    const missileFar = 200 + 70 + 20;
    expect(drone).toBeGreaterThan(missileFar);
  });
});

describe('data events', () => {
  it('tell a chat once, naming all of its affected regions', () => {
    const { notify, sent } = make();
    notify({
      kind: 'data', state: 'lost', since: 0,
      regions: [{ region: KYIV, chatIds: ['1', '2'] }, { region: OBLAST, chatIds: ['1'] }],
    });
    expect(sent).toHaveLength(2);
    const one = sent.find((m) => m.chatId === '1').text;
    expect(one).toContain('Дані про цілі недоступні');
    expect(one).toContain(KYIV.name);
    expect(one).toContain(OBLAST.name);
    expect(sent.find((m) => m.chatId === '2').text).not.toContain(OBLAST.name);
  });

  it('skip a chat that wants only alerts — it was not relying on target data', () => {
    const { notify, sent } = make({ settings: { 2: { targets: false, ballistic: false } } });
    notify({ kind: 'data', state: 'lost', since: 0, regions: [{ region: KYIV, chatIds: ['1', '2'] }] });
    expect(sent.map((m) => m.chatId)).toEqual(['1']);
  });

  it('say when the data is back, however soon after the loss', () => {
    const { notify, sent } = make();
    notify({ kind: 'data', state: 'lost', since: 0, regions: [{ region: KYIV, chatIds: ['1'] }] });
    notify({ kind: 'data', state: 'restored', since: 0, regions: [{ region: KYIV, chatIds: ['1'] }] });
    notify({ kind: 'data', state: 'lost', since: 0, regions: [{ region: KYIV, chatIds: ['1'] }] });
    expect(sent).toHaveLength(3);
    expect(sent[1].text).toContain('відновились');
  });
});

describe('alert events', () => {
  it('carry what they claim, so a queued one can be checked before it is sent', () => {
    const { notify, sent } = make();
    notify({ kind: 'alert', region: KYIV, active: true, level: 'red', chatIds: ['1'], status: null });
    expect(sent[0].opts).toMatchObject({ priority: PRIORITY.alert, meta: { kind: 'alert', region: KYIV.cacheKey, active: true } });
  });

  it('say what is still in the air at the all-clear', () => {
    const { notify, sent } = make();
    notify({ kind: 'alert', region: KYIV, active: false, peakLevel: 'red', chatIds: ['1'], status: null, remaining: { inRegion: 0, near: 2 } });
    expect(sent[0].text).toContain('Відбій');
    expect(sent[0].text).toContain('поблизу ще 2');
  });
});

describe('advisory events', () => {
  const advisory = (tier, nearby) => ({
    kind: 'advisory', region: KYIV, chatIds: ['calm', 'std', 'max'],
    events: [{ tier, ...(nearby ? { nearby } : {}), threat: threat('adv', 'ballistic', { title: 'Загроза балістики', locality: 'Біла Церква', advisory: true }) }],
  });

  it('for the region itself reach every mode', () => {
    const { notify, sent } = make({ modes: { calm: 'calm', max: 'max' } });
    notify(advisory('calm'));
    expect(sent).toHaveLength(3);
  });

  it('declared next door reach only the modes that asked to hear further out', () => {
    const { notify, sent } = make({ modes: { calm: 'calm', max: 'max' } });
    notify(advisory('max', true));
    expect(sent.map((m) => m.chatId)).toEqual(['max']);
  });
});

describe('two sources', () => {
  it('tell of lost sirens only chats that have «Тривога / відбій» on', () => {
    const { notify, sent } = make({ settings: { 2: { alert: false }, 3: { targets: false, ballistic: false } } });
    notify({ kind: 'data', source: 'alerts', missing: [], state: 'lost', regions: [{ region: KYIV, chatIds: ['1', '2', '3'] }] });
    expect(sent.map((m) => m.chatId)).toEqual(['1', '3']);
    expect(sent[0].text).toContain('Дані про офіційну тривогу недоступні');
  });

  it('name the missing kind of target', () => {
    const { notify, sent } = make();
    notify({ kind: 'data', source: 'targets', missing: ['guided-bombs'], state: 'lost', regions: [{ region: KYIV, chatIds: ['1'] }] });
    expect(sent[0].text).toContain('Дані про КАБ і крилаті ракети недоступні');
  });

  it('put the siren on a target and a drone message, and on what the message carries', () => {
    const { notify, sent } = make({ settings: { 1: { drones: true } } });
    const status = { region: KYIV, alertUnknown: true };
    notify({ kind: 'threat', region: KYIV, chatIds: ['1'], status, events: [item('m', 'near', 'standard')] });
    notify({ kind: 'drones', region: KYIV, chatIds: ['1'], status, events: [{ stage: 'in', tier: 'standard', threat: threat('d', 'uav') }] });
    expect(sent).toHaveLength(2);
    for (const message of sent) {
      expect(message.text).toContain('Дані про офіційну тривогу недоступні.');
      expect(message.opts.meta.siren).toBe('Дані про офіційну тривогу недоступні.');
    }
  });
});
