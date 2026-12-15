import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexAutoSchedule, KEEPALIVE, VALIDITY } from './codex-auto-schedule.mjs';

const minute = 60_000, now = 1_800_000_000_000;
const quota = (used, options = {}) => ({ status: 'ok', plan: 'plus', complete: true, allowed: true, limitReached: false,
  windows: [{ windowSeconds: 18000, usedPercent: used, resetAt: now + 4 * 60 * minute },
    { windowSeconds: 604800, usedPercent: 10, resetAt: now + 6 * 24 * 60 * minute }], ...options });

test('only standby has a recurring deadline; successful observations never schedule usage probes', () => {
  assert.equal(KEEPALIVE, 5 * minute);
  assert.equal(VALIDITY, 6 * minute);
  const s = createCodexAutoSchedule();
  for (const used of [0, 60, 79, 79.99]) {
    s.record('a', quota(used), now);
    assert.ok(s.due('a', now));
    assert.ok(s.due('b', now));
  }
});

test('a high five-hour window sleeps until its reset, but a manual observation can release it early', () => {
  const s = createCodexAutoSchedule();
  s.record('a', quota(80), now);
  assert.equal(s.due('a', now + 240 * minute - 1), false);
  assert.equal(s.due('a', now + 240 * minute), true);
  s.record('a', quota(100), now);
  s.record('a', quota(2), now + minute);
  assert.equal(s.due('a', now + minute), true);
});

test('authorization and network failures cool locally without automatic renewal', () => {
  const s = createCodexAutoSchedule();
  for (const [result, delay] of [[null, KEEPALIVE], [{ status: 'error' }, KEEPALIVE],
    [quota(100, { complete: false }), KEEPALIVE], [{ status: 'error', unauthorized: true }, 30 * minute]]) {
    s.record('a', result, now);
    assert.equal(s.due('a', now + delay - 1), false);
    assert.ok(s.due('a', now + delay));
    assert.equal(s.due('b', now), true);
    assert.equal(s.due('a', NaN), false);
    s.invalidate();
    assert.ok(s.due('a', now));
  }
});

test('Retry-After is per account, survives invalidation and cannot be shortened', () => {
  const s = createCodexAutoSchedule();
  const limit = (retryAfterMs) => ({ status: 'error', errorKind: 'rate_limit', retryAfterMs });
  s.record('a', limit(20 * minute), now);
  s.recordThrottle('a', limit(minute), now + minute);
  s.record('a', quota(10), now + 2 * minute);
  s.invalidate();
  assert.ok(s.due('b', now));
  assert.equal(s.due('a', now + 20 * minute - 1), false);
  assert.ok(s.due('a', now + 20 * minute));
  for (const bad of [0, -1, NaN, '1', Infinity]) {
    s.recordThrottle('a', limit(bad), now);
    assert.equal(s.throttled('a', now), false);
  }
});

test('offline observations do not create waits or overwrite known cooling', () => {
  const s = createCodexAutoSchedule();
  s.record('cool', quota(80), now);
  for (const errorKind of ['timeout', 'network', 'server']) {
    for (const tag of ['ready', 'cool']) s.record(tag, { status: 'error', errorKind }, now + minute);
    assert.ok(s.due('ready', now + minute));
    assert.equal(s.due('cool', now + 20 * minute), false);
  }
});
