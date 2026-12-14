import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCodexAuto } from "./codex-auto.mjs";
import { createCodexAutoStore } from "./codex-auto-state.mjs";
import { accountTag } from "./codex-renewal.mjs";
import { AccountSwitchError } from "./account-switch.mjs";

const exhaust = (auto) => auto.recover({ sourceTag: accountTag("source"), confirmed: true });
const secret = "secret-token-user@example.com-raw-error";
const quota = (five = 10, overrides = {}) => ({ status: "ok", plan: "plus", complete: true,
  allowed: true, limitReached: false, windows: [
    { windowSeconds: 18000, usedPercent: five, detail: secret },
    { windowSeconds: 604800, usedPercent: 3, detail: secret },
  ], error: secret, ...overrides });

async function setup(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "auto-diagnostic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const store = createCodexAutoStore(statePath);
  const entries = ["source", "target"].map((id, i) => ({ id: `openai-codex:${id}`,
    account: { active: i === 0, switchable: true, label: `${id}-${secret}` },
    payload: { type: "oauth", accountId: id, access: secret, refresh: secret, expires: Date.now() + 3600000 } }));
  store.write(store.read(), { mode: "on", roster: entries.map((entry) => ({ id: entry.id, tag: accountTag(entry.payload.accountId), plan: "plus" })), lastSwitch: null });
  const events = [];
  let targetQuota = quota();
  let switches = 0;
  const options = { statePath, accounts: async () => entries, supported: () => true,
    credentials: () => ({ readRecord: async () => ({ kind: "grant", payload: entries[0].payload }) }),
    models: () => ["model"], queryCatalog: async () => ["model"], observeQuota: () => {},
    queryQuota: async (payload) => payload.accountId === "source" ? quota(95) : targetQuota,
    trySwitch: async (opts) => { switches++; const [source, target] = entries;
      opts.validateTarget(target.payload, opts.preparedQuota(target.payload, target.account));
      opts.beforeCommit(source.payload); source.account.active = false; target.account.active = true; return {}; },
    onDiagnostic: (event) => events.push(event), ...overrides };
  const auto = createCodexAuto(options);
  return { auto, events, entries, store, switches: () => switches, targetQuota: (value) => { targetQuota = value; } };
}

test("diagnostic callbacks report checks, safe usage, and successful switch without leaking inputs", async (t) => {
  const { auto, events, switches } = await setup(t);
  await auto.tick();
  assert.equal(switches(), 0);
  assert.deepEqual(events.filter((event) => event.type === "check-start"), [{ type: "check-start" }]);
  assert.deepEqual(events.at(-1), { type: "check-end", outcome: "ready" });
  assert.ok(events.some((event) => event.type === "quota" && event.phase === "candidate" && event.account === accountTag("target").slice(0, 12) && event.windows[0].usedPercent === 10));
  assert.ok(await exhaust(auto));
  assert.equal(switches(), 1);
  assert.ok(events.some((event) => event.type === "switch-result" && event.outcome === "switched" && event.account === accountTag("target").slice(0, 12)));
  assert.ok(!JSON.stringify(events).includes(secret));
  assert.ok(!JSON.stringify(events).includes("openai-codex:"));
});

test("diagnostics explain exclusion without changing the quota policy", async (t) => {
  const { auto, events, targetQuota, switches } = await setup(t);
  for (const [value, reason] of [
    [quota(100), "exhausted"], [quota(80), "threshold"],
    [quota(2, { status: "error", unauthorized: true }), "quota-unauthorized"], [quota(2, { plan: "free" }), "plan-mismatch"],
    [quota(2, { complete: false }), "incomplete"], [quota(2, { allowed: false }), "blocked"],
    [quota(2, { windows: [{ windowSeconds: 604800, usedPercent: 100 }] }), "exhausted"],
    [quota(2, { windows: [] }), "missing-window"], [quota(2, { windows: [{ windowSeconds: 0, usedPercent: 2 }] }), "invalid-windows"],
  ]) {
    events.length = 0; targetQuota(value); auto.invalidateSchedule(); await auto.tick();
    assert.ok(events.some((event) => event.type === "candidate-excluded" && event.reason === reason), reason);
    if (reason === "quota-unauthorized") assert.ok(events.some((event) => event.type === "quota" && event.status === "unauthorized"));
    assert.deepEqual(events.at(-1), { type: "check-end", outcome: "no-target" });
  }
  assert.equal(switches(), 0);
});

test("a target just below 80 remains eligible without a threshold diagnostic", async (t) => {
  const { auto, events, targetQuota, switches } = await setup(t);
  targetQuota(quota(79.999));
  await auto.tick();
  assert.equal(switches(), 0);
  assert.ok(!events.some((event) => event.type === "candidate-excluded" && event.reason === "threshold"));
  assert.deepEqual(events.at(-1), { type: "check-end", outcome: "ready" });
  assert.ok(!JSON.stringify(events).includes(secret));
});

test("query errors, failed switches, and throwing or rejecting diagnostics do not leak or alter decisions", async (t) => {
  const { auto, events } = await setup(t, { trySwitch: async () => { throw new AccountSwitchError(secret); } });
  await auto.tick();
  assert.equal(await exhaust(auto), false);
  assert.ok(events.some((event) => event.type === "error" && event.category === "account-switch"));
  assert.ok(events.some((event) => event.type === "switch-result" && event.outcome === "rejected"));
  assert.ok(!JSON.stringify(events).includes(secret));
  for (const callback of [() => { throw Error(secret); }, () => Promise.reject(Error(secret))]) {
    const next = await setup(t, { onDiagnostic: callback });
    await next.auto.tick();
    assert.ok(await exhaust(next.auto));
    assert.equal(next.switches(), 1);
  }
  const failed = await setup(t, { queryQuota: async () => { throw Error(secret); } });
  await failed.auto.tick();
  assert.ok(failed.events.some((event) => event.type === "error" && event.category === "quota-query"));
  assert.equal(failed.events.at(-1).outcome, "no-target");
  assert.ok(!JSON.stringify(failed.events).includes(secret));
});

test("catalog rejection prepares the next authorized candidate with safe explanations", async (t) => {
  let fixture;
  const attempts = [];
  const withReset = quota(5);
  withReset.windows[1].usedPercent = 20;
  withReset.windows[1].resetAt = Date.now() + 2 * 86400000;
  const missingReset = quota(5);
  missingReset.windows[1].usedPercent = 30;
  fixture = await setup(t, {
    queryQuota: async (payload) => payload.accountId === "source" ? quota(95)
      : payload.accountId === "target" ? withReset : missingReset,
    queryCatalog: async (payload) => payload.accountId === "target" ? [] : ["model"],
    trySwitch: async (opts) => {
      attempts.push(opts.id);
      const entry = fixture.entries.find((candidate) => candidate.id === opts.id);
      opts.validateTarget(entry.payload, opts.preparedQuota(entry.payload, entry.account));
      opts.beforeCommit(fixture.entries[0].payload);
      return {};
    },
  });
  const second = { id: "openai-codex:second", account: { active: false, switchable: true, label: secret },
    payload: { type: "oauth", accountId: "second", access: secret, expires: Date.now() + 3600000 } };
  fixture.entries.push(second);
  const state = fixture.store.read();
  fixture.store.write(state, { ...state, roster: [...state.roster, { id: second.id, tag: accountTag("second"), plan: "plus" }] });
  await fixture.auto.tick();
  assert.deepEqual(attempts, []);
  assert.ok(await exhaust(fixture.auto));
  assert.deepEqual(attempts, ["openai-codex:second"]);
  const decisions = fixture.events.filter((event) => event.type === "switch-attempt");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].account, accountTag("second").slice(0, 12));
  assert.equal(decisions[0].weeklyRemaining, 70);
  assert.equal(decisions[0].score, null);
  assert.equal(decisions[0].fallbackReason, "missing-reset");
  assert.ok(fixture.events.some((event) => event.reason === "model-unavailable"));
  assert.ok(fixture.events.some((event) => event.type === "switch-result" && event.outcome === "switched"));
  assert.ok(!JSON.stringify(fixture.events).includes(secret));
  assert.ok(!JSON.stringify(fixture.events).includes("openai-codex:"));
});

test("low weekly Plus reports its full unreserved score", async (t) => {
  const fixture = await setup(t);
  const reserve = quota(5);
  reserve.windows[1].usedPercent = 96;
  reserve.windows[1].resetAt = Date.now() + 2 * 86400000;
  fixture.targetQuota(reserve);
  await fixture.auto.tick();
  assert.ok(await exhaust(fixture.auto));
  const selected = fixture.events.find((event) => event.type === "switch-attempt");
  assert.equal(selected.weeklyRemaining, 4);
  assert.ok(selected.score >= 2 && selected.score < 2.01);
  assert.ok(fixture.events.some((event) => event.type === "switch-result" && event.outcome === "switched"));
});

test("Pro Lite fallback diagnostics do not claim a score influenced selection", async (t) => {
  const fixture = await setup(t);
  const lite = quota(5, { plan: "prolite" });
  lite.windows[1].resetAt = Date.now() + 86400000;
  fixture.targetQuota(lite);
  const state = fixture.store.read();
  fixture.store.write(state, { ...state, roster: state.roster.map((member) => member.id === fixture.entries[1].id ? { ...member, plan: "prolite" } : member) });
  await fixture.auto.tick();
  assert.ok(await exhaust(fixture.auto));
  const selected = fixture.events.find((event) => event.type === "switch-attempt");
  assert.equal(selected.weeklyRemaining, 97);
  assert.equal(selected.resetInSeconds, null);
  assert.equal(selected.score, null);
  assert.equal(selected.fallbackReason, "plan-not-ranked");
  assert.ok(fixture.events.some((event) => event.type === "switch-result" && event.outcome === "switched"));
});

test("invalidation during a failed switch prevents retrying another candidate", async (t) => {
  let fixture;
  const attempts = [];
  fixture = await setup(t, { trySwitch: async (opts) => {
    attempts.push(opts.id);
    fixture.auto.invalidateSchedule();
    throw new AccountSwitchError(secret);
  } });
  const second = { id: "openai-codex:second", account: { active: false, switchable: true, label: secret },
    payload: { type: "oauth", accountId: "second", access: secret, expires: Date.now() + 3600000 } };
  fixture.entries.push(second);
  const state = fixture.store.read();
  fixture.store.write(state, { ...state, roster: [...state.roster, { id: second.id, tag: accountTag("second"), plan: "plus" }] });
  await fixture.auto.tick();
  assert.equal(await exhaust(fixture.auto), false);
  assert.equal(attempts.length, 1);
  assert.ok(!fixture.events.some((event) => event.type === "switch-result" && event.outcome === "switched"));
});

test("diagnostics distinguish identity, credential expiry, and catalog exclusions", async (t) => {
  const { auto, entries, events, switches } = await setup(t, { queryCatalog: async () => ["other"] });
  entries[1].payload.accountId = "replacement";
  await auto.tick();
  assert.ok(events.some((event) => event.reason === "identity-mismatch"));
  entries[1].payload.accountId = "target";
  entries[1].payload.expires = 1;
  events.length = 0;
  auto.invalidateSchedule(); await auto.tick();
  assert.ok(events.some((event) => event.reason === "access-expired"));
  entries[1].payload.expires = Date.now() + 3600000;
  events.length = 0;
  auto.invalidateSchedule(); await auto.tick();
  assert.ok(events.some((event) => event.reason === "model-unavailable" && event.phase === "catalog"));
  assert.equal(switches(), 0);
});
