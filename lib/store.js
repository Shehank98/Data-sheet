'use strict';

/**
 * In-memory per-session data store.
 *
 * The parsed dataset (up to tens of thousands of rows) is kept here keyed by
 * the express session id rather than inside the session object itself — this
 * avoids the express-session MemoryStore serializing the whole dataset on
 * every request. Entries auto-expire after TTL_MS of inactivity. Nothing is
 * ever written to disk.
 */
const TTL_MS = 30 * 60 * 1000; // 30 minutes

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
