/**
 * One request to the Kontur public API: a snapshot of one class of threat.
 */

import { fetchWithTimeout } from '../fetchWithTimeout.js';
import { SourceError, retryAfterMsOf } from './sourceError.js';

const BASE = 'https://kontur.systems/api/public/v1';

/** Snapshots are small; one this late is older than the next turn's. */
const TIMEOUT_MS = 8_000;

export const KONTUR_ENDPOINTS = [
  'drones',
  'drone-launches',
  'cruise-missiles',
  'guided-bombs',
  'ballistic-missiles',
  'ballistic-alerts',
];

/**
 * @param {string} endpoint  One of KONTUR_ENDPOINTS.
 * @returns {Promise<{ threats: object[], generatedAt: number|null }>}
 * @throws {SourceError} Also for a 200 without a `threats` array: read as an
 *   empty list, a maintenance page would take every target off the map.
 */
export async function fetchKontur(endpoint, { apiKey, fetchFn } = {}) {
  // An error from fetch can quote the header it could not send, so the key is
  // cut out of everything that reaches a log or /status.
  const failed = (reason, details) => {
    const key = String(apiKey ?? '').trim();
    const text = key ? String(reason).replaceAll(key, '***') : String(reason);
    return new SourceError(`Kontur ${endpoint}: ${text}`, details);
  };

  let response;
  try {
    response = await fetchWithTimeout(`${BASE}/${endpoint}`, {
      timeoutMs: TIMEOUT_MS,
      fetchFn,
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
    });
  } catch (err) {
    throw failed(err?.message ?? err);
  }

  const { status } = response;
  // The body of a refusal is not read: it may be HTML, and it may echo the key.
  if (!response.ok) throw failed(`HTTP ${status}`, { status, retryAfterMs: retryAfterMsOf(response) });

  let data;
  try {
    data = await response.json();
  } catch {
    throw failed('the answer is not JSON', { status });
  }
  if (!Array.isArray(data?.threats)) throw failed('the answer has no threats array', { status });

  const generatedAt = Date.parse(data.generated_at);
  return { threats: data.threats, generatedAt: Number.isFinite(generatedAt) ? generatedAt : null };
}
