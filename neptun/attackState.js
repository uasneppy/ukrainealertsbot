/**
 * What each chat was told about the attack going on, persisted across restarts.
 *
 * Without it a restart in the middle of an attack rang every chat again and left
 * the message they had frozen at what it said before.
 *
 * Lives beside alertState.json in the same volume — see docker-compose.yml.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FORMAT_VERSION = 1;

export function getAttackStateFile() {
  return process.env.ATTACK_STATE_FILE || path.join(__dirname, '..', 'data', 'attackState.json');
}

let _state = null;
let _writeChain = Promise.resolve();

export function flushAttackState() {
  return _writeChain;
}

/** Resets in-memory state (tests only). */
export function __resetAttackState() {
  _state = null;
  _writeChain = Promise.resolve();
}

/** The last recorded state, or null when there is none. */
export function getAttackState() {
  return _state;
}

export async function loadAttackState() {
  try {
    const data = JSON.parse(await fs.readFile(getAttackStateFile(), 'utf8'));
    if (data?.state && typeof data.state === 'object') _state = data.state;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Not worth holding up a start for: the attack is told afresh instead.
      console.error('[attack-state] Could not read store, starting empty:', err?.message ?? err);
    }
  }
  return _state;
}

/** Keeps the state and schedules an atomic write of it. */
export function recordAttackState(state) {
  _state = state;
  const snapshot = JSON.stringify({ version: FORMAT_VERSION, state });
  const file = getAttackStateFile();
  _writeChain = _writeChain
    .then(async () => {
      const tmp = `${file}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, snapshot, 'utf8');
      await fs.rename(tmp, file);
    })
    .catch((err) => {
      console.error('[attack-state] Failed to persist:', err?.message ?? err);
    });
  return _writeChain;
}
