/**
 * Writes down what the warning logic was shown, so a night can be replayed
 * through it afterwards (neptun/replay.js, scripts/replay.js).
 *
 * Off unless RECORD_FILE is set. One JSON object per line:
 *   { t, k: 's', d: snapshot | null }   what the alert watcher was given at t
 *   { t, k: 'p', d: { channel, date, text } }   a channel post first seen at t
 *
 * The snapshot is recorded after the freshness rules have run — exactly the
 * watcher's input — so a replay judges the logic, not the feed. A picture
 * that has not changed is not written again; a replay keeps its own clock
 * running between frames.
 *
 * Recording must never cost a warning: every call returns at once, writes
 * are queued behind each other, and a failing disk is logged once and then
 * ignored.
 */

import fs from 'node:fs/promises';

/** One night of a heavy attack fits several times over; two files are kept. */
export const DEFAULT_RECORD_MAX_BYTES = 20 * 1024 * 1024;
/** Posts stay in the feed for a while; this many keys tell a repeat from news. */
const MAX_SEEN_POSTS = 2_000;

const nodeIo = {
  append: (file, text) => fs.appendFile(file, text, 'utf8'),
  size: async (file) => {
    try {
      return (await fs.stat(file)).size;
    } catch (err) {
      if (err?.code === 'ENOENT') return 0;
      throw err;
    }
  },
  rename: (from, to) => fs.rename(from, to),
};

/**
 * @param {object} options
 * @param {string} options.file        where to write (the old file is `${file}.1`)
 * @param {number} [options.maxBytes]  size at which a new file is started
 * @returns {{ snapshot: Function, posts: Function, flush: Function }}
 */
export function createRecorder({
  file,
  maxBytes = DEFAULT_RECORD_MAX_BYTES,
  io = nodeIo,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (!file) throw new Error('file is required');

  let chain = Promise.resolve();
  let size = null;        // bytes in the current file; null until first asked
  let failed = false;     // a disk error has been reported already
  let lastPicture;        // undefined: nothing recorded yet
  const seenPosts = new Set();

  function write(line) {
    const text = `${line}\n`;
    const bytes = Buffer.byteLength(text);
    chain = chain.then(async () => {
      if (size === null) size = await io.size(file);
      if (size > 0 && size + bytes > maxBytes) {
        await io.rename(file, `${file}.1`);
        size = 0;
      }
      await io.append(file, text);
      size += bytes;
      failed = false;
    }).catch((err) => {
      if (!failed) log.error?.('[recorder] write failed, recording paused:', err?.message ?? err);
      failed = true;
    });
  }

  /** What makes two snapshots the same picture: everything but their age. */
  function pictureOf(snapshot) {
    if (!snapshot) return 'null';
    const { threats = [], alerts = null, facts = [], missing = [], source = null } = snapshot;
    return JSON.stringify([threats, alerts, facts, missing, source]);
  }

  /**
   * Record what the watcher is about to be given. Returns it unchanged, so
   * this can wrap the watcher's getSnapshot.
   */
  function snapshot(value) {
    try {
      const picture = pictureOf(value);
      if (picture !== lastPicture) {
        lastPicture = picture;
        write(JSON.stringify({ t: now(), k: 's', d: value ?? null }));
      }
    } catch (err) {
      // Something that can't be serialised is not worth a missed tick.
      if (!failed) log.error?.('[recorder] snapshot not recorded:', err?.message ?? err);
      failed = true;
    }
    return value;
  }

  /** Record the channel posts in a fetched batch that were not seen before. */
  function posts(messages) {
    try {
      for (const m of messages ?? []) {
        if (!m || typeof m.text !== 'string') continue;
        const key = `${m.channel ?? ''}|${m.date ?? ''}|${m.text.slice(0, 200)}`;
        if (seenPosts.has(key)) continue;
        seenPosts.add(key);
        if (seenPosts.size > MAX_SEEN_POSTS) seenPosts.delete(seenPosts.values().next().value);
        write(JSON.stringify({ t: now(), k: 'p', d: { channel: m.channel ?? null, date: m.date ?? null, text: m.text } }));
      }
    } catch (err) {
      if (!failed) log.error?.('[recorder] posts not recorded:', err?.message ?? err);
      failed = true;
    }
    return messages;
  }

  /** Resolves when everything handed over so far is on disk (or has failed). */
  const flush = () => chain;

  return { snapshot, posts, flush };
}
