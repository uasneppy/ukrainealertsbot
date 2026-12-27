/**
 * A source that refused or failed, with what a poller needs to decide when to
 * ask again.
 */
export class SourceError extends Error {
  constructor(message, { status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'SourceError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** `Retry-After` of a response in ms: seconds or an HTTP date, else null. */
export function retryAfterMsOf(response) {
  const value = response?.headers?.get('retry-after')?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Date.parse reads bare numbers such as "-5" as years; an HTTP date has words.
  const at = /[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
