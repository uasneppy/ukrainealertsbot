/**
 * The recording is what lets a night be replayed through the warning logic
 * afterwards. It must never get in the way of that night: a full disk or a
 * bad path is logged, not thrown, and the snapshot passes through untouched.
 */
import { describe, it, expect, vi } from 'vitest';

import { createRecorder } from '../neptun/recorder.js';

const T0 = Date.parse('2026-12-17T20:00:00Z');
const NO_ALERTS = { oblasts: [], raions: [] };
const snap = (threats = [], extra = {}) => ({ threats, alerts: NO_ALERTS, source: 'stream', dataAt: T0, dataAgeMs: 2_000, skewMs: 0, ...extra });
const missile = { id: 'm1', type: 'missile', title: 'Ракета', lat: 50.4, lon: 30.5 };

function setup(options = {}) {
  let clock = T0;
  const files = new Map(); // path → string
  const io = {
    append: vi.fn(async (file, text) => { files.set(file, (files.get(file) ?? '') + text); }),
    size: vi.fn(async (file) => (files.has(file) ? Buffer.byteLength(files.get(file)) : 0)),
    rename: vi.fn(async (from, to) => { files.set(to, files.get(from) ?? ''); files.delete(from); }),
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const recorder = createRecorder({ file: '/data/rec.jsonl', io, now: () => clock, log, ...options });
  const lines = (file = '/data/rec.jsonl') => (files.get(file) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { recorder, io, log, files, lines, advance: (ms) => { clock += ms; } };
}

describe('createRecorder', () => {
  it('hands the snapshot back unchanged, so it can sit in front of the watcher', async () => {
    const { recorder } = setup();
    const s = snap([missile]);
    expect(recorder.snapshot(s)).toBe(s);
    expect(recorder.snapshot(null)).toBe(null);
    await recorder.flush();
  });

  it('writes what the watcher saw as one line with the time it saw it', async () => {
    const { recorder, lines } = setup();
    recorder.snapshot(snap([missile]));
    await recorder.flush();
    expect(lines()).toEqual([{ t: T0, k: 's', d: snap([missile]) }]);
  });

  it('skips a picture that has not changed: only its age differs', async () => {
    const { recorder, lines, advance } = setup();
    recorder.snapshot(snap([missile]));
    advance(5_000);
    recorder.snapshot(snap([missile], { dataAt: T0 + 5_000, dataAgeMs: 1_000 }));
    advance(5_000);
    recorder.snapshot(snap([{ ...missile, lat: 50.5 }]));
    await recorder.flush();
    expect(lines().map((l) => l.t)).toEqual([T0, T0 + 10_000]);
  });

  it('records a gap in the data once, and the data coming back', async () => {
    const { recorder, lines, advance } = setup();
    recorder.snapshot(snap([missile]));
    advance(5_000);
    recorder.snapshot(null);
    advance(5_000);
    recorder.snapshot(null);
    advance(5_000);
    recorder.snapshot(snap([missile]));
    await recorder.flush();
    expect(lines().map((l) => [l.t - T0, l.d === null])).toEqual([[0, false], [5_000, true], [15_000, false]]);
  });

  it('records each channel post once however often the feed returns it', async () => {
    const { recorder, lines, advance } = setup();
    const post = { channel: '@kpszsu', date: '2026-12-17T20:00:01Z', text: 'Зліт МіГ-31К' };
    recorder.posts([post]);
    advance(30_000);
    recorder.posts([post, { ...post, date: '2026-12-17T20:00:20Z', text: 'Пуски ракет' }]);
    await recorder.flush();
    const posts = lines().filter((l) => l.k === 'p');
    expect(posts.map((l) => [l.t - T0, l.d.text])).toEqual([[0, 'Зліт МіГ-31К'], [30_000, 'Пуски ракет']]);
  });

  it('starts a new file when this one is full, keeping one old file', async () => {
    const { recorder, files, lines, advance } = setup({ maxBytes: 400 });
    for (let n = 0; n < 6; n += 1) {
      recorder.snapshot(snap([{ ...missile, lat: 50 + n / 10 }]));
      advance(5_000);
    }
    await recorder.flush();
    expect(files.has('/data/rec.jsonl.1')).toBe(true);
    expect(Buffer.byteLength(files.get('/data/rec.jsonl'))).toBeLessThanOrEqual(400);
    // Nothing is lost at the seam: the newest frame is in the new file.
    expect(lines().at(-1).d.threats[0].lat).toBe(50.5);
  });

  it('counts what is already in the file after a restart', async () => {
    const { recorder, files } = setup({ maxBytes: 300 });
    files.set('/data/rec.jsonl', 'x'.repeat(290) + '\n');
    recorder.snapshot(snap([missile]));
    await recorder.flush();
    expect(files.get('/data/rec.jsonl.1')).toBe('x'.repeat(290) + '\n');
  });

  it('a disk that refuses the write is reported once and never thrown', async () => {
    const { recorder, io, log, advance } = setup();
    io.append.mockImplementation(async () => { throw new Error('ENOSPC'); });
    expect(() => recorder.snapshot(snap([missile]))).not.toThrow();
    advance(5_000);
    recorder.snapshot(snap([]));
    await recorder.flush();
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('a snapshot that cannot be written down does not break the tick', async () => {
    const { recorder } = setup();
    const loop = snap([missile]);
    loop.self = loop;
    expect(recorder.snapshot(loop)).toBe(loop);
    await recorder.flush();
  });

  const live = (extra = {}) => ({ threats: [], facts: [], missing: [], alerts: { ...NO_ALERTS, unknown: false }, source: 'live', dataAt: T0, dataAgeMs: 0, skewMs: 0, ...extra });

  it('keeps facts, missing endpoints and unknown sirens, each a new picture', async () => {
    const { recorder, lines, advance } = setup();
    const fact = { id: 'f1', kind: 'ballistic_threat', at: '2026-12-17T20:00:00Z', place: 'Крим', count: null };
    for (const picture of [
      live(),
      live({ facts: [fact] }),
      live({ facts: [fact], missing: ['drones'] }),
      live({ facts: [fact], missing: ['drones'], alerts: { ...NO_ALERTS, unknown: true } }),
    ]) {
      recorder.snapshot(picture);
      advance(5_000);
    }
    await recorder.flush();
    expect(lines()).toHaveLength(4);
    expect(lines().at(-1).d).toMatchObject({ facts: [fact], missing: ['drones'], alerts: { unknown: true } });
  });
});
