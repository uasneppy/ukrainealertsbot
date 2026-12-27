/**
 * A recorded night, run again through the same warning logic with a clock of
 * its own and nothing to send to. What comes out is what the chats would have
 * been sent, and when — the way to check a change against a real attack
 * before it is deployed.
 */
import { describe, it, expect } from 'vitest';

import { parseRecording, replayRecording, formatReplay } from '../neptun/replay.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const KYIV = resolveRegion('київ');
const NO_ALERTS = { oblasts: [], raions: [] };
const GEO = {
  oblasts: { type: 'FeatureCollection', features: [{
    type: 'Feature',
    properties: { key: 'київська' },
    geometry: { type: 'Polygon', coordinates: [[[29.5, 49.5], [32, 49.5], [32, 51.5], [29.5, 51.5], [29.5, 49.5]]] },
  }] },
  raions: { type: 'FeatureCollection', features: [] },
};
const T0 = Date.parse('2026-12-17T20:00:00Z');
const missile = (extra = {}) => ({ id: 'm1', type: 'missile', title: 'Ракета', lat: 50.45, lon: 30.523, ...extra });
const frame = (dt, threats, extra = {}) => JSON.stringify({ t: T0 + dt, k: 's', d: threats === null ? null : { threats, alerts: NO_ALERTS, source: 'stream', dataAt: T0 + dt, dataAgeMs: 0, skewMs: 0, ...extra } });
const post = (dt, text, channel = '@kpszsu') => JSON.stringify({ t: T0 + dt, k: 'p', d: { channel, date: new Date(T0 + dt).toISOString(), text } });
const run = (lines, options = {}) => replayRecording({ ...parseRecording(lines.join('\n')), regions: [KYIV], geo: GEO, ...options });

describe('parseRecording', () => {
  it('reads frames and posts back in the order of their times', () => {
    const rec = parseRecording([frame(10_000, []), post(5_000, 'x'), frame(0, [])].join('\n'));
    expect(rec.frames.map((f) => f.t - T0)).toEqual([0, 10_000]);
    expect(rec.posts.map((p) => p.t - T0)).toEqual([5_000]);
  });

  it('skips a line cut short by a crash instead of refusing the whole night', () => {
    const rec = parseRecording([frame(0, []), '{"t":17', '', 'not json', frame(5_000, [])].join('\n'));
    expect(rec.frames).toHaveLength(2);
    expect(rec.skipped).toBe(2);
  });
});

describe('replayRecording', () => {
  it('says what would have been sent, at the recorded time rather than now', async () => {
    const { messages } = await run([frame(0, []), frame(20_000, [missile()]), frame(40_000, [missile()])]);
    const threat = messages.filter((m) => m.kind === 'threat');
    expect(threat).toHaveLength(1);
    expect(threat[0].at).toBe(T0 + 20_000);
    expect(threat[0].region).toBe(KYIV.name);
    expect(stripHtml(threat[0].text)).toContain('Ракета');
  });

  it('treats what was on the board at the start as known, like a fresh subscription', async () => {
    const { messages } = await run([frame(0, [missile()]), frame(20_000, [missile()])]);
    expect(messages.filter((m) => m.kind === 'threat')).toHaveLength(0);
  });

  it('keeps the clock running between frames: a confirmation delay ends when it would have', async () => {
    const red = { oblasts: [{ key: 'м. київ', name: 'м. Київ', level: 'red' }], raions: [] };
    const { messages } = await run([
      frame(0, []),
      frame(10_000, [], { alerts: red }),
      frame(60_000, []),
      frame(600_000, []),
    ], { watcherOptions: { confirmOffMs: 30_000 } });
    const alerts = messages.filter((m) => m.kind === 'alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0].at - T0).toBe(10_000);
    // The відбій is confirmed 30 s after the alert left the data (at 60 s),
    // on the watcher's next 8-second beat — as it would be live.
    expect(alerts[1].at - T0).toBeGreaterThanOrEqual(90_000);
    expect(alerts[1].at - T0).toBeLessThan(98_000);
  });

  it('a hole in the recording is a hole in the data, and is announced as one', async () => {
    // Only to regions in the middle of something: here an alert is running.
    const red = { oblasts: [{ key: 'м. київ', name: 'м. Київ', level: 'red' }], raions: [] };
    const { messages } = await run([frame(0, [], { alerts: red }), frame(5_000, null), frame(300_000, [], { alerts: red })]);
    const data = messages.filter((m) => m.kind === 'data');
    expect(data.length).toBeGreaterThanOrEqual(1);
    expect(data[0].at - T0).toBeGreaterThan(45_000);
    expect(data[0].at - T0).toBeLessThan(120_000);
  });

  it('runs the channel posts through the nationwide events too', async () => {
    const { messages } = await run([
      frame(0, []),
      post(0, 'Доброго вечора'),
      post(60_000, '❗️Зліт МіГ-31К. Загроза застосування «Кинджалів» по всій території України'),
      frame(180_000, []),
    ]);
    const events = messages.filter((m) => m.kind === 'event');
    expect(events).toHaveLength(1);
    expect(events[0].at - T0).toBeGreaterThanOrEqual(60_000);
    expect(events[0].at - T0).toBeLessThanOrEqual(60_000 + 30_000);
  });

  it('leaves out the drone pushes unless asked: they are opt-in in the bot too', async () => {
    const drone = { id: 'd1', type: 'uav', title: 'БпЛА', lat: 50.45, lon: 30.523 };
    const lines = [frame(0, []), frame(20_000, [drone]), frame(40_000, [drone])];
    expect((await run(lines)).messages.filter((m) => m.kind === 'drones')).toHaveLength(0);
    expect((await run(lines, { drones: true })).messages.filter((m) => m.kind === 'drones')).toHaveLength(1);
  });

  it('an empty recording is an empty answer, not an error', async () => {
    expect((await run([])).messages).toEqual([]);
  });
});

const liveFrame = (dt, threats, extra = {}) => frame(dt, threats, { source: 'live', facts: [], missing: [], ...extra });
const ballistic = (id, dt = 20_000) => ({
  id, type: 'ballistic', title: 'Балістика', endpoint: 'ballistic-missiles', destination: true,
  lat: 50.45, lon: 30.523, locality: 'Київ', region: 'м. Київ', updatedAt: new Date(T0 + dt).toISOString(),
});

describe('a replay shows sounds, silent messages and edits apart', () => {
  it('tells an attack once with sound and keeps that message up to date by edits', async () => {
    const { messages, edits } = await run([
      liveFrame(0, []),
      liveFrame(20_000, [ballistic('b1')]),
      liveFrame(40_000, [ballistic('b1'), ballistic('b2', 40_000)]),
    ]);
    const attack = messages.filter((m) => m.kind === 'attack');
    expect(attack).toHaveLength(1);
    expect(attack[0]).toMatchObject({ at: T0 + 20_000, silent: false });
    expect(messages.filter((m) => m.kind === 'threat')).toHaveLength(0);
    const second = edits.find((edit) => stripHtml(edit.text).includes('×2'));
    expect(second.at).toBeGreaterThanOrEqual(T0 + 40_000);
    expect(second.at).toBeLessThanOrEqual(T0 + 50_000);
  });

  it('tells a launch aimed elsewhere without sound', async () => {
    const kharkiv = { ...ballistic('b1'), lat: 49.99, lon: 36.23, locality: 'Харків', region: 'Харківська область' };
    const { messages } = await run([liveFrame(0, []), liveFrame(20_000, [kharkiv])]);
    expect(messages.filter((m) => m.kind === 'attack').map((m) => m.silent)).toEqual([true]);
  });

  it('counts an attack for every region of the chat, in one message', async () => {
    const { messages } = await run(
      [liveFrame(0, []), liveFrame(20_000, [ballistic('b1')])],
      { regions: [KYIV, resolveRegion('київська область')] },
    );
    expect(messages.filter((m) => m.kind === 'attack')).toHaveLength(1);
  });

  it('a post goes to the attack, not out as an event of its own, and Kontur facts are announced', async () => {
    const { messages } = await run([
      liveFrame(0, []),
      post(0, 'Доброго вечора'),
      post(60_000, 'Загроза балістики!'),
      liveFrame(120_000, [], { facts: [{ id: 'u1', kind: 'uav_launch', at: new Date(T0 + 120_000).toISOString(), place: 'Курськ', count: 6 }] }),
    ]);
    expect(messages.filter((m) => m.kind === 'attack')).toHaveLength(1);
    const events = messages.filter((m) => m.kind === 'event');
    expect(events).toHaveLength(1);
    expect(stripHtml(events[0].text)).toContain('Курськ');
  });

  it('marks a launch count at night as silent', async () => {
    // 22:00 by the frame is midnight in Kyiv.
    const night = Date.parse('2026-12-17T22:00:00Z');
    const line = (entry) => JSON.stringify(entry);
    const fact = { id: 'u1', kind: 'uav_launch', at: new Date(night + 20_000).toISOString(), place: 'Курськ', count: 6 };
    const { messages } = await run([
      line({ t: night, k: 's', d: { threats: [], facts: [], missing: [], alerts: NO_ALERTS, source: 'live' } }),
      line({ t: night + 20_000, k: 's', d: { threats: [], facts: [fact], missing: [], alerts: NO_ALERTS, source: 'live' } }),
    ]);
    expect(messages.map((m) => m.silent)).toEqual([true]);
  });

  it('still replays an old recording, with no facts, no missing and another source', async () => {
    const old = (dt, threats) => frame(dt, threats, { source: 'api' });
    const { messages } = await run([old(0, []), old(20_000, [missile()]), old(40_000, [missile()])]);
    expect(messages.filter((m) => m.kind === 'threat')).toHaveLength(1);
  });
});

describe('formatReplay', () => {
  it('prints Kyiv time, the region and the message as a chat would read it', () => {
    const out = formatReplay([{ at: T0 + 20_000, kind: 'threat', region: 'Київ', text: '⚠️ <b>Ракета — Київ</b>\nдругий рядок' }]);
    expect(out).toContain('22:00:20');
    expect(out).toContain('[threat] Київ');
    expect(out).toContain('⚠️ Ракета — Київ');
    expect(out).not.toContain('<b>');
  });

  it('marks sound, silence and edits, in the order of their times', () => {
    const out = formatReplay(
      [{ at: T0, kind: 'attack', region: '', text: 'перше', silent: false }, { at: T0 + 20_000, kind: 'event', region: '', text: 'тихе', silent: true }],
      [{ at: T0 + 10_000, text: 'виправлене' }],
    );
    const heads = out.split('\n').filter((line) => !line.startsWith(' ') && line);
    expect(heads).toEqual(['22:00:00  🔔 [attack]', '22:00:10  ✏️ [редагування]', '22:00:20  🔇 [event]']);
  });

  it('says so when nothing would have been sent', () => {
    expect(formatReplay([])).toContain('нічого');
  });
});
