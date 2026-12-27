/**
 * The strike of 26 December, run through the whole warning logic: one attack
 * must not flood a chat, and no chat may be told less than it needs.
 *
 * The posts in the fixture are the real ones; its targets and sirens are made
 * up (see the fixture's first line). Times here are UTC, two hours behind Kyiv.
 * "Sound" is a message that rings, the siren's own aside.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';

import { parseRecording, replayRecording } from '../neptun/replay.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';
import { KONTUR_ENDPOINTS } from '../sources/konturApi.js';

const geo = Object.fromEntries(['oblasts', 'raions'].map((name) => [
  name, JSON.parse(fs.readFileSync(new URL(`../neptun/boundaries/${name}.geojson`, import.meta.url))),
]));
const night = parseRecording(fs.readFileSync(new URL('./fixtures/raid-2026-12-26.jsonl', import.meta.url), 'utf8'));

const utc = (time) => Date.parse(`2026-12-${time}Z`);
const WAVES = [[utc('25T22:00:00'), utc('25T23:30:00')], [utc('25T23:30:00'), utc('26T02:00:00')]];
/** From each stand-down of @kpszsu to the next real threat, or to the end. */
const STOOD_DOWN = [[utc('25T22:53:29'), utc('26T00:11:28')], [utc('26T00:47:00'), utc('26T02:00:00')]];
const KHARKIV_HITS = [[utc('25T22:33:00'), utc('25T22:36:00')], [utc('25T22:44:00'), utc('25T22:47:00')]];

/** What the bot would have had with one of its sources dead all night. */
const SOURCES = {
  both: night,
  posts: {
    posts: night.posts,
    frames: night.frames.map(({ t, snapshot }) => ({ t, snapshot: { ...snapshot, threats: [], missing: [...KONTUR_ENDPOINTS] } })),
  },
  kontur: { posts: [], frames: night.frames },
};
/** Posts and nothing else: no targets, no sirens. */
SOURCES.bare = {
  posts: night.posts,
  frames: SOURCES.posts.frames.map(({ t, snapshot }) => ({
    t, snapshot: { ...snapshot, alerts: { oblasts: [], raions: [], cities: [], unknown: false } },
  })),
};

const runs = new Map();
/** One chat following `names` through the night; each night is run once. */
function hear(names, source = 'both') {
  const key = `${source}|${names}`;
  if (!runs.has(key)) {
    runs.set(key, replayRecording({ ...SOURCES[source], geo, regions: names.split(',').map(resolveRegion) }));
  }
  return runs.get(key);
}

const within = (entries, [from, to]) => entries.filter((entry) => entry.at >= from && entry.at < to);
const sounds = ({ messages }) => messages.filter((m) => !m.silent && m.kind !== 'alert');
/** Everything the chat could read, sirens aside. */
const texts = ({ messages, edits }) => [...messages.filter((m) => m.kind !== 'alert'), ...edits]
  .map((entry) => ({ at: entry.at, text: stripHtml(entry.text) }))
  .sort((a, b) => a.at - b.at);

async function expectKyivQuiet(source) {
  const heard = await hear('київ', source);
  for (const wave of WAVES) {
    const loud = within(sounds(heard), wave);
    expect(loud.length).toBeGreaterThanOrEqual(1);
    expect(loud.length).toBeLessThanOrEqual(3);
  }
}

async function expectKharkivOnceEach(source) {
  const loud = sounds(await hear('харків', source));
  for (const hit of KHARKIV_HITS) expect(within(loud, hit)).toHaveLength(1);
  // Nothing else rings between the two, or right after them.
  expect(within(loud, [utc('25T22:20:00'), utc('25T22:55:00')])).toHaveLength(2);
}

async function expectNoForeignTarget(source) {
  const sumy = texts(await hear('суми', source)).map((entry) => entry.text).join('\n');
  expect(sumy).not.toMatch(/ціль/i);
  const chernihiv = texts(await hear('чернігів', source)).map((entry) => entry.text).join('\n');
  expect(chernihiv).not.toMatch(/ціль/i);
}

describe('the strike of 26 December', { timeout: 30_000 }, () => {
  it('replays all 99 posts of the night, and only the note line is not a record', () => {
    expect(night.posts).toHaveLength(99);
    expect(night.skipped).toBe(1);
  });

  it('Київ hears each of its two waves in at most three messages with sound', async () => {
    await expectKyivQuiet('both');
    const written = texts(await hear('київ'));
    for (const wave of WAVES) {
      expect(within(written, wave).at(-1).text).toContain('Відбій загрози балістики — @kpszsu');
    }
    for (const after of STOOD_DOWN) {
      expect(within(written, after).filter((entry) => entry.text.includes('Загроза'))).toEqual([]);
    }
  });

  it('Харків hears 22:33 and 22:44 once each', async () => {
    await expectKharkivOnceEach('both');
  });

  it('Львів hears each of the two waves with exactly one sound, soon after its threat post', async () => {
    for (const source of ['both', 'posts']) {
      const loud = sounds(await hear('львів', source));
      expect(loud).toHaveLength(2);
      for (const [n, posted] of [utc('25T22:02:47'), utc('26T00:11:28')].entries()) {
        expect(within([loud[n]], [posted, posted + 30_000])).toHaveLength(1);
      }
    }
    expect(sounds(await hear('львів', 'kontur'))).toEqual([]);
  });

  it('Суми is told «напрямок», never «ціль»', async () => {
    const heard = await hear('суми');
    const written = texts(heard).map((entry) => entry.text).join('\n');
    expect(written).toContain('напрямок — Сумська область');
    expect(written).not.toMatch(/ціль/i);
    expect(sounds(heard).map((m) => stripHtml(m.text)).join('\n')).toContain('напрямок — Сумська область');
  });

  it('the same with Київщина added: not one sound more', async () => {
    for (const source of ['both', 'posts', 'kontur']) {
      const alone = sounds(await hear('київ', source));
      const both = sounds(await hear('київ,київська область', source));
      expect(both.map((m) => m.at)).toEqual(alone.map((m) => m.at));
    }
  });

  it('Чернігів is never told it is the target', async () => {
    const written = texts(await hear('чернігів')).map((entry) => entry.text);
    expect(written.join('\n')).toContain('напрямок — Чернігівська область');
    expect(written.join('\n')).not.toMatch(/ціль/i);
  });

  it('without Kontur the posts alone give the same', async () => {
    await expectKyivQuiet('posts');
    await expectKharkivOnceEach('posts');
    await expectNoForeignTarget('posts');
    const written = texts(await hear('київ', 'posts'));
    for (const wave of WAVES) {
      expect(within(written, wave).at(-1).text).toContain('Відбій загрози балістики — @kpszsu');
    }
    for (const after of STOOD_DOWN) {
      expect(within(written, after).filter((entry) => entry.text.includes('Загроза'))).toEqual([]);
    }
  });

  it('with nothing but the posts each city hears as often as the posts give reason', async () => {
    const counts = {};
    for (const names of ['київ', 'харків', 'чернігів', 'львів', 'київ,київська область']) {
      counts[names] = sounds(await hear(names, 'bare')).length;
    }
    expect(counts).toEqual({ 'київ': 4, 'харків': 4, 'чернігів': 3, 'львів': 2, 'київ,київська область': 4 });
  });

  it('without the posts Kontur alone gives the same', async () => {
    await expectKyivQuiet('kontur');
    await expectKharkivOnceEach('kontur');
    await expectNoForeignTarget('kontur');
    const written = texts(await hear('київ', 'kontur'));
    // Nobody announced a threat or called anything off: the attack just stops being listed.
    expect(written.filter((entry) => /Загроза|Відбій загрози/.test(entry.text))).toEqual([]);
    for (const wave of WAVES) {
      expect(within(written, wave).at(-1).text).toContain('Ракет більше немає в даних моніторингу. Це не відбій');
    }
  });
});

describe('eight tracks at once', { timeout: 30_000 }, () => {
  const T0 = utc('26T00:11:00');
  const at = (seconds) => T0 + seconds * 1000;
  const iso = (seconds) => new Date(at(seconds)).toISOString();
  const track = (n) => ({
    id: `s${n}`, endpoint: 'ballistic-missiles', type: 'ballistic', title: 'Балістика', destination: true,
    lat: 50.4501, lon: 30.5234, locality: 'Київ', region: 'м. Київ', heading: null, trail: [],
    updatedAt: iso(30 + n * 12),
  });
  const frame = (seconds, threats) => ({
    t: at(seconds),
    snapshot: {
      threats, facts: [], missing: [], source: 'live',
      alerts: { oblasts: [{ key: 'м. київ', name: 'м. Київ', level: 'red' }], raions: [], cities: [], unknown: false },
    },
  });
  const post = (seconds, channel, text) => ({ t: at(seconds), message: { channel, date: iso(seconds), text } });

  it('the salvo that used to give 20 messages gives at most 4', async () => {
    const tracks = Array.from({ length: 8 }, (_, n) => track(n));
    const heard = await replayRecording({
      frames: [frame(0, []), ...tracks.map((_, n) => frame(30 + n * 12, tracks.slice(0, n + 1)))],
      posts: [
        post(10, '@kpszsu', '☄️ Загроза застосування балістичного озброєння'),
        post(40, '@kpszsu', '🚀 Балістика на Київ!'),
        post(60, '@monitorwarr', '❗ 4х балістичні ракети на Київ.'),
        post(80, '@war_monitor', '‼️ Київ — спуск балістики! П\'ята'),
        post(110, '@monitorwarr', '❗ 8х балістичних ракет на Київ.'),
      ],
      regions: [resolveRegion('київ')],
      geo,
    });

    const loud = sounds(heard);
    expect(loud.length).toBeGreaterThanOrEqual(1);
    expect(loud.length).toBeLessThanOrEqual(4);
    // Few sounds, and nothing lost: all eight are in the message.
    const last = texts(heard).filter((entry) => entry.text.includes('ціль — Київ')).at(-1).text;
    expect(last).toContain('балістика ×8');
    expect(last).toContain('8 ракет');
  });
});
