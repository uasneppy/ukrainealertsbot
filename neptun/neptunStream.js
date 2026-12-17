/**
 * Long-lived WebSocket connection to the NEPTUN live stream.
 *
 * Handles:
 *   snapshot — replaces the entire threats map
 *   upsert   — adds or updates a single threat
 *   remove   — removes a threat by id
 *   alerts   — replaces the alerts state (raions / oblasts)
 *   heartbeat — keepalive, refreshes the freshness clock
 *
 * Resilience:
 *   - Auto-reconnects with exponential backoff (1 s → 2 s → … → 30 s cap).
 *   - Watchdog: pings the server and force-reconnects when no traffic has
 *     arrived for STALE_AFTER_MS. Half-open TCP connections (NAT timeout,
 *     server restart without FIN) never emit 'close', so without this the
 *     in-memory state silently freezes and the bot serves outdated maps.
 *   - streamAgeMs() exposes freshness so consumers can fall back to REST.
 *   - A lost connection withdraws hasSnapshot() until the next full snapshot:
 *     whatever was upserted or removed during the gap never arrives, so the
 *     state in memory is a picture from before it, and the new socket's first
 *     heartbeat would otherwise make that picture look seconds old.
 *   - onUpdate() notifies listeners the moment live state changes, so the alert
 *     watcher can react in ~seconds instead of waiting for its next poll.
 */

import WebSocket from 'ws';

const WS_URL = 'wss://neptun.in.ua/api/v1/stream';
const MAX_BACKOFF_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 15_000;
const STALE_AFTER_MS = 90_000;

/**
 * A threat whose `remove` message we missed would otherwise sit on the map for
 * ever. The cut-off is deliberately generous: this state is only served when
 * the REST API is unreachable, and in that situation showing a threat that has
 * actually passed is a far smaller harm than hiding one that hasn't.
 */
const THREAT_TTL_MS = 60 * 60 * 1000;

/** In-memory live state */
const _threats = new Map(); // id → threat object
// `version` orders this copy against a REST one (see liveState.js).
const _alerts = { raions: [], oblasts: [], version: null };

let _reconnectDelay = 1_000;
let _ws = null;
let _started = false;
let _stopped = false;
let _receivedSnapshot = false;
// Set when a connection is lost; cleared only by a full `snapshot`.
let _awaitingSnapshot = false;
let _awaitingSince = 0;
let _awaitingWarned = false;
let _lastTrafficAt = 0; // wall-clock ms of the last WS traffic (message or pong)
let _watchdogTimer = null;
let _reconnectTimer = null;

/** Returns a point-in-time snapshot of the live state. */
export function getState(now = Date.now()) {
  const fresh = [..._threats.values()].filter((t) => {
    const updated = Date.parse(t?.updatedAt ?? '');
    return !Number.isFinite(updated) || now - updated <= THREAT_TTL_MS;
  });
  const alerts = { raions: [..._alerts.raions], oblasts: [..._alerts.oblasts] };
  if (_alerts.version != null) alerts.version = _alerts.version;
  return { threats: fresh, alerts };
}

/** True once the stream has delivered at least one authoritative state message. */
export function hasSnapshot() {
  if (_awaitingSnapshot) return false;
  return (
    _receivedSnapshot ||
    _threats.size > 0 ||
    _alerts.raions.length > 0 ||
    _alerts.oblasts.length > 0
  );
}

/** True between a lost connection and the snapshot that makes the state whole again. */
export function awaitingSnapshot() {
  return _awaitingSnapshot;
}

/**
 * The state stops being trusted the moment the socket is gone. The targets
 * stay in memory (the snapshot replaces them), but nobody is told they are
 * current: liveState.js reads REST instead, which is the authority anyway.
 */
function connectionLost() {
  if (!_receivedSnapshot && _threats.size === 0 && _alerts.raions.length === 0 && _alerts.oblasts.length === 0) {
    return; // nothing was ever vouched for
  }
  if (!_awaitingSnapshot) {
    _awaitingSince = Date.now();
    _awaitingWarned = false;
  }
  _awaitingSnapshot = true;
}

/** Milliseconds since the last WebSocket traffic; Infinity if none yet. */
export function streamAgeMs() {
  return _lastTrafficAt ? Date.now() - _lastTrafficAt : Infinity;
}

// Listeners notified when live state actually changes (not on heartbeat/pong).
// The alert watcher uses this to react in near-real-time instead of waiting for
// its next poll — the difference between telling someone a ballistic is inbound
// now versus up to a poll-interval later.
const _updateListeners = new Set();

/** Subscribe to state-change events. Returns an unsubscribe function. */
export function onUpdate(listener) {
  _updateListeners.add(listener);
  return () => _updateListeners.delete(listener);
}

function emitUpdate() {
  for (const listener of _updateListeners) {
    try {
      listener();
    } catch (err) {
      console.error('[neptun-stream] update listener threw:', err?.message ?? err);
    }
  }
}

function handleMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    console.error('[neptun-stream] Unparseable message');
    return;
  }

  _lastTrafficAt = Date.now();

  switch (msg.type) {
    case 'snapshot': {
      _receivedSnapshot = true;
      _awaitingSnapshot = false;
      _threats.clear();
      for (const t of msg.data?.threats ?? []) {
        if (t?.id) _threats.set(t.id, t);
      }
      emitUpdate();
      break;
    }
    case 'upsert': {
      const t = msg.data;
      if (t?.id) _threats.set(t.id, t);
      emitUpdate();
      break;
    }
    case 'remove': {
      const id = msg.data?.id;
      if (id) _threats.delete(id);
      emitUpdate();
      break;
    }
    case 'alerts': {
      _receivedSnapshot = true;
      _alerts.raions = msg.data?.raions ?? [];
      _alerts.oblasts = msg.data?.oblasts ?? [];
      _alerts.version = Number.isFinite(msg.data?.version) ? msg.data.version : null;
      emitUpdate();
      break;
    }
    case 'heartbeat':
      // keepalive — freshness clock already updated above, no state change
      break;
    default:
      console.log('[neptun-stream] Unknown message type:', msg.type);
  }
}

function connect() {
  if (_stopped) return; // shutdown in progress — don't resurrect the socket
  _ws = new WebSocket(WS_URL);

  _ws.on('open', () => {
    console.log('[neptun-stream] Connected');
    _reconnectDelay = 1_000;
    _lastTrafficAt = Date.now();
  });

  _ws.on('message', (data) => handleMessage(data));

  _ws.on('pong', () => {
    _lastTrafficAt = Date.now();
  });

  _ws.on('close', (code, reason) => {
    connectionLost();
    console.log(
      `[neptun-stream] Disconnected (${code}). Reconnecting in ${_reconnectDelay / 1000}s…`
    );
    _reconnectTimer = setTimeout(connect, _reconnectDelay);
    _reconnectDelay = Math.min(_reconnectDelay * 2, MAX_BACKOFF_MS);
  });

  _ws.on('error', (err) => {
    // The 'close' event fires right after 'error', so reconnect is handled there.
    console.error('[neptun-stream] Error:', err.message);
  });
}

/**
 * Detects half-open connections: the socket looks OPEN but no traffic (data,
 * heartbeat or pong) has arrived for STALE_AFTER_MS. terminate() forces the
 * 'close' event, which triggers the normal reconnect path.
 */
function watchdogTick() {
  if (!_ws || _ws.readyState !== WebSocket.OPEN) return; // reconnect logic owns other states
  if (_awaitingSnapshot && !_awaitingWarned && Date.now() - _awaitingSince > STALE_AFTER_MS) {
    // Not a failure by itself — REST carries the bot meanwhile — but worth a
    // line: it means the server no longer opens a connection with a snapshot.
    _awaitingWarned = true;
    console.warn('[neptun-stream] Reconnected but no snapshot yet — stream state stays untrusted, REST is used');
  }
  const age = streamAgeMs();
  if (age > STALE_AFTER_MS) {
    console.warn(
      `[neptun-stream] No traffic for ${Math.round(age / 1000)}s — forcing reconnect`
    );
    _ws.terminate();
    return;
  }
  try {
    _ws.ping();
  } catch {
    // Socket died between checks — 'close' will follow and reconnect.
  }
}

/**
 * Starts the WebSocket stream connection and its freshness watchdog.
 * Safe to call multiple times — only connects once.
 */
export function startStream() {
  if (_started) return;
  _started = true;
  _stopped = false;
  connect();
  _watchdogTimer = setInterval(watchdogTick, WATCHDOG_INTERVAL_MS);
  _watchdogTimer.unref?.();
}

/**
 * Stops the stream, its watchdog and any pending reconnect. Used by the
 * SIGTERM/SIGINT handler in bot.js so a deploy doesn't leave a socket and a
 * reconnect timer behind while the process is trying to exit.
 */
export function stopStream() {
  _stopped = true;
  _started = false;
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  if (_watchdogTimer) {
    clearInterval(_watchdogTimer);
    _watchdogTimer = null;
  }
  if (_ws) {
    _ws.removeAllListeners();
    _ws.terminate();
    _ws = null;
  }
}

/** Test hooks — not used by production code paths. */
export const __testables = {
  handleMessage,
  connectionLost,
  reset() {
    _awaitingSnapshot = false;
    _awaitingSince = 0;
    _awaitingWarned = false;
    _threats.clear();
    _alerts.raions = [];
    _alerts.oblasts = [];
    _alerts.version = null;
    _receivedSnapshot = false;
    _lastTrafficAt = 0;
    _updateListeners.clear();
  },
};
