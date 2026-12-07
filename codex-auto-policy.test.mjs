import assert from "node:assert/strict";
import test from "node:test";
import { codexAutoIntent, codexAutoTargetEligible, pickCodexAutoTarget } from "./codex-auto-policy.mjs";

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
    const active = plus(percentage, 99.9);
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
    plus(100, 100, { allowed: false, limitReached: true }),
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
  const firstPlus = acct("plus-a", plus(79.999, 99.999));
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
    plus(95, 100),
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
