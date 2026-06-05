'use strict';

/**
 * In-memory per-session data store.
 *
 * The parsed dataset (up to tens of thousands of rows) is kept here keyed by
 * the express session id rather than inside the session object itself — this
 * avoids the express-session MemoryStore serializing the whole dataset on
 * every request. Entries auto-expire after TTL_MS of *inactivity* (the timer
 * resets on every access). The frontend also sends a periodic keepalive ping
 * while the tab is open, so an active session never expires mid-work. Nothing
 * is ever written to disk.
 */
// Inactivity window. Long by default (12h) and overridable; combined with the
// frontend keepalive, an open tab effectively never expires.
const TTL_MS = Math.max(5, Number(process.env.SESSION_TTL_MINUTES) || 720) * 60 * 1000;

const data = new Map(); // sid -> { value, expires }

function touch(sid) {
  const e = data.get(sid);
  if (e) e.expires = Date.now() + TTL_MS;
}

function get(sid) {
  const e = data.get(sid);
  if (!e) return undefined;
  if (e.expires <= Date.now()) {
    data.delete(sid);
    return undefined;
  }
  e.expires = Date.now() + TTL_MS;
  return e.value;
}

function set(sid, value) {
  data.set(sid, { value, expires: Date.now() + TTL_MS });
  return value;
}

function update(sid, patch) {
  const cur = get(sid) || {};
  const next = { ...cur, ...patch };
  return set(sid, next);
}

function clear(sid) {
  data.delete(sid);
}

// Sweep expired entries periodically so memory is reclaimed even without
// further requests for a given session.
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [sid, e] of data.entries()) {
    if (e.expires <= now) data.delete(sid);
  }
}, 5 * 60 * 1000);
sweeper.unref();

module.exports = { get, set, update, touch, clear, TTL_MS };
