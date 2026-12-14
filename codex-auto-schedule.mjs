// In-memory scheduling only. Nothing in this module establishes account eligibility;
// every attempted switch must still use fresh quota and the existing admission policy.
import { CODEX_AUTO_PLUS_SWITCH_AT } from './codex-auto-policy.mjs';

const MINUTE = 60_000;
const FIVE_HOURS = 18_000;
const WEEK = 604_800;
const COLD_START = 2 * MINUTE;
const RATE_CARRYOVER_TTL = 15 * MINUTE;
const FALLBACK = 30 * MINUTE;
const MAX_BACKOFF = 6 * 60 * MINUTE;
const MAX_TIME = 8_640_000_000_000_000;
const validTime = (t) => Number.isSafeInteger(t) && t >= 0 && t <= MAX_TIME;
const add = (a, b) => Math.min(MAX_TIME, a + b);
const backoff = (base, count, max) => Math.min(max, base * 2 ** Math.min(count - 1, 20));

export function createCodexAutoSchedule() {
  const states = new Map();
  // Server-directed 429 deadlines are distinct from resettable scheduling state.
  const rateLimits = new Map();
  // Carry the latest active burn rate across an automatic switch so a newly
  // activated Plus account does not wait blind under heavy concurrent load.
  let recentRate = null;
  function rateLimitUntil(id, now) {
    const until = rateLimits.get(id);
    if (until !== undefined && now >= until) { rateLimits.delete(id); return null; }
    return until ?? null;
  }
  function throttled(id, now = Date.now()) {
    return validTime(now) ? rateLimitUntil(id, now) !== null : rateLimits.has(id);
  }
  // Record a server deadline even if the ordinary request generation became stale.
  // No samples, failure counters or ordinary scheduling state are changed here.
  function recordThrottle(id, quota, now = Date.now()) {
    if (typeof id !== 'string' || !id || !validTime(now) || quota?.status === 'ok'
        || quota?.unauthorized === true || quota?.errorKind === 'auth'
        || !(quota?.errorKind === 'rate_limit' || /^HTTP 429\b/.test(quota?.error ?? ''))
        || !Number.isFinite(quota?.retryAfterMs) || quota.retryAfterMs <= 0) return null;
    const until = Math.max(rateLimitUntil(id, now) ?? 0, add(now, Math.ceil(quota.retryAfterMs)));
    rateLimits.set(id, until);
    return until;
  }
  const clock = (state, now) => {
    if (!validTime(now)) return false;
    if (recentRate && now < recentRate.at) recentRate = null;
    if (state && now < state.clock) {
      // A clock rollback invalidates both the estimate and the old absolute deadline.
      state.sample = null;
      state.cooling = false;
      state.at = add(now, MINUTE);
      state.reason = 'clock-rollback';
    }
    if (state) state.clock = now;
    return true;
  };
  function next(id, now = Date.now()) {
    const state = states.get(id);
    if (!clock(state, now)) return null;
    const until = rateLimitUntil(id, now);
    if (until !== null && (!state || until > state.at)) return { at: until, reason: 'rate-limit-server' };
    return state ? { at: state.at, reason: state.reason } : null;
  }
  function due(id, now = Date.now()) {
    if (!validTime(now)) return false;
    const scheduled = next(id, now);
    return scheduled === null || now >= scheduled.at;
  }
  // True only when a Plus candidate was freshly confirmed ineligible with
  // coherent provider flags and bounded future reset times for every blocker.
  function cooling(id, now = Date.now()) {
    const state = states.get(id);
    if (!clock(state, now) || !state) return false;
    return state.cooling === true && state.reason === 'candidate-wait' && now < state.at;
  }
  function record(id, quota, now = Date.now(), { role = 'active' } = {}) {
    if (typeof id !== 'string' || !id || !validTime(now)) return { nextAt: null, reason: 'clock-invalid' };
    let state = states.get(id);
    const rolledBack = !!state && now < state.clock;
    if (!state) {
      state = { clock: now, sample: null, cooling: false, failures: { auth: 0, rate_limit: 0, network: 0 } };
      states.set(id, state);
    } else clock(state, now);
    let delay, reason, definiteCooling = false;
    if (!quota || quota.status !== 'ok') {
      const kind = quota?.unauthorized === true || quota?.errorKind === 'auth' ? 'auth'
        : quota?.errorKind === 'rate_limit' || /^HTTP 429\b/.test(quota?.error ?? '') ? 'rate_limit' : 'network';
      state.failures[kind]++;
      if (kind === 'auth') delay = backoff(30 * MINUTE, state.failures.auth, MAX_BACKOFF);
      else delay = backoff(MINUTE, state.failures[kind], FALLBACK);
      if (kind === 'rate_limit' && Number.isFinite(quota?.retryAfterMs) && quota.retryAfterMs >= 0) {
        delay = Math.max(delay, quota.retryAfterMs);
        recordThrottle(id, quota, now);
      }
      reason = kind;
      state.sample = null;
    } else {
      state.failures = { auth: 0, rate_limit: 0, network: 0 };
      const windows = quota.windows;
      const valid = quota.complete === true && Array.isArray(windows)
        && windows.every((w) => Number.isSafeInteger(w?.windowSeconds) && w.windowSeconds > 0
          && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100)
        && new Set(windows.map((w) => w.windowSeconds)).size === windows.length;
      const five = valid && windows.find((w) => w.windowSeconds === FIVE_HOURS);
      const week = valid && windows.find((w) => w.windowSeconds === WEEK);
      if (!valid || !week || (quota.plan === 'plus' && !five) || !['plus', 'prolite'].includes(quota.plan)) {
        delay = FALLBACK; reason = 'incomplete'; state.sample = null;
      } else if (role === 'candidate' && quota.plan === 'plus'
          && (five.usedPercent >= CODEX_AUTO_PLUS_SWITCH_AT || windows.some((w) => w.usedPercent >= 100)
            || quota.allowed !== true || quota.limitReached !== false)) {
        const blocking = windows.filter((w) => w.usedPercent >= 100
          || (w.windowSeconds === FIVE_HOURS && w.usedPercent >= CODEX_AUTO_PLUS_SWITCH_AT));
        const open = quota.allowed === true && quota.limitReached === false;
        const blocked = quota.allowed === false && quota.limitReached === true;
        const exhausted = windows.some((w) => w.usedPercent === 100);
        // Ambiguous/contradictory provider flags can hide a separate blocker.
        const coherent = (open && !exhausted) || (blocked && exhausted);
        const remaining = blocking.map((w) => {
          const max = w.windowSeconds * 1000 + 5 * MINUTE;
          if (w.resetAt == null && Number.isFinite(w.resetAfterSeconds)
              && w.resetAfterSeconds > 0 && w.resetAfterSeconds * 1000 <= max) {
            return Math.max(MINUTE, Math.ceil(w.resetAfterSeconds * 1000));
          }
          return validTime(w.resetAt) && w.resetAt > now && w.resetAt - now <= max
            ? Math.max(MINUTE, w.resetAt - now) : null;
        });
        // An unknown blocker must be revisited, not hidden behind another far reset.
        definiteCooling = coherent && remaining.length > 0 && remaining.every((value) => value !== null);
        delay = definiteCooling ? Math.max(...remaining) : FALLBACK;
        reason = 'candidate-wait'; state.sample = null;
      } else if (quota.plan === 'plus') {
        const used = five.usedPercent;
        delay = used <= 30 ? 5 * MINUTE : used < 60 ? 3 * MINUTE : used < 75 ? 2 * MINUTE : MINUTE;
        const previous = state.sample;
        const freshPrevious = previous && now > previous.at && now - previous.at <= FALLBACK ? previous : null;
        let measuredRate = null;
        if (freshPrevious) {
          // An unused 0% 5h window floats near now+5h until the first request locks
          // resetAt, so a small forward shift bounded by the sample gap is the same window.
          const sameWindow = !validTime(five.resetAt) || !validTime(freshPrevious.resetAt)
            || five.resetAt === freshPrevious.resetAt
            || (freshPrevious.used === 0 && five.resetAt >= freshPrevious.resetAt - 5_000
                && five.resetAt - freshPrevious.resetAt <= (now - freshPrevious.at) + MINUTE);
          if (sameWindow && used > freshPrevious.used) {
            measuredRate = (used - freshPrevious.used) / (now - freshPrevious.at);
          }
        }
        if (role === 'active') {
          if (measuredRate !== null) {
            recentRate = { account: id, rate: measuredRate, at: now };
          } else if (freshPrevious) {
            recentRate = null;
          }
          if (!freshPrevious) delay = Math.min(delay, COLD_START);
        }
        const carriedRate = role === 'active' && !freshPrevious && recentRate
          && recentRate.account !== id
          && now >= recentRate.at && now - recentRate.at <= RATE_CARRYOVER_TTL
          ? recentRate.rate : null;
        const effectiveRate = measuredRate ?? carriedRate;
        if (effectiveRate !== null && effectiveRate > 0) {
          // Query halfway to 75% rather than extrapolating right up to the boundary.
          const predicted = (75 - used) / effectiveRate / 2;
          if (predicted > 0) delay = Math.min(delay, Math.max(MINUTE, predicted));
        }
        delay = Math.max(MINUTE, Math.floor(delay));
        reason = 'usage';
        state.sample = { at: now, used, resetAt: five.resetAt };
      } else {
        delay = 5 * MINUTE; reason = 'prolite'; state.sample = null;
      }
    }
    if (rolledBack && quota?.status === 'ok') {
      delay = MINUTE; reason = 'clock-rollback'; state.sample = null; definiteCooling = false; recentRate = null;
    }
    state.at = add(now, delay);
    state.reason = reason;
    state.cooling = definiteCooling;
    const scheduled = next(id, now);
    return { nextAt: scheduled.at, reason: scheduled.reason };
  }
  // Suppress repeated full candidate scans after a weekly/exhausted no-target
  // result. Existing longer deadlines and server throttles remain authoritative.
  function defer(id, now = Date.now(), delay = 5 * MINUTE) {
    if (typeof id !== 'string' || !id || !validTime(now) || !Number.isSafeInteger(delay) || delay <= 0) return null;
    const state = states.get(id);
    if (!state || !clock(state, now)) return null;
    const at = add(now, delay);
    if (state.at < at) { state.at = at; state.reason = 'no-target-wait'; state.cooling = false; }
    return next(id, now);
  }
  return {
    record, recordThrottle, next, due, cooling, throttled, defer,
    nextAt: (id, now = Date.now()) => next(id, now)?.at ?? null,
    invalidate: (id) => {
      if (id === undefined) { states.clear(); recentRate = null; }
      else states.delete(id);
    },
  };
}
