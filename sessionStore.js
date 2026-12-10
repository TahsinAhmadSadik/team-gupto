'use strict';

const { validateEvent } = require('./validator');
const { executeEvent } = require('./pipeline');

const sessions = new Map();

function canonicalize(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map((x) => (x === undefined ? 'null' : canonicalize(x))).join(',') + ']';
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(val[k])).join(',') + '}';
}

function createSession(startEvent) {
  const cfg = startEvent.config;
  const accounts = new Map();
  for (const a of cfg.accounts) {
    accounts.set(a.account_id, {
      account_id: a.account_id,
      customer_id: a.customer_id,
      balance: a.balance,
      frozen: false,
    });
  }
  const s = {
    id: startEvent.session_id,
    gapTimeoutMs: cfg.gap_timeout_ms,
    holdCapacityPerHour: cfg.hold_capacity_per_hour,
    accounts,
    ruleset: null,
    history: [],
    eventsBySeq: new Map(),
    confirmedFraud: new Set(),
    openHolds: new Map(),
    holdsByHour: new Map(),
    nextSeq: 1,
    responses: new Map(), // seq -> { canonical, result: { status, body } }
    buffer: new Map(),    // seq -> { event, canonical, arrivedAt, resolvers: Array<fn> }
    gapTimer: null,
    cleanupTimer: null,
  };
  touchSession(s, 15 * 60 * 1000);
  sessions.set(s.id, s);
  return s;
}

function touchSession(session, ttlMs) {
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
  session.cleanupTimer = setTimeout(() => {
    if (session.gapTimer) clearTimeout(session.gapTimer);
    sessions.delete(session.id);
  }, ttlMs);
  session.cleanupTimer.unref();
}

function clearGapTimer(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}

function scheduleGapTimer(session) {
  clearGapTimer(session);
  if (session.buffer.size === 0) return;
  let minArrivedAt = Infinity;
  for (const entry of session.buffer.values()) {
    if (entry.arrivedAt < minArrivedAt) minArrivedAt = entry.arrivedAt;
  }
  const delayMs = Math.max(0, session.gapTimeoutMs - (Date.now() - minArrivedAt));
  session.gapTimer = setTimeout(() => {
    session.gapTimer = null;
    if (session.buffer.size === 0) return;
    const minBufferedSeq = Math.min(...session.buffer.keys());
    if (minBufferedSeq > session.nextSeq) {
      session.nextSeq = minBufferedSeq;
    }
    drainBuffer(session);
  }, delayMs);
}

function processNow(session, event, canonical) {
  const result = executeEvent(session, event);
  session.responses.set(event.seq, { canonical, result });
  session.nextSeq = event.seq + 1;
  if (event.type === 'SESSION_END') {
    touchSession(session, 2 * 60 * 1000);
  } else {
    touchSession(session, 15 * 60 * 1000);
  }
  return result;
}

function drainBuffer(session) {
  while (session.buffer.has(session.nextSeq)) {
    const entry = session.buffer.get(session.nextSeq);
    session.buffer.delete(session.nextSeq);
    const result = processNow(session, entry.event, entry.canonical);
    for (const resolve of entry.resolvers) resolve(result);
  }
  if (session.buffer.size > 0) {
    scheduleGapTimer(session);
  } else {
    clearGapTimer(session);
  }
}

function handleEvent(event) {
  const sid = event && typeof event.session_id === 'string' ? event.session_id : null;
  let session = sid ? sessions.get(sid) : null;

  // Validate schema, types, session, and accounts
  const v = validateEvent(event, session);
  if (!v.ok) {
    return Promise.resolve({ status: v.status, body: { error: v.code } });
  }

  if (event.type === 'SESSION_START' && !session) {
    session = createSession(event);
  }

  const seq = event.seq;
  const canonical = canonicalize(event);

  // 1. Already processed -> idempotent replay or 409 PAYLOAD_MISMATCH
  if (session.responses.has(seq)) {
    const prev = session.responses.get(seq);
    if (prev.canonical === canonical) {
      return Promise.resolve(prev.result);
    }
    return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
  }

  // 2. Currently buffered -> duplicate in-flight or 409 PAYLOAD_MISMATCH
  if (session.buffer.has(seq)) {
    const entry = session.buffer.get(seq);
    if (entry.canonical !== canonical) {
      return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    }
    return new Promise((resolve) => entry.resolvers.push(resolve));
  }

  // 3. Past skipped slot -> 409 STALE_SEQ
  if (seq < session.nextSeq) {
    return Promise.resolve({ status: 409, body: { error: 'STALE_SEQ' } });
  }

  // 4. Exact expected seq -> run immediately and drain contiguous buffered events
  if (seq === session.nextSeq) {
    clearGapTimer(session);
    const result = processNow(session, event, canonical);
    drainBuffer(session);
    return Promise.resolve(result);
  }

  // 5. Future seq -> buffer and wait up to gap_timeout_ms
  return new Promise((resolve) => {
    session.buffer.set(seq, { event, canonical, arrivedAt: Date.now(), resolvers: [resolve] });
    if (!session.gapTimer) {
      scheduleGapTimer(session);
    }
  });
}

module.exports = { handleEvent };