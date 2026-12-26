import assert from 'node:assert/strict';
import test from 'node:test';
import { codexAutoExhausted, codexAutoTargetEligible, codexAutoWeeklyRanking,
  codexManualPlusQuotaReason, coolingUntil, resetTime, standbyPriority } from './codex-auto-policy.mjs';

const now = 1_800_000_000_000, day = 86_400_000;
const five = (usedPercent) => ({ windowSeconds: 18000, usedPercent, resetAt: now + 300_000 });
const week = (usedPercent) => ({ windowSeconds: 604800, usedPercent, resetAt: now + 2 * day });
const plus = (short = 10, weekly = 20, overrides) => ({ status: 'ok', complete: true, allowed: true,
  limitReached: false, plan: 'plus', windows: [five(short), week(weekly)], lastSuccessAt: now, ...overrides });
const lite = (used, overrides) => plus(0, 0, { plan: 'prolite', windows: [week(used)], ...overrides });
const blocked = { allowed: false, limitReached: true };

test('only automatic targets reserve headroom at 80% five-hour, not weekly', () => {
  for (const value of [0, 79.999, 80, 95, 99.999]) {
    const q = plus(value, value);
    assert.equal(codexAutoTargetEligible(q, 'plus'), value < 80);
    assert.ok(codexAutoTargetEligible(plus(79, value), 'plus'));
    assert.equal(codexAutoTargetEligible(lite(0, { windows: [week(0), five(value)] }), 'prolite'), value < 80);
    assert.equal(codexManualPlusQuotaReason(q), null);
    assert.equal(codexAutoExhausted(q, 'plus'), false);
  }
  for (const flags of [blocked, {}]) {
    assert.equal(codexManualPlusQuotaReason(plus(100, 20, flags)), 'five-hour');
    assert.equal(codexManualPlusQuotaReason(plus(10, 100, flags)), 'weekly');
    assert.equal(codexManualPlusQuotaReason(plus(100, 100, flags)), 'weekly');
    assert.equal(codexAutoTargetEligible(plus(100, 20, flags), 'plus'), false);
    assert.equal(codexAutoTargetEligible(lite(100, flags), 'prolite'), false);
  }
});

test('ambiguous source errors require a complete blocked window, not just a rounded display', () => {
  assert.ok(codexAutoExhausted(plus(100, 0, blocked), 'plus'));
  assert.ok(codexAutoExhausted(plus(0, 100, blocked), 'plus'));
  assert.ok(codexAutoExhausted(lite(100, blocked), 'prolite'));
  for (const q of [plus(100), plus(10, 100), plus(99.99, 99.99, blocked), plus(100, 10, { limitReached: true }),
    plus(100, 10, { allowed: false }), plus(100, 10, { ...blocked, complete: false }),
    plus(100, 10, { ...blocked, status: 'stale' }), plus(101, 0, blocked), lite(100, blocked),
    plus(10, 10, { ...blocked, windows: [five(10), week(10), { windowSeconds: 3600, usedPercent: 100 }] })]) {
    assert.equal(codexAutoExhausted(q, 'plus'), false);
  }
});

test('target must match a paid plan, exact window definitions and fresh provider booleans', () => {
  assert.ok(codexAutoTargetEligible(lite(90), 'prolite'));
  assert.equal(codexAutoTargetEligible(plus(), 'prolite'), false);
  assert.equal(codexAutoTargetEligible(plus()), false);
  assert.equal(codexAutoTargetEligible(plus(0, 0, { plan: 'free' }), 'free'), false);
  for (const overrides of [{status:'stale'}, {unauthorized:true}, {status:'error'}, {complete:1}, {complete:false},
    {allowed:false}, {allowed:'true'}, {limitReached:true}, {limitReached:0}, {limitReached:undefined}, {plan:'prolite'}]) {
    assert.equal(codexAutoTargetEligible(plus(10, 10, overrides), 'plus'), false);
  }
  for (const windows of [null, [], [five(0)], [week(0)], [five(0), week(10), week(10)], [five(0), null],
    [five(-1), week(20)], [five(NaN), week(10)], [five(10), week('20')], [five(101), week(10)],
    [{ ...five(0), windowSeconds: '18000' }, week(0)], [five(0), week(10), { windowSeconds: 500, usedPercent: 100 }]]) {
    const q = plus(10, 10, { windows });
    assert.equal(codexAutoTargetEligible(q, 'plus'), false);
    assert.equal(codexManualPlusQuotaReason(q), 'unavailable');
  }
});

test('rank by full weekly remainder divided by fractional days, clamped to at least one', () => {
  for (const days of [0.1, 1, 1.5, 2, 7]) {
    const q = plus(95, 96);
    q.windows[1].resetAt = now + days * day;
    assert.deepEqual(codexAutoWeeklyRanking(q, now), { weeklyRemaining: 4, score: 4 / Math.max(1, days),
      resetInSeconds: days * 86400, fallbackReason: null });
  }
  const q = plus();
  q.windows[1] = { windowSeconds: 604800, usedPercent: 20, resetAfterSeconds: 3 * 86400 };
  assert.equal(codexAutoWeeklyRanking(q, now + day).score, 40);
  assert.equal(codexAutoWeeklyRanking(lite(5), now).fallbackReason, 'plan-not-ranked');
  assert.equal(codexAutoWeeklyRanking(null, now).fallbackReason, 'ineligible');
  assert.equal(codexAutoWeeklyRanking(plus(), NaN).fallbackReason, 'invalid-now');
  for (const [resetAt, reason] of [[null, 'missing-reset'], [NaN, 'invalid-reset'], [now, 'reset-not-future'], [now + 8 * day, 'reset-too-far']]) {
    const item = plus(); item.windows[1].resetAt = resetAt;
    assert.equal(codexAutoWeeklyRanking(item, now).fallbackReason, reason);
  }
});

test('full Plus weeks get a fixed 2x score based on the successful query, not cache age', () => {
  const q = plus(0, 0);
  const week = q.windows[1];
  week.resetAt = now + 7 * day;
  for (const age of [0, day / 2, 6 * day]) {
    assert.deepEqual(codexAutoWeeklyRanking(q, now + age), {
      weeklyRemaining: 100, resetInSeconds: (7 * day - age) / 1000, score: 200 / 7, fallbackReason: null });
    assert.equal(standbyPriority('plus', q, now + age), 200 / 7);
  }
  assert.equal(standbyPriority('plus', q, now + 7 * day), 100 / 7);
  week.resetAt = null;
  week.resetAfterSeconds = 604800;
  assert.equal(standbyPriority('plus', q, now + day), 200 / 7);
});

test('boost requires exactly full quota and a trustworthy observation strictly above 6.9 days', () => {
  const q = plus(0, 0);
  const week = q.windows[1];
  week.resetAt = now + 596_160_000;
  assert.equal(standbyPriority('plus', q, now), 100 / 6.9);
  week.resetAt++;
  assert.equal(standbyPriority('plus', q, now), 200 / 7);
  week.resetAt = now + 7 * day;
  week.usedPercent = 0.01;
  assert.equal(standbyPriority('plus', q, now + day), 99.99 / 6);
  week.usedPercent = 0;
  for (const lastSuccessAt of [undefined, now + 1, now - day]) {
    assert.equal(codexAutoWeeklyRanking({ ...q, lastSuccessAt }, now).score, 100 / 7);
  }
  q.lastSuccessAt = now + day;
  assert.equal(standbyPriority('plus', q, now + 2 * day), 100 / 5);
});

test('cooling respects the last blocking window and validates reset bounds', () => {
  assert.equal(coolingUntil(plus(79.99, 99), now), null);
  assert.equal(coolingUntil(plus(80, 99), now), now + 300_000);
  assert.equal(coolingUntil(plus(100, 20), now), now + 300_000);
  assert.equal(coolingUntil(plus(100, 100, blocked), now), now + 2 * day);
  assert.equal(coolingUntil(lite(100, blocked), now), now + 2 * day);
  assert.equal(resetTime({ ...five(10), resetAt: null, resetAfterSeconds: 90 }, now), now + 90_000);
  for (const resetAt of [now, now - 1, now + day, NaN, Infinity, '123']) {
    assert.equal(resetTime({ ...five(100), resetAt }, now), null);
  }
});

test('recovered five-hour candidates keep their weekly priority; a weekly reset only predicts a new week', () => {
  const item = plus(100, 50, blocked);
  assert.equal(standbyPriority('plus', item, now), 25);
  assert.equal(standbyPriority('plus', plus(10, 100, blocked), now + 2 * day), 100 / 7);
  assert.equal(standbyPriority('plus', null, now), -1);
  assert.equal(standbyPriority('plus', { ...item, lastSuccessAt: now + 1 }, now), -1);
  assert.equal(standbyPriority('prolite', lite(0), now), -2);
});
