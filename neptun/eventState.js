/**
 * What the event watcher had read and told, persisted across restarts.
 *
 * Without it the first poll after a boot could only seed: everything already
 * in the feed was taken for old news. A launch posted while the bot was being
 * redeployed was in that feed, and was never told to anyone. With it, the
 * first poll announces what is new and stays silent about what was said.
 *
 * Lives beside alertState.json in the same volume — see docker-compose.yml.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FORMAT_VERSION = 1;

export function getEventStateFile() {
  return process.env.EVENT_STATE_FILE || path.join(__dirname, '..', 'data', 'eventState.json');
}

let _state = null;
let _writeChain = Promise.resolve();

export function flushEventState() {
  return _writeChain;
}

/** Resets in-memory state (tests only). */
export function __resetEventState() {
  _state = null;
  _writeChain = Promise.resolve();
}

/** The last recorded state, or null when there is none. */
export function getEventState() {
  return _state;
}

export async function loadEventState() {
  try {
    const data = JSON.parse(await fs.readFile(getEventStateFile(), 'utf8'));
    if (data?.state && typeof data.state === 'object') _state = data.state;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Not worth holding up a start for: the watcher seeds silently instead.
      console.error('[event-state] Could not read store, starting empty:', err?.message ?? err);
    }
  }
  return _state;
}

/** Keeps the state and schedules an atomic write of it. */
export function recordEventState(state) {
  _state = state;
  const snapshot = JSON.stringify({ version: FORMAT_VERSION, state });
  const file = getEventStateFile();
  _writeChain = _writeChain
    .then(async () => {
      const tmp = `${file}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, snapshot, 'utf8');
      await fs.rename(tmp, file);
    })
    .catch((err) => {
      console.error('[event-state] Failed to persist:', err?.message ?? err);
    });
  return _writeChain;
}
