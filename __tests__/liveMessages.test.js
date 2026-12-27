/**
 * One message per attack, kept current. A warning used to stay in the chat
 * exactly as it was sent: «наближається, 90 км» was still there an hour after
 * the missile had passed, and nothing ever said what became of it.
 *
 * The rule that keeps this safe: an edit makes no sound, so it may only say
 * less urgent or equal things. Anything that grows goes out as a new message
 * (the watcher does that); edits must never get in the way of those.
 */
import { describe, it, expect, vi } from 'vitest';

import { createLiveMessages, formatLiveBoard, liveMessagesEnabled, trackSent } from '../neptun/liveMessages.js';

const REGION = { name: 'Київ', cacheKey: 'київ' };
const T0 = Date.parse('2026-12-17T20:00:00Z');
const target = (extra = {}) => ({
  id: 'm1', type: 'missile', name: 'Ракета', emoji: '🚀', count: 1, stage: 'near', state: 'active',
  etaMin: 6, estimated: false, distanceKm: 90, direction: 'північний схід', locality: '', destination: false, ...extra,
});

function setup(options = {}) {
  let clock = T0;
  const edits = [];
  const edit = vi.fn(async (call) => { edits.push(call); });
  const live = createLiveMessages({ edit, now: () => clock, log: { warn() {}, error() {} }, ...options });
  return { live, edit, edits, advance: (ms) => { clock += ms; }, now: () => clock };
}

const track = (live, extra = {}) =>
  live.track({ chatId: 1, region: REGION.cacheKey, messageId: 77, text: '⚠️ 🚀 <b>Ракета — Київ</b>', ids: ['m1'], ...extra });

describe('formatLiveBoard', () => {
  it('does not say «наближається» about a target whose course is unknown', () => {
    const board = formatLiveBoard({ targets: [target({ etaMin: undefined, courseUnknown: true })], at: T0 });
    expect(board).toContain('🚀 Ракета: курс невідомий, ~90 км');
    expect(board).not.toContain('наближається');
  });

  it('says where each target is now and when that was true', () => {
    const board = formatLiveBoard({ targets: [target(), target({ id: 'k', name: 'КАБ', emoji: '💣', stage: 'in', etaMin: undefined, distanceKm: null })], at: T0 });
    expect(board).toContain('Оновлено: 22:00');
    expect(board).toContain('🚀 Ракета: наближається, ~90 км, підліт ≈ 6 хв');
    expect(board).toContain('💣 КАБ: у регіоні');
  });

  it('marks an arrival time that was worked out, not reported', () => {
    expect(formatLiveBoard({ targets: [target({ estimated: true })], at: T0 })).toContain('(оцінка)');
  });

  it('never calls a vanished target destroyed', () => {
    const board = formatLiveBoard({ targets: [target({ state: 'gone' }), target({ id: 'b', state: 'passed' })], at: T0 });
    expect(board).toContain('Ракета: зникла з даних');
    expect(board).toContain('Ракета: ціль пройшла');
    expect(board).not.toMatch(/збит|знищен/);
  });

  it('closes without sounding like an all-clear', () => {
    const board = formatLiveBoard({ targets: [target({ state: 'gone' })], at: T0, final: true });
    expect(board).toContain('Це не відбій');
  });

  it('escapes feed text', () => {
    expect(formatLiveBoard({ targets: [target({ name: '<b>x</b>' })], at: T0 })).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('createLiveMessages', () => {
  it('edits the delivered warning in place when the picture changes', async () => {
    const { live, edits, advance } = setup();
    track(live);
    advance(25_000);

    await live.update({ region: REGION, chatIds: [1], targets: [target({ stage: 'in', distanceKm: null, etaMin: undefined })], at: T0 + 25_000 });

    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ chatId: 1, messageId: 77 });
    expect(edits[0].text.startsWith('⚠️ 🚀 <b>Ракета — Київ</b>')).toBe(true);
    expect(edits[0].text).toContain('Ракета: у регіоні');
  });

  it('does not edit a message that would say the same thing', async () => {
    const { live, edit, advance } = setup();
    track(live);
    advance(25_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target()], at: T0 + 25_000 });
    advance(25_000);
    // Only the "updated at" stamp would differ.
    await live.update({ region: REGION, chatIds: [1], targets: [target()], at: T0 + 50_000 });
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('leaves at least minEditMs between edits of one message', async () => {
    const { live, edit, advance } = setup({ minEditMs: 20_000 });
    track(live);
    advance(21_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 5 })], at: T0 + 21_000 });
    advance(5_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 4 })], at: T0 + 26_000 });
    expect(edit).toHaveBeenCalledTimes(1);
    advance(16_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 4 })], at: T0 + 42_000 });
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it('writes the ending once every target it announced is gone, then lets go', async () => {
    const { live, edits, edit, advance } = setup();
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ state: 'passed' })], at: T0 + 30_000 });

    expect(edits.at(-1).text).toContain('Ракета: ціль пройшла');
    expect(edits.at(-1).text).toContain('Це не відбій');
    expect(live.size()).toBe(0);

    advance(60_000);
    await live.update({ region: REGION, chatIds: [1], targets: [], at: T0 + 90_000 });
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('writes the ending even right after an edit: it is the last word on the message', async () => {
    const { live, edit, advance } = setup({ minEditMs: 20_000 });
    track(live);
    advance(21_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 21_000 });
    advance(3_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ state: 'gone' })], at: T0 + 24_000 });
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it('treats a target the watcher no longer lists as gone from the data', async () => {
    const { live, edits, advance } = setup();
    track(live);
    advance(25_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 3 })], at: T0 + 25_000 });
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [], at: T0 + 55_000 });
    expect(edits.at(-1).text).toContain('Ракета: зникла з даних');
  });

  it('does not close a fresh warning on a picture taken before it was delivered', async () => {
    // The warning is sent after the tick that produced it; the same tick,
    // replayed, has nothing to say about a message that did not exist yet.
    const { live, edit, advance } = setup();
    advance(10_000);
    track(live);
    await live.update({ region: REGION, chatIds: [1], targets: [], at: T0 + 5_000 });
    advance(5_000);
    await live.update({ region: REGION, chatIds: [1], targets: [], at: T0 + 15_000 });
    expect(edit).not.toHaveBeenCalled();
    expect(live.size()).toBe(1);
  });

  it('retries an ending that had to wait, with no new tick to carry it', async () => {
    let busy = false;
    const { live, edits, advance } = setup({ busy: () => busy });
    track(live);
    advance(25_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 3 })], at: T0 + 25_000 });
    busy = true;
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ state: 'gone' })], at: T0 + 55_000 });
    expect(edits).toHaveLength(1);
    busy = false;
    advance(5_000);
    await live.flush();
    expect(edits.at(-1).text).toContain('Ракета: зникла з даних');
    expect(live.size()).toBe(0);
  });

  it('shows a chat only the targets it was told about', async () => {
    // A calm-mode chat was never warned about the far one; its message must
    // not grow a line it has no warning for.
    const { live, edits, advance } = setup();
    track(live);
    advance(30_000);
    await live.update({
      region: REGION, chatIds: [1],
      targets: [target({ etaMin: 3 }), target({ id: 'far', name: 'Балістика', emoji: '☄️', stage: 'far' })],
      at: T0 + 30_000,
    });
    expect(edits[0].text).not.toContain('Балістика');
  });

  it('hands the board to the newer warning and points the older one at it', async () => {
    const { live, edits, advance } = setup();
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 3 })], at: T0 + 30_000 });

    live.track({ chatId: 1, region: REGION.cacheKey, messageId: 78, text: '🚨 🚀 <b>Ракета — Київ</b>', ids: ['m1'] });
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ stage: 'in', distanceKm: null, etaMin: undefined })], at: T0 + 60_000 });

    const older = edits.filter((e) => e.messageId === 77).at(-1);
    const newer = edits.filter((e) => e.messageId === 78).at(-1);
    expect(older.text).toContain('новішому повідомленні');
    expect(newer.text).toContain('Ракета: у регіоні');
    expect(live.size()).toBe(1);
  });

  it('carries earlier targets over to the newer message', async () => {
    const { live, edits, advance } = setup();
    track(live);
    live.track({ chatId: 1, region: REGION.cacheKey, messageId: 78, text: 'другий', ids: ['k1'] });
    advance(30_000);
    await live.update({
      region: REGION, chatIds: [1],
      targets: [target({ etaMin: 2 }), target({ id: 'k1', name: 'КАБ', emoji: '💣', stage: 'in', distanceKm: null, etaMin: undefined })],
      at: T0 + 30_000,
    });
    const newer = edits.filter((e) => e.messageId === 78).at(-1);
    expect(newer.text).toContain('Ракета');
    expect(newer.text).toContain('КАБ');
  });

  it('stays out of the way while warnings are waiting to be sent', async () => {
    let busy = true;
    const { live, edit, advance } = setup({ busy: () => busy });
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 30_000 });
    expect(edit).not.toHaveBeenCalled();
    busy = false;
    advance(8_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 38_000 });
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('spends a limited number of edits per second across all chats', async () => {
    const { live, edit, advance } = setup({ maxEditsPerSec: 2 });
    for (const chatId of [1, 2, 3, 4, 5]) track(live, { chatId, messageId: 100 + chatId });
    advance(30_000);
    const tick = { region: REGION, chatIds: [1, 2, 3, 4, 5], targets: [target({ etaMin: 2 })] };
    await live.update({ ...tick, at: T0 + 30_000 });
    expect(edit).toHaveBeenCalledTimes(2);
    advance(1_000);
    await live.update({ ...tick, at: T0 + 31_000 });
    expect(edit).toHaveBeenCalledTimes(4);
    advance(1_000);
    await live.update({ ...tick, at: T0 + 32_000 });
    expect(edit).toHaveBeenCalledTimes(5);
  });

  it('stops all edits for as long as Telegram asks', async () => {
    const { live, edit, advance } = setup();
    edit.mockImplementationOnce(async () => {
      const err = new Error('Too Many Requests');
      err.response = { statusCode: 429, body: { parameters: { retry_after: 30 } } };
      throw err;
    });
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 30_000 });
    advance(20_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 1 })], at: T0 + 50_000 });
    expect(edit).toHaveBeenCalledTimes(1);
    advance(45_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 1 })], at: T0 + 95_000 });
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it('lets go of a message Telegram will not let it edit', async () => {
    const { live, edit, advance } = setup();
    edit.mockImplementationOnce(async () => {
      const err = new Error('Bad Request: message to edit not found');
      err.response = { statusCode: 400, body: { description: 'Bad Request: message to edit not found' } };
      throw err;
    });
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 30_000 });
    expect(live.size()).toBe(0);
  });

  it('treats "not modified" as done, not as a failure', async () => {
    const { live, edit, advance } = setup();
    edit.mockImplementationOnce(async () => {
      const err = new Error('Bad Request: message is not modified');
      err.response = { statusCode: 400, body: { description: 'Bad Request: message is not modified' } };
      throw err;
    });
    track(live);
    advance(30_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ etaMin: 2 })], at: T0 + 30_000 });
    expect(live.size()).toBe(1);
  });

  it('drops a message it has followed for too long', async () => {
    const { live, edit, advance } = setup({ maxAgeMs: 60 * 60_000 });
    track(live);
    advance(61 * 60_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target()], at: T0 + 61 * 60_000 });
    expect(edit).not.toHaveBeenCalled();
    expect(live.size()).toBe(0);
  });

  it('ignores a delivery it cannot follow', () => {
    const { live } = setup();
    live.track({ chatId: 1, region: REGION.cacheKey, messageId: undefined, text: 'x', ids: ['m1'] });
    live.track({ chatId: 1, region: REGION.cacheKey, messageId: 5, text: 'x', ids: [] });
    expect(live.size()).toBe(0);
  });
});

describe('liveMessagesEnabled', () => {
  it('is off unless asked for: an edited warning is a new behaviour for every chat', () => {
    for (const value of [undefined, null, '', '0', 'off', 'false', 'no', 'maybe']) {
      expect(liveMessagesEnabled(value)).toBe(false);
    }
    for (const value of ['1', 'on', 'true', 'yes', ' ON ']) {
      expect(liveMessagesEnabled(value)).toBe(true);
    }
  });
});

describe('targets the watcher does not describe', () => {
  // Found by running the bot against a scripted attack: a drone warning was
  // followed like a missile one, the watcher's picture never lists drones, and
  // fifteen seconds later the board said «Ціль: зникла з даних» for two drones
  // that were still over the city.
  it('never calls a target gone that it was never shown', async () => {
    const { live, edits, advance } = setup();
    track(live, { ids: ['m1', 'd1'] });
    for (let n = 1; n <= 4; n += 1) {
      advance(25_000);
      await live.update({ region: REGION, chatIds: [1], targets: [target({ distanceKm: 90 - n * 10 })], at: T0 + n * 25_000 });
    }
    expect(edits.length).toBeGreaterThan(0);
    for (const call of edits) {
      expect(call.text).not.toContain('Ціль');
      expect(call.text).not.toContain('зникла з даних');
    }
  });

  it('closes on the targets it was shown, without a line for the other', async () => {
    const { live, edits, advance } = setup();
    track(live, { ids: ['m1', 'd1'] });
    advance(25_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target({ state: 'gone' })], at: T0 + 25_000 });
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain('Ракета: зникла з даних');
    expect(edits[0].text).not.toContain('Ціль');
  });

  it('leaves a message alone when none of its targets is ever described', async () => {
    const { live, edits, advance } = setup();
    track(live, { ids: ['d1', 'd2'] });
    for (let n = 1; n <= 4; n += 1) {
      advance(25_000);
      await live.update({ region: REGION, chatIds: [1], targets: [], at: T0 + n * 25_000 });
    }
    expect(edits).toHaveLength(0);
  });
});

describe('trackSent', () => {
  const sent = (meta) => ({ chatId: 1, text: '⚠️ 🚀 <b>Ракета — Київ</b>', meta });

  it('follows a delivered target warning by the id Telegram gave it', async () => {
    const { live, edits, advance } = setup();
    expect(trackSent(live, sent({ kind: 'threat', region: REGION.cacheKey, ids: ['m1'] }), { message_id: 501 })).toBe(true);
    advance(25_000);
    await live.update({ region: REGION, chatIds: [1], targets: [target()], at: T0 + 25_000 });
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ chatId: 1, messageId: 501 });
  });

  it('leaves every other message alone', () => {
    const { live } = setup();
    expect(trackSent(live, sent({ kind: 'alert', region: REGION.cacheKey, active: true }), { message_id: 1 })).toBe(false);
    expect(trackSent(live, sent(null), { message_id: 1 })).toBe(false);
    expect(trackSent(live, sent({ kind: 'threat', region: REGION.cacheKey, ids: [] }), { message_id: 1 })).toBe(false);
    expect(trackSent(live, sent({ kind: 'threat', region: REGION.cacheKey, ids: ['m1'] }), undefined)).toBe(false);
    expect(trackSent(live, sent({ kind: 'threat', ids: ['m1'] }), { message_id: 1 })).toBe(false);
    expect(trackSent(live, sent({ kind: 'threat', region: REGION.cacheKey, ids: ['d1'], live: false }), { message_id: 1 })).toBe(false);
    expect(live.size()).toBe(0);
  });
});

// A siren line frozen in an edited message would say «не оголошена» long after
// the siren went on.
describe('the siren line in an edited message', () => {
  const OFF = 'Офіційна тривога у ваших регіонах не оголошена.';
  const ON = '🔴 Офіційна тривога: Київ, з 22:00';
  const text = `⚠️ <b>Ракета — Київ</b>\n${OFF}\n\n🗺 Мапа`;
  const tick = (siren, at, extra = {}) => ({ region: REGION, chatIds: [1], targets: [target(extra)], at, siren });
  const start = () => {
    const h = setup();
    expect(trackSent(h.live, { chatId: 1, text, meta: { kind: 'threat', region: REGION.cacheKey, ids: ['m1'], siren: OFF } }, { message_id: 5 })).toBe(true);
    return h;
  };

  it('says what is true at the edit, and an edit is due when only the siren changes', async () => {
    const { live, edits, advance, now } = start();
    advance(25_000);
    await live.update(tick(OFF, now()));
    advance(25_000);
    await live.update(tick(ON, now()));
    expect(edits).toHaveLength(2);
    expect(edits[1].text).toContain(`<b>Ракета — Київ</b>\n${ON}\n\n🗺 Мапа`);
    expect(edits[1].text).not.toContain(OFF);
  });

  it('is left out of a message handed over to a newer one', async () => {
    const { live, edits, advance, now } = start();
    advance(25_000);
    await live.update(tick(OFF, now()));
    live.track({ chatId: 1, region: REGION.cacheKey, messageId: 6, text, ids: ['m2'], siren: OFF });
    advance(25_000);
    await live.update(tick(ON, now()));
    const old = edits.filter((e) => e.messageId === 5).at(-1).text;
    expect(old).toContain('Далі — у новішому повідомленні нижче.');
    expect(old).not.toContain('Офіційна тривога');
  });

  it('says a target it cannot see is not seen, not that it is still approaching', () => {
    const board = formatLiveBoard({ targets: [target({ unseen: true, etaMin: undefined, distanceKm: null })], at: T0 });
    expect(board).toContain('Ракета: дані про цілі недоступні');
    expect(board).not.toContain('наближається');
  });
});

describe('an editor shared with the attack messages', () => {
  it('edits the board through it, and waits while it is not ready', async () => {
    let ready = false;
    const editor = { ready: () => ready, take: () => true, attempt: vi.fn(async () => 'ok') };
    let clock = 1_000_000;
    const live = createLiveMessages({ editor, now: () => clock, log: { warn() {}, error() {} } });
    live.track({ chatId: 1, region: 'kyiv', messageId: 5, text: 'warning', ids: ['a'] });
    const tick = () => {
      clock += 60_000;
      return live.update({ region: 'kyiv', targets: [{ id: 'a', state: 'active', name: 'Ракета', count: 1 }], at: clock });
    };
    await tick();
    expect(editor.attempt).not.toHaveBeenCalled();
    ready = true;
    await tick();
    expect(editor.attempt).toHaveBeenCalledWith(expect.objectContaining({ chatId: 1, messageId: 5 }));
  });
});
