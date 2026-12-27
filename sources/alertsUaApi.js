/**
 * One request to alerts.in.ua: every alert in force now.
 */

import { fetchWithTimeout } from '../fetchWithTimeout.js';
import { SourceError, retryAfterMsOf } from './sourceError.js';

const URL = 'https://api.alerts.in.ua/v1/alerts/active.json';

/** One asked every few seconds; an answer this late has been overtaken. */
const TIMEOUT_MS = 8_000;

/**
 * @param {string} [since]  The `Last-Modified` of the last 200, sent back so that
 *   an unchanged list costs no body.
 * @returns {Promise<{ notModified: true }
 *   | { notModified: false, lastModified: string|null, alerts: object[] }>}
 * @throws {SourceError} Also for a 200 without an `alerts` array: read as an
 *   empty list, a maintenance page would call off every siren in the country.
 */
export async function fetchActiveAlerts({ token, since = null, fetchFn } = {}) {
  // An error from fetch can quote the header it could not send, so the token is
  // cut out of everything that reaches a log or /status.
  const failed = (reason, details) => {
    const secret = String(token ?? '').trim();
    const text = secret ? String(reason).replaceAll(secret, '***') : String(reason);
    return new SourceError(`alerts.in.ua: ${text}`, details);
  };

  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (since) headers['If-Modified-Since'] = since;

  let response;
  try {
    response = await fetchWithTimeout(URL, { timeoutMs: TIMEOUT_MS, fetchFn, headers });
  } catch (err) {
    throw failed(err?.message ?? err);
  }

  const { status } = response;
  if (status === 304) return { notModified: true };
  // The body of a refusal is not read: it may be HTML, and it may echo the token.
  if (!response.ok) throw failed(`HTTP ${status}`, { status, retryAfterMs: retryAfterMsOf(response) });

  let data;
  try {
    data = await response.json();
  } catch {
    throw failed('the answer is not JSON', { status });
  }
  if (!Array.isArray(data?.alerts)) throw failed('the answer has no alerts array', { status });

  return { notModified: false, lastModified: response.headers.get('last-modified'), alerts: data.alerts };
}
