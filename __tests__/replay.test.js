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

describe('formatReplay', () => {
  it('prints Kyiv time, the region and the message as a chat would read it', () => {
    const out = formatReplay([{ at: T0 + 20_000, kind: 'threat', region: 'Київ', text: '⚠️ <b>Ракета — Київ</b>\nдругий рядок' }]);
    expect(out).toContain('22:00:20');
    expect(out).toContain('[threat] Київ');
    expect(out).toContain('⚠️ Ракета — Київ');
    expect(out).not.toContain('<b>');
  });

  it('says so when nothing would have been sent', () => {
    expect(formatReplay([])).toContain('нічого');
  });
});
