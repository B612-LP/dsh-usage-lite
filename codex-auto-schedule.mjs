// Only the standby has a recurring deadline. Other accounts have *negative*
// cache entries to prevent repeated probes after an error or known exhaustion.
import { codexAutoTargetEligible, coolingUntil } from './codex-auto-policy.mjs';

export const KEEPALIVE = 5 * 60_000;
export const VALIDITY = KEEPALIVE + 60_000;

export const networkFailure = (result) => result?.errorKind === 'network' || result?.errorKind === 'timeout';
export const transientFailure = (result) => networkFailure(result) || result?.errorKind === 'server';

export function createCodexAutoSchedule() {
  const waits = new Map();
  const throttles = new Map();
  function recordThrottle(tag, quota, now = Date.now()) {
    if (quota?.status !== 'ok' && quota?.errorKind === 'rate_limit'
        && Number.isFinite(quota.retryAfterMs) && quota.retryAfterMs > 0) {
      const end = Math.min(8_640_000_000_000_000, now + Math.ceil(quota.retryAfterMs));
      throttles.set(tag, Math.max(throttles.get(tag) ?? 0, end));
    }
  }
  function throttled(tag, now = Date.now()) {
    if (throttles.get(tag) > now) return true;
    throttles.delete(tag);
    return false;
  }
  function due(tag, now = Date.now()) {
    const wait = waits.get(tag);
    return Number.isSafeInteger(now) && now >= 0 && !throttled(tag, now)
      && (!wait || now < wait.start || now >= wait.until);
  }
  function defer(tag, until = Date.now() + KEEPALIVE, now = Date.now()) {
    waits.set(tag, { start: now, until });
  }
  function record(tag, quota, now = Date.now()) {
    if (transientFailure(quota)) return; // Neither add a penalty nor erase an existing cooldown.
    recordThrottle(tag, quota, now);
    if (codexAutoTargetEligible(quota, quota?.plan)) {
      waits.delete(tag);
      return;
    }
    const auth = quota?.unauthorized || quota?.errorKind === 'auth';
    defer(tag, coolingUntil(quota, now) ?? now + (auth ? 30 * 60_000 : KEEPALIVE), now);
  }
  return { record, recordThrottle, due, throttled, defer, invalidate: () => waits.clear() };
}
