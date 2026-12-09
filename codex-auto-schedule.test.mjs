import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexAutoSchedule } from './codex-auto-schedule.mjs';

const M = 60_000, NOW = 1_800_000_000_000;
const quota = (used, options = {}) => ({
  status: 'ok', plan: 'plus', complete: true, allowed: true, limitReached: false,
  windows: [
    { windowSeconds: 18000, usedPercent: used, resetAt: NOW + 4 * 60 * M },
    { windowSeconds: 604800, usedPercent: 10, resetAt: NOW + 6 * 24 * 60 * M },
  ], ...options,
});
const record = (s, used, time = NOW, role = 'active') => s.record('a', quota(used), time, { role });

test('base bands include exact boundaries and due follows absolute time', () => {
  for (const [value, minutes] of [[0, 10], [29.99, 10], [30, 10], [30.01, 5], [69.99, 5], [70, 2], [70.01, 2], [74.99, 2], [75, 1], [75.01, 1], [80, 1], [100, 1]]) {
    const s = createCodexAutoSchedule();
    assert.equal(s.due('a', NOW), true);
    assert.deepEqual(record(s, value), { nextAt: NOW + minutes * M, reason: 'usage' });
    assert.equal(s.nextAt('a', NOW), NOW + minutes * M);
    assert.equal(s.due('a', NOW + minutes * M - 1), false);
    assert.equal(s.due('a', NOW + minutes * M), true);
  }
});

test('rapid rise advances low-usage check, clamps to a minute and ignores decreases/reset changes', () => {
  let s = createCodexAutoSchedule();
  record(s, 0); assert.equal(record(s, 30, NOW + M).nextAt, NOW + 2 * M);
  s = createCodexAutoSchedule();
  record(s, 20); assert.equal(record(s, 30, NOW + 2 * M).nextAt, NOW + 6.5 * M);
  s = createCodexAutoSchedule();
  record(s, 70); assert.equal(record(s, 73, NOW + 4 * M).nextAt, NOW + 5 * M + 20_000);
  s = createCodexAutoSchedule();
  record(s, 70); assert.equal(record(s, 74, NOW + 5 * M).nextAt, NOW + 6 * M);
  s = createCodexAutoSchedule();
  record(s, 70); assert.equal(record(s, 75, NOW + 5 * M).nextAt, NOW + 6 * M);
  s = createCodexAutoSchedule();
  record(s, 70); assert.equal(record(s, 80, NOW + 5 * M).nextAt, NOW + 6 * M);
  s = createCodexAutoSchedule();
  record(s, 29); assert.equal(record(s, 10, NOW + M).nextAt, NOW + 11 * M);
  s = createCodexAutoSchedule();
  record(s, 0);
  const q = quota(30); q.windows[0].resetAt += 5 * 60 * M;
  assert.equal(s.record('a', q, NOW + M).nextAt, NOW + 11 * M);
  s = createCodexAutoSchedule();
  record(s, 0); assert.equal(record(s, 30, NOW + 31 * M).nextAt, NOW + 41 * M);
});

test('candidates wait independently for all blocking windows, never assume reset grants eligibility', () => {
  const s = createCodexAutoSchedule();
  const a = quota(90); a.windows[0].resetAt = NOW + 2 * M;
  const b = quota(100); b.allowed = false; b.limitReached = true;
  b.windows[0].resetAt = NOW + 4 * M; b.windows[1].usedPercent = 100; b.windows[1].resetAt = NOW + 20 * M;
  assert.equal(s.record('a', a, NOW, { role: 'candidate' }).nextAt, NOW + 2 * M);
  assert.equal(s.record('b', b, NOW, { role: 'candidate' }).nextAt, NOW + 20 * M);
  assert.equal(s.due('a', NOW + 2 * M), true);
  assert.equal(s.due('b', NOW + 2 * M), false);
  assert.equal(s.record('b', b, NOW + 20 * M, { role: 'candidate' }).nextAt, NOW + 50 * M);
  assert.equal(record(s, 79.99, NOW, 'candidate').nextAt, NOW + M);
});

test('candidate five-hour wait starts exactly at 80%, without affecting active accounts', () => {
  for (const [used, reason, minutes] of [[79.99, 'usage', 1], [80, 'candidate-wait', 120], [80.01, 'candidate-wait', 120]]) {
    const s = createCodexAutoSchedule();
    const q = quota(used); q.windows[0].resetAt = NOW + 120 * M;
    assert.deepEqual(s.record('a', q, NOW, { role: 'candidate' }), { nextAt: NOW + minutes * M, reason });
    assert.deepEqual(s.record('active', q, NOW, { role: 'active' }), { nextAt: NOW + M, reason: 'usage' });
  }
  const s = createCodexAutoSchedule();
  const q = quota(80); q.windows[0].resetAt = null;
  assert.deepEqual(s.record('a', q, NOW, { role: 'candidate' }), { nextAt: NOW + 30 * M, reason: 'candidate-wait' });
});

test('missing, past or implausible resets use low-frequency fallback', () => {
  for (const reset of [null, NaN, NOW - M, NOW, NOW + 6 * 60 * M]) {
    const s = createCodexAutoSchedule(); const q = quota(90); q.windows[0].resetAt = reset;
    assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
  }
  const s = createCodexAutoSchedule(); const q = quota(90);
  q.windows[0].resetAt = null; q.windows[1].usedPercent = 100; q.windows[1].resetAt = NOW + 60 * M;
  q.allowed = false; q.limitReached = true;
  assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
  const blocked = quota(50, { allowed: false, limitReached: true });
  assert.equal(s.record('b', blocked, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
});

test('all exhausted windows constrain candidate wait, including additional durations', () => {
  const s = createCodexAutoSchedule();
  const q = quota(90, { allowed: false, limitReached: true });
  q.windows[0].resetAt = NOW + 2 * M;
  q.windows.push({ windowSeconds: 3600, usedPercent: 100, resetAt: NOW + 45 * M });
  assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 45 * M);
  q.windows[2].resetAt = null;
  assert.equal(s.record('b', q, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
  q.windows[0].usedPercent = 10;
  q.windows[2].resetAt = NOW + 45 * M;
  assert.equal(s.record('c', q, NOW, { role: 'candidate' }).nextAt, NOW + 45 * M);
});

test('relative reset is anchored at sampling time and bounded by its window', () => {
  for (const [seconds, expected] of [[10, 1], [1800, 30], [18000, 300], [0, 30], [-1, 30], [Infinity, 30], [19000, 30]]) {
    const s = createCodexAutoSchedule();
    const q = quota(90); q.windows[0].resetAt = null; q.windows[0].resetAfterSeconds = seconds;
    assert.equal(s.record('a', q, NOW + M, { role: 'candidate' }).nextAt, NOW + M + expected * M);
  }
  const s = createCodexAutoSchedule();
  const q = quota(90); q.windows[0].resetAt = NOW - M; q.windows[0].resetAfterSeconds = 120;
  assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
});

test('candidate flags must be coherent and agree with exhaustion', () => {
  for (const [allowed, limitReached, percent] of [[true, true, 90], [false, false, 90], [null, false, 90], [false, true, 90], [true, false, 100]]) {
    const s = createCodexAutoSchedule();
    const q = quota(percent, { allowed, limitReached }); q.windows[0].resetAt = NOW + 180 * M;
    assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 30 * M);
  }
  const s = createCodexAutoSchedule();
  const q = quota(100, { allowed: false, limitReached: true }); q.windows[0].resetAt = NOW + 180 * M;
  assert.equal(s.record('a', q, NOW, { role: 'candidate' }).nextAt, NOW + 180 * M);
});

test('401, network and 429 have independent exponential backoff; honor Retry-After', () => {
  const s = createCodexAutoSchedule();
  const auth = { status: 'error', unauthorized: true };
  const net = { status: 'error', errorKind: 'network' };
  const rate = { status: 'error', errorKind: 'rate_limit', retryAfterMs: 8 * 60 * M };
  assert.equal(s.record('a', auth, NOW).nextAt, NOW + 30 * M);
  assert.equal(s.record('a', net, NOW).nextAt, NOW + M);
  assert.equal(s.record('a', auth, NOW).nextAt, NOW + 60 * M);
  assert.equal(s.record('a', { status: 'error', error: 'HTTP 429：额度接口查询失败' }, NOW).nextAt, NOW + M);
  assert.equal(s.record('b', rate, NOW).nextAt, NOW + 8 * 60 * M);
  assert.equal(s.record('c', auth, NOW).nextAt, NOW + 30 * M);
  record(s, 20);
  assert.equal(s.record('a', auth, NOW).nextAt, NOW + 30 * M);
});

test('server Retry-After survives every invalidate, successful manual observation, and shorter limits', () => {
  const s = createCodexAutoSchedule();
  const limit = { status: 'error', errorKind: 'rate_limit', retryAfterMs: 120 * M };
  s.record('a', limit, NOW); s.record('b', limit, NOW);
  assert.equal(s.throttled('a', NOW), true);
  assert.equal(s.throttled('a', NaN), true);
  assert.equal(s.throttled('other', NOW), false);
  s.invalidate('a');
  assert.deepEqual(s.next('a', NOW), { at: NOW + 120 * M, reason: 'rate-limit-server' });
  assert.equal(s.due('a', NOW + M), false);
  assert.equal(record(s, 10, NOW + M).nextAt, NOW + 120 * M);
  s.record('a', { ...limit, retryAfterMs: M }, NOW + 2 * M);
  assert.equal(s.nextAt('a', NOW + 2 * M), NOW + 120 * M);
  s.invalidate();
  assert.equal(s.nextAt('a', NOW + 119 * M), NOW + 120 * M);
  assert.equal(s.nextAt('b', NOW + 119 * M), NOW + 120 * M);
  assert.equal(s.throttled('a', NOW + 120 * M), false);
  assert.equal(s.due('a', NOW + 120 * M), true);
  assert.equal(s.next('a', NOW + 120 * M), null);
});

test('late stale 429 records only its server deadline, not old ordinary scheduling state', () => {
  const s = createCodexAutoSchedule();
  record(s, 0); s.invalidate();
  const limited = { status: 'error', errorKind: 'rate_limit', retryAfterMs: 2 * M };
  assert.equal(s.recordThrottle('a', limited, NOW), NOW + 2 * M);
  assert.equal(s.due('a', NOW + M), false);
  assert.equal(s.due('a', NOW + 2 * M), true);
  assert.equal(s.next('a', NOW + 2 * M), null);
  assert.equal(s.recordThrottle('a', { status: 'error', errorKind: 'network', retryAfterMs: M }, NOW), null);
  assert.equal(s.recordThrottle('a', { ...limited, retryAfterMs: -1 }, NOW), null);
  assert.equal(s.recordThrottle('a', { ...limited, unauthorized: true }, NOW), null);
  assert.equal(s.due('a', NOW), true);
});

test('incomplete data and Pro Lite use conservative bounded defaults', () => {
  const s = createCodexAutoSchedule();
  for (const q of [quota(10, { complete: false }), quota(10, { windows: [] }), quota(10, { plan: 'free' }), quota(NaN)]) {
    assert.equal(s.record('a', q, NOW).nextAt, NOW + 30 * M);
  }
  const pro = quota(0, { plan: 'prolite', windows: [{ windowSeconds: 604800, usedPercent: 10 }] });
  assert.equal(s.record('p', pro, NOW).nextAt, NOW + 5 * M);
  assert.equal(s.due('never', NOW), true);
});

test('no-target defer bounds scan frequency without shortening existing or server deadlines', () => {
  const s = createCodexAutoSchedule();
  record(s, 80);
  assert.deepEqual(s.defer('a', NOW), { at: NOW + 5 * M, reason: 'no-target-wait' });
  assert.equal(s.due('a', NOW + 4 * M), false);
  assert.equal(s.due('a', NOW + 5 * M), true);
  s.record('b', quota(10), NOW);
  assert.deepEqual(s.defer('b', NOW), { at: NOW + 10 * M, reason: 'usage' });
  s.recordThrottle('b', { status: 'error', errorKind: 'rate_limit', retryAfterMs: 30 * M }, NOW);
  assert.deepEqual(s.defer('b', NOW), { at: NOW + 30 * M, reason: 'rate-limit-server' });
  assert.equal(s.defer('missing', NOW), null);
});

test('rollback discards old deadline and rate; invalid clocks do not query', () => {
  const s = createCodexAutoSchedule(); record(s, 0);
  assert.deepEqual(s.next('a', NOW - M), { at: NOW, reason: 'clock-rollback' });
  assert.equal(s.due('a', NaN), false);
  assert.equal(s.next('a', Infinity), null);
  assert.deepEqual(s.record('b', quota(1), NaN), { nextAt: null, reason: 'clock-invalid' });
  record(s, 1, NOW + M);
  assert.deepEqual(record(s, 30, NOW), { nextAt: NOW + M, reason: 'clock-rollback' });
});

test('invalidate one or all account identities clears all history', () => {
  const s = createCodexAutoSchedule(); record(s, 0); s.record('b', quota(90), NOW);
  s.invalidate('a'); assert.equal(s.next('a', NOW), null); assert.ok(s.next('b', NOW));
  assert.equal(record(s, 30, NOW + M).nextAt, NOW + 11 * M);
  s.invalidate(); assert.equal(s.next('a', NOW), null); assert.equal(s.next('b', NOW), null);
});
