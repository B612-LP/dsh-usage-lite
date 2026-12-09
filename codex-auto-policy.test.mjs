import assert from "node:assert/strict";
import test from "node:test";
import { codexAutoIntent, codexAutoTargetEligible, codexAutoTargetEligibleForReason, codexAutoWeeklyRanking, pickCodexAutoTarget } from "./codex-auto-policy.mjs";

const FIVE_HOURS = 18_000;
const SEVEN_DAYS = 604_800;
const five = (usedPercent) => ({ label: "5 小时窗口", windowSeconds: FIVE_HOURS, usedPercent });
const week = (usedPercent) => ({ label: "周窗口（7 天）", windowSeconds: SEVEN_DAYS, usedPercent });
const quota = (plan, windows, overrides = {}) => ({
  status: "ok", complete: true, allowed: true, limitReached: false, plan, windows, ...overrides,
});
const plus = (fiveUsed = 10, weekUsed = 20, overrides) => quota("plus", [five(fiveUsed), week(weekUsed)], overrides);
const proLite = (weekUsed = 20, overrides) => quota("prolite", [week(weekUsed)], overrides);
const acct = (id, freshQuota) => ({ id, quota: freshQuota });
const pick = (activeQuota, candidates, active = { id: "current" }) => pickCodexAutoTarget({ active, activeQuota, candidates });
const noSwitch = (reason) => ({ target: null, reason });

test("only the exact Plus 5h window triggers at 80%, while the source is still open", () => {
  const target = acct("plus-alternate", plus());
  for (const percentage of [0, 79.999]) {
    const active = plus(percentage, 94.999);
    assert.equal(codexAutoIntent(active), null);
    assert.deepEqual(pick(active, [target]), noSwitch("unchanged"));
  }
  for (const percentage of [80, 80.001, 90, 99.9]) {
    const active = plus(percentage, 90);
    assert.equal(codexAutoIntent(active), "threshold");
    assert.deepEqual(pick(active, [target]), { target, reason: "threshold" });
  }
  for (const replacement of [
    { ...five(95), windowSeconds: FIVE_HOURS - 1 },
    { ...five(95), windowSeconds: FIVE_HOURS + 1 },
    { ...five(95), windowSeconds: String(FIVE_HOURS) },
    { label: "5 小时窗口", usedPercent: 95 },
  ]) {
    const active = plus(10, 10, { windows: [replacement, week(30)] });
    assert.equal(codexAutoIntent(active), null);
    assert.deepEqual(pick(active, [target]), noSwitch("active-unavailable"));
  }
  const roundedExtra = plus(79.999, 40, { windows: [five(79.999), week(40), { ...five(95), windowSeconds: FIVE_HOURS + 1 }] });
  assert.equal(codexAutoIntent(roundedExtra), null);
  assert.deepEqual(pick(roundedExtra, [target]), noSwitch("unchanged"));
});

test("only a complete active Plus 5h exhaustion allows coherent blocked provider flags", () => {
  const target = acct("available", plus());
  for (const active of [plus(100), plus(100, 20, { allowed: false, limitReached: true })]) {
    assert.equal(codexAutoIntent(active), "threshold");
    assert.deepEqual(pick(active, [target]), { target, reason: "threshold" });
    assert.equal(codexAutoTargetEligible(active, "plus"), false);
  }
  for (const active of [
    plus(99.9, 20, { allowed: false, limitReached: true }),
    plus(100, 20, { allowed: false, limitReached: false }),
    plus(100, 20, { allowed: true, limitReached: true }),
    plus(100, 20, { allowed: undefined, limitReached: true }),
    plus(100, 20, { allowed: false, limitReached: undefined }),
    plus(100, 20, { allowed: "false", limitReached: true }),
    plus(100, 20, { complete: false, allowed: false, limitReached: true }),
    plus(100, 20, { status: "error", allowed: false, limitReached: true }),
    plus(101, 20, { allowed: false, limitReached: true }),
    plus(100, 20, { windows: [five(100)], allowed: false, limitReached: true }),
    plus(100, 20, { windows: [five(100), five(100), week(20)], allowed: false, limitReached: true }),
    quota("prolite", [five(100), week(20)], { allowed: false, limitReached: true }),
  ]) {
    assert.equal(codexAutoIntent(active), null);
    assert.deepEqual(pick(active, [target]), noSwitch("active-unavailable"));
  }
});

test("threshold prefers another eligible Plus in allowlist order, then Pro Lite in allowlist order", () => {
  const active = plus(80);
  const excludedCurrent = acct("current", plus());
  const firstProLite = acct("pro-lite-a", proLite(90));
  const secondProLite = acct("pro-lite-b", proLite(30));
  const atThreshold = acct("plus-at-threshold", plus(80));
  const firstPlus = acct("plus-a", plus(79.999, 94.999));
  const secondPlus = acct("plus-b", plus(0, 0));
  const invalidId = acct(" ", plus());
  assert.deepEqual(pick(active, [null, excludedCurrent, invalidId, firstProLite, secondProLite, atThreshold, firstPlus, secondPlus]),
    { target: firstPlus, reason: "threshold" });
  assert.deepEqual(pick(active, [excludedCurrent, firstProLite, secondProLite, atThreshold]),
    { target: firstProLite, reason: "threshold" });
});

test("recover from Pro Lite only to an eligible Plus, without preempting a healthy Plus", () => {
  const active = proLite(96);
  const exhaustedPlus = acct("plus-exhausted", plus(5, 100));
  const unrecoveredPlus = acct("plus-unrecovered", plus(80));
  const recoveredPlus = acct("plus-recovered", plus(79.999, 99));
  const anotherProLite = acct("prolite-alternate", proLite());
  assert.equal(codexAutoIntent(active), "recovery");
  assert.deepEqual(pick(active, [exhaustedPlus, unrecoveredPlus, anotherProLite]), noSwitch("no-target"));
  assert.deepEqual(pick(active, [exhaustedPlus, unrecoveredPlus, anotherProLite, recoveredPlus]),
    { target: recoveredPlus, reason: "recovery" });
  assert.deepEqual(pick(plus(0), [recoveredPlus]), noSwitch("unchanged"));
});

test("source failures, unsupported plans, hard limits, and missing identity never trigger routing", () => {
  const target = acct("available", plus());
  for (const active of [
    null, undefined, {},
    plus(95, 20, { status: "error" }),
    plus(95, 20, { status: "stale" }),
    plus(95, 20, { status: "unconfigured" }),
    plus(95, 20, { complete: false }),
    plus(95, 20, { allowed: false }),
    plus(95, 20, { limitReached: true }),
    proLite(100),
    proLite(30, { allowed: false }),
    quota("free", [five(99), week(30)]),
    quota("unexpected", [five(99), week(30)]),
  ]) {
    assert.equal(codexAutoIntent(active), null);
    assert.deepEqual(pick(active, [target]), noSwitch("active-unavailable"));
  }
  assert.deepEqual(pick(plus(99), [target], null), noSwitch("active-unavailable"));
  assert.deepEqual(pick(plus(99), [target], { id: "" }), noSwitch("active-unavailable"));
});

test("target requires exact provider booleans, complete fresh evidence and the expected plan", () => {
  assert.equal(codexAutoTargetEligible(plus(), "plus"), true);
  assert.equal(codexAutoTargetEligible(proLite(), "prolite"), true);
  assert.equal(codexAutoTargetEligible(plus(), "prolite"), false);
  assert.equal(codexAutoTargetEligible(proLite(), "plus"), false);
  assert.equal(codexAutoTargetEligible(quota("free", [week(0)]), "free"), false);
  assert.equal(codexAutoTargetEligible(quota("unknown", [week(0)]), "unknown"), false);
  assert.equal(codexAutoTargetEligible(plus()), false);
  for (const overrides of [
    { status: "stale" }, { status: "error" }, { status: "unconfigured" }, { status: undefined },
    { complete: false }, { complete: undefined }, { complete: 1 },
    { allowed: false }, { allowed: undefined }, { allowed: "true" }, { allowed: 1 },
    { limitReached: true }, { limitReached: undefined }, { limitReached: "false" }, { limitReached: 0 },
  ]) assert.equal(codexAutoTargetEligible(plus(10, 10, overrides), "plus"), false);
});

test("all applicable windows need numeric headroom; required durations cannot be inferred from the label", () => {
  const limits = [five(20), week(20)];
  const extraWindow = { windowSeconds: 7200, usedPercent: 90 };
  const testPlus = (windows) => codexAutoTargetEligible(quota("plus", windows), "plus");
  const testProLite = (windows) => codexAutoTargetEligible(quota("prolite", windows), "prolite");
  assert.equal(testPlus([...limits, extraWindow]), true);
  assert.equal(testPlus([{ ...week(20), label: "different" }, { ...five(20), label: null }]), true);
  assert.equal(testProLite([week(99.999)]), true);
  assert.equal(testProLite([week(99), five(80)]), true);
  assert.equal(testProLite([week(99), five(89.999)]), true);
  assert.equal(testProLite([week(99), five(90)]), false);
  assert.equal(testPlus([five(79.999), week(99.999)]), true);
  assert.equal(testPlus([five(80), week(0)]), false);
  assert.equal(testPlus([five(80.001), week(0)]), false);
  for (const windows of [null, {}, [], [limits[0]], [limits[1]], [...limits, limits[0]],
    [limits[0], { ...limits[1], windowSeconds: SEVEN_DAYS - 1 }],
    [limits[0], { ...limits[1], windowSeconds: String(SEVEN_DAYS) }],
    [limits[0], { ...limits[1], windowSeconds: undefined }],
    [five(90), week(10)], [five(0), week(100)],
    [...limits, { ...extraWindow, usedPercent: 100 }],
    [...limits, null], [...limits, {}], [...limits, ,],
  ]) assert.equal(testPlus(windows), false);
  for (const bad of ["90", NaN, Infinity, -Infinity, -1, 101, null, undefined, false]) {
    assert.equal(testPlus([five(bad), week(10)]), false);
    assert.equal(testPlus([five(10), week(bad)]), false);
    assert.equal(testProLite([week(bad)]), false);
  }
  for (const bad of ["7200", NaN, Infinity, -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(testPlus([...limits, { ...extraWindow, windowSeconds: bad }]), false);
  }
  assert.equal(testProLite([{ ...week(0), windowSeconds: SEVEN_DAYS + 1 }]), false);
});

test("all unusable yields no target and never selects a Free or unknown plan", () => {
  const active = plus(95);
  assert.deepEqual(pick(active, [
    acct("free", quota("free", [five(0), week(0)])),
    acct("other", quota("plus-like", [five(0), week(0)])),
    acct("stale-plus", plus(0, 0, { status: "stale" })),
    acct("incomplete-plus", plus(0, 0, { complete: false })),
    acct("limited-plus", plus(0, 0, { limitReached: true })),
    acct("plus-at-threshold", plus(80, 0)),
    acct("prolite-exhausted", proLite(100)),
    acct("prolite-missing-weekly", quota("prolite", [])),
  ]), noSwitch("no-target"));
  assert.deepEqual(pick(active, []), noSwitch("no-target"));
});

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const atWeekReset = (q, resetAt) => ({
  ...q, windows: q.windows.map((w) => w.windowSeconds === SEVEN_DAYS ? { ...w, resetAt } : w),
});
const chooseAt = (activeQuota, candidates, now = NOW) => pickCodexAutoTarget({
  active: { id: "current" }, activeQuota, candidates, now,
});

test("weekly score favors available quota and proximity, capped at one day", () => {
  const cases = [
    [20, HOUR, 75], [20, 24 * HOUR, 75], [20, 48 * HOUR, 37.5],
    [60, 48 * HOUR, 17.5], [0, 7 * 24 * HOUR, 95 / 7],
    [95, HOUR, 0], [99, HOUR, 0],
  ];
  for (const [used, delta, expected] of cases) {
    const ranking = codexAutoWeeklyRanking(atWeekReset(plus(0, used), NOW + delta), NOW);
    assert.equal(ranking.weeklyRemaining, 100 - used);
    assert.equal(ranking.resetInSeconds, delta / 1000);
    assert.ok(Math.abs(ranking.score - expected) < 1e-12);
    assert.equal(ranking.fallbackReason, null);
  }
  // 5h reset and the source account's weekly reset are unrelated to target scoring.
  const slow = acct("slow", atWeekReset(plus(0, 0), NOW + 7 * 24 * HOUR));
  const fastQuota = atWeekReset(plus(79, 70), NOW + HOUR);
  fastQuota.windows[0].resetAt = NOW + 7 * 24 * HOUR;
  const fast = acct("fast", fastQuota);
  assert.deepEqual(chooseAt(plus(80), [slow, fast]), { target: fast, reason: "threshold" });
  assert.deepEqual(chooseAt(proLite(), [slow, fast]), { target: fast, reason: "recovery" });
});

test("priorities and admission remain unchanged even when excluded accounts score well", () => {
  const p = acct("plus", atWeekReset(plus(79, 99), NOW + 7 * 24 * HOUR));
  const l = acct("prolite", atWeekReset(proLite(0), NOW + HOUR));
  const invalid = acct("invalid", atWeekReset(plus(80, 0), NOW + HOUR));
  const activeId = acct("current", atWeekReset(plus(0, 0), NOW + HOUR));
  assert.deepEqual(chooseAt(plus(80), [l, activeId, invalid, p]), { target: p, reason: "threshold" });
  assert.deepEqual(chooseAt(proLite(), [l, activeId, invalid, p]), { target: p, reason: "recovery" });
  assert.deepEqual(chooseAt(proLite(), [l, invalid]), noSwitch("no-target"));
  const l2 = acct("better-lite", atWeekReset(proLite(0), NOW + 2 * HOUR));
  assert.deepEqual(chooseAt(plus(80), [l, l2]), { target: l, reason: "threshold" });
  const l3 = acct("worse-lite", atWeekReset(proLite(50), NOW + 2 * HOUR));
  assert.deepEqual(chooseAt(plus(80), [l3, l]), { target: l3, reason: "threshold" });
  assert.deepEqual(chooseAt(plus(80), [l, l3]), { target: l, reason: "threshold" });
  assert.deepEqual(chooseAt(plus(79), [p]), noSwitch("unchanged"));
});

test("unknown times rank after known scores; ties and all unknown preserve list order", () => {
  const unknown = acct("unknown", plus(0, 0));
  const low = acct("low", atWeekReset(plus(0, 94), NOW + 7 * 24 * HOUR));
  const same = acct("same", atWeekReset(plus(0, 94), NOW + 7 * 24 * HOUR));
  const otherUnknown = acct("other-unknown", atWeekReset(plus(0, 1), NOW - 1));
  assert.deepEqual(chooseAt(plus(80), [unknown, low]), { target: low, reason: "threshold" });
  assert.deepEqual(chooseAt(plus(80), [same, low]), { target: same, reason: "threshold" });
  const halfNow = acct("half-now", atWeekReset(plus(0, 47.5), NOW + HOUR));
  const fullLater = acct("full-later", atWeekReset(plus(0, 0), NOW + 48 * HOUR));
  assert.deepEqual(chooseAt(plus(80), [fullLater, halfNow]), { target: fullLater, reason: "threshold" });
  const unknownPlus = acct("unknown-plus", plus());
  const knownLite = acct("known-lite", atWeekReset(proLite(0), NOW + HOUR));
  assert.deepEqual(chooseAt(plus(80), [knownLite, unknownPlus]), { target: unknownPlus, reason: "threshold" });
  assert.deepEqual(chooseAt(plus(80), [otherUnknown, unknown]), { target: otherUnknown, reason: "threshold" });
  assert.deepEqual(chooseAt(plus(80), [unknown, low], NaN), { target: unknown, reason: "threshold" });
  // Preserve legacy behavior when no now is supplied and no weekly reset exists.
  assert.deepEqual(pick(plus(80), [unknown, otherUnknown]), { target: unknown, reason: "threshold" });
});

test("weekly timing bounds, malformed timestamps, and invalid clock fail safely", () => {
  const base = plus(0, 30);
  const ranking = (reset, now = NOW) => codexAutoWeeklyRanking(atWeekReset(base, reset), now);
  for (const reset of [null, undefined]) assert.equal(ranking(reset).fallbackReason, "missing-reset");
  const relativeOnly = atWeekReset(base, null);
  relativeOnly.windows[1].resetAfterSeconds = 60;
  assert.equal(codexAutoWeeklyRanking(relativeOnly, NOW).fallbackReason, "missing-reset");
  for (const reset of [NaN, Infinity, -Infinity, "1800000000001", -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 8_640_000_000_000_001, false, {}]) {
    assert.deepEqual(ranking(reset), { weeklyRemaining: 70, resetInSeconds: null, score: null, fallbackReason: "invalid-reset" });
  }
  for (const reset of [NOW, NOW - 1]) assert.equal(ranking(reset).fallbackReason, "reset-not-future");
  assert.equal(ranking(NOW + SEVEN_DAYS * 1000 + 300_000).fallbackReason, null);
  assert.equal(ranking(NOW + SEVEN_DAYS * 1000 + 300_001).fallbackReason, "reset-too-far");
  assert.equal(ranking(NOW + 1).score, 65);
  for (const now of [NaN, Infinity, -1, 1.5, "1800000000000", null, 8_640_000_000_000_001]) {
    assert.equal(ranking(NOW + 1, now).fallbackReason, "invalid-now");
  }
  assert.deepEqual(codexAutoWeeklyRanking(plus(80), NOW),
    { weeklyRemaining: null, resetInSeconds: null, score: null, fallbackReason: "ineligible" });
  assert.deepEqual(codexAutoWeeklyRanking(atWeekReset(proLite(20), NOW + HOUR), NOW),
    { weeklyRemaining: 80, resetInSeconds: null, score: null, fallbackReason: "plan-not-ranked" });
});

test("weekly trigger uses the 5% boundary and never rotates among reserve-only Plus accounts", () => {
  const healthy = acct("healthy", plus(79.999, 94.999));
  const reserve = acct("reserve", plus(0, 95));
  const lite = acct("lite", proLite());
  assert.equal(codexAutoIntent(plus(79.999, 94.999)), null);
  for (const used of [95, 95.001, 99.999]) {
    const active = plus(79.999, used);
    assert.equal(codexAutoIntent(active), "weekly");
    assert.deepEqual(pick(active, [reserve, lite]), noSwitch("no-target"));
    assert.deepEqual(pick(active, [reserve, lite, healthy]), { target: healthy, reason: "weekly" });
  }
  assert.equal(codexAutoIntent(plus(80, 95)), "threshold");
  assert.deepEqual(pick(plus(80, 95), [reserve]), { target: reserve, reason: "threshold" });
  assert.deepEqual(pick(plus(80, 95), [lite]), { target: lite, reason: "threshold" });
});

test("rounded open weekly 100 triggers weekly, except 5h threshold takes priority", () => {
  const healthy = acct("healthy", plus(0, 94));
  const reserve = acct("reserve", plus(0, 99));
  for (const fiveUsed of [0, 79.999]) {
    const active = plus(fiveUsed, 100);
    assert.equal(codexAutoIntent(active), "weekly");
    assert.deepEqual(pick(active, [reserve, healthy]), { target: healthy, reason: "weekly" });
    assert.deepEqual(pick(active, [reserve]), noSwitch("no-target"));
    assert.equal(codexAutoTargetEligible(active, "plus"), false);
  }
  for (const fiveUsed of [80, 100]) {
    const active = plus(fiveUsed, 100);
    assert.equal(codexAutoIntent(active), "threshold");
    assert.deepEqual(pick(active, [reserve]), { target: reserve, reason: "threshold" });
  }
});

test("weekly exhaustion requires coherent restricted flags and complete exact windows", () => {
  const flags = { allowed: false, limitReached: true };
  const alternate = acct("alternate", plus(0, 99));
  const lite = acct("lite", proLite());
  for (const fiveUsed of [0, 79.999, 80, 100]) {
    const active = plus(fiveUsed, 100, flags);
    assert.equal(codexAutoIntent(active), "exhausted");
    assert.deepEqual(pick(active, [lite, alternate]), { target: alternate, reason: "exhausted" });
    assert.deepEqual(pick(active, [lite]), { target: lite, reason: "exhausted" });
    assert.equal(codexAutoTargetEligible(active, "plus"), false);
  }
  for (const active of [
    plus(0, 100, { allowed: true, limitReached: true }),
    plus(0, 100, { allowed: false, limitReached: false }),
    plus(0, 100, { ...flags, complete: false }),
    plus(0, 100, { ...flags, status: "error" }),
    plus(0, 99.999, flags), plus(0, 101, flags),
    plus(0, 100, { ...flags, windows: [week(100)] }),
    plus(0, 100, { ...flags, windows: [five(0), week(100), week(100)] }),
    plus(0, 100, { ...flags, windows: [five(0), week(100), { windowSeconds: 7200, usedPercent: 100 }] }),
  ]) {
    assert.equal(codexAutoIntent(active), null);
    assert.deepEqual(pick(active, [alternate]), noSwitch("active-unavailable"));
  }
});

test("reason-specific target revalidation preserves eligibility and plan safety", () => {
  for (const reason of ["weekly", "threshold", "exhausted", "recovery"]) {
    assert.equal(codexAutoTargetEligibleForReason(plus(0, 94.999), reason), true);
    assert.equal(codexAutoTargetEligibleForReason(plus(80, 0), reason), false);
    assert.equal(codexAutoTargetEligibleForReason(plus(0, 100), reason), false);
    assert.equal(codexAutoTargetEligibleForReason(plus(0, 0, { complete: false }), reason), false);
    assert.equal(codexAutoTargetEligibleForReason(plus(0, 95), reason), reason !== "weekly");
    assert.equal(codexAutoTargetEligibleForReason(proLite(), reason), reason === "threshold" || reason === "exhausted");
  }
  for (const reason of [null, undefined, "unchanged", "active-unavailable", "no-target", "unknown"]) {
    assert.equal(codexAutoTargetEligibleForReason(plus(), reason), false);
    assert.equal(codexAutoTargetEligibleForReason(proLite(), reason), false);
  }
});

test("spendable Plus beats timed reserve; all-reserve fallback uses old score and tolerates missing times", () => {
  const reserveFast = acct("reserve-fast", atWeekReset(plus(0, 96), NOW + HOUR));
  const reserveSlow = acct("reserve-slow", atWeekReset(plus(0, 95), NOW + 48 * HOUR));
  const reserveUnknown = acct("reserve-unknown", plus(0, 95));
  const spendableUnknown = acct("spendable-unknown", plus(0, 94));
  for (const active of [plus(80), proLite(), plus(0, 100, { allowed: false, limitReached: true })]) {
    const reason = codexAutoIntent(active);
    assert.deepEqual(chooseAt(active, [reserveFast, spendableUnknown]), { target: spendableUnknown, reason });
    assert.deepEqual(chooseAt(active, [reserveSlow, reserveFast]), { target: reserveFast, reason });
    assert.deepEqual(chooseAt(active, [reserveUnknown, reserveFast]), { target: reserveFast, reason });
    assert.deepEqual(chooseAt(active, [reserveUnknown, reserveSlow], NaN), { target: reserveUnknown, reason });
  }
});

test("default clock is sampled once per pick, injectable time never samples it", () => {
  const originalNow = Date.now;
  let calls = 0;
  Date.now = () => { calls++; return NOW + (calls - 1) * HOUR; };
  try {
    const first = acct("first", atWeekReset(plus(0, 50), NOW + 48 * HOUR));
    const second = acct("second", atWeekReset(plus(0, 5), NOW + 96 * HOUR));
    assert.deepEqual(pick(plus(80), [first, second]), { target: first, reason: "threshold" });
    assert.equal(calls, 1);
    chooseAt(plus(80), [first, second]);
    assert.equal(calls, 1);
  } finally {
    Date.now = originalNow;
  }
});
