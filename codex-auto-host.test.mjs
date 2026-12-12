import assert from "node:assert/strict";
import test from "node:test";
import { accountTag } from "./codex-renewal.mjs";
import { createCodexAutoStore } from "./codex-auto-state.mjs";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { codexRecord } from "./account-switch.mjs";
import { deferred, fixture, grant, host, jwt } from "./host-fixture.test-helpers.mjs";

const quotaUrl = "https://chatgpt.com/backend-api/wham/usage";
const modelsUrl = "https://chatgpt.com/backend-api/codex/models?client_version=";
const model = "gpt-test";
const ids = Object.fromEntries(["alpha", "backup", "beta", "omitted"].map((label) => [label, `openai-codex:${label}`]));
const json = (body, status = 200) => ({ status, text: JSON.stringify(body), timedOut: false });
const window = (usedPercent, seconds) => ({ used_percent: usedPercent, limit_window_seconds: seconds });
const plus = (five, weekly = 14, flags = {}) => json({ plan_type: "plus", rate_limit: {
  allowed: true, limit_reached: false, primary_window: window(five, 18000), secondary_window: window(weekly, 604800), ...flags,
} });
const other = (plan, weekly = 14) => json({ plan_type: plan, rate_limit: {
  allowed: true, limit_reached: false, primary_window: window(weekly, 604800),
} });
const catalog = (...slugs) => json({ models: slugs.map((slug) => ({ slug, visibility: "list" })) });
const post = (h, body, headers = {}) => h.request("/usage-lite/accounts/auto-switch", {
  method: "POST", body, headers: { "x-usage-lite-action": "auto-switch", ...headers },
});
const enableBody = (view, labels) => {
  const { rosterTag } = view.autoSwitch;
  assert.ok(typeof rosterTag === "string" && rosterTag.length > 0, "owner GET must supply an opaque roster marker");
  return { operation: "enable", accountIds: labels.map((label) => ids[label]), rosterTag };
};
const enable = async (h, labels) => {
  const response = await post(h, enableBody(await h.get(), labels));
  assert.equal(response.status, 200, JSON.stringify(response));
  assert.equal(response.autoSwitch.mode, "on");
  assert.deepEqual([...response.autoSwitch.accountIds].sort(), labels.map((label) => ids[label]).sort());
  return response;
};
const manual = (h, id) => h.request("/usage-lite/accounts/switch", {
  method: "POST", headers: { "x-usage-lite-action": "switch-account" },
  body: { id, expectedActiveId: ids.alpha, expectedActiveAccountTag: accountTag("a"), confirmed: true },
});
const activeId = (view) => view.providers.find(({ account }) => account?.active)?.id;
const accountOf = ({ headers }) => headers.find((header) => header.startsWith("chatgpt-account-id: "))?.slice("chatgpt-account-id: ".length);
const quotaAccounts = (h) => h.requests.filter(({ url }) => url === quotaUrl).map(accountOf);
const catalogAccounts = (h) => h.requests.filter(({ url }) => url.startsWith(modelsUrl)).map(accountOf);

async function accounts(t) {
  // Legacy decision tests advance past the scheduler; cadence has dedicated tests.
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const f = await fixture(t);
  const grants = Object.fromEntries(["a", "b", "z", "omitted", "replacement"].map((account) => [account, grant(account, { access: jwt(account, Math.floor(now / 1000) + 7 * 86400), expires: now + 7 * 86400000 })]));
  await f.current(grants.a);
  for (const [label, account] of [["alpha", "a"], ["beta", "b"], ["backup", "z"], ["omitted", "omitted"]]) {
    await f.snapshot(label, grants[account]);
  }
  const quota = { a: plus(25), b: plus(12), z: other("prolite"), omitted: plus(1), replacement: plus(2) };
  const models = {};
  const unexpected = [];
  let intercept;
  function open(overrides = {}) {
    let tick;
    let schedules = 0;
    let disposals = 0;
    const h = host(t, f, {
      agentDefaultModel: { currentSelection: () => ({ provider: "openai-codex", model }) },
      agents: { list: () => [] },
      scheduleCodexAutoTick(callback) {
        schedules++;
        tick = callback;
        return () => { disposals++; };
      },
      async quotaRequest(url, { headers }) {
        const account = accountOf({ headers });
        if (!Object.hasOwn(grants, account) || !headers.includes(`Authorization: Bearer ${grants[account].access}`)) {
          unexpected.push({ url, account, problem: "missing or mismatched fixture grant" });
          return json({}, 403);
        }
        await intercept?.(url, account);
        if (url === quotaUrl) return quota[account];
        if (url.startsWith(modelsUrl)) return models[account] ?? catalog(model);
        unexpected.push({ url, account, problem: "unknown endpoint" });
        return json({}, 404);
      },
      ...overrides,
    });
    return Object.assign(h, {
      tick({ required = true } = {}) {
        if (required) assert.equal(typeof tick, "function", "Host did not register the controllable poll");
        now += 31 * 60000;
        return tick?.();
      },
      timerCounts: () => ({ schedules, disposals }),
    });
  }
  t.after(() => assert.deepEqual(unexpected, [], "all mock requests carry the correct account and token"));
  return { f, grants, quota, models, open, intercept: (fn) => { intercept = fn; } };
}

test("reserve is a read-only, identity-bound view of enrolled non-current Plus quotas", async (t) => {
  const { f, open, grants, quota } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta", "backup"]);
  const { autoSwitch } = await h.get(true);
  assert.deepEqual(autoSwitch.reserve, {
    [ids.alpha]: { status: "current" },
    [ids.beta]: { status: "ready", validUntil: Date.now() + 600000 },
    [ids.backup]: { status: "other-plan" },
  });
  const calls = h.requests.length;
  assert.deepEqual((await h.get()).autoSwitch.reserve, autoSwitch.reserve);
  assert.equal(h.requests.length, calls);
  const now = Date.now();
  Date.now = () => now + 600000;
  assert.equal((await h.get()).autoSwitch.reserve[ids.beta].status, "unavailable");
  Date.now = () => now;
  await f.snapshot("beta", grants.replacement);
  quota.replacement = plus(1, 1);
  assert.equal((await h.get(true)).autoSwitch.reserve[ids.beta].status, "unavailable");
});

test("reserve applies both strict Plus thresholds and rejects stale or reset samples", async (t) => {
  const { open, quota } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const validUntil = Date.now() + 600000;
  const ready = { status: "ready", validUntil }, weekly = { status: "weekly", validUntil };
  const unavailable = { status: "unavailable" };
  const cooling = { status: "cooling", validUntil, resetAt: null };
  const resetAt = Math.floor(Date.now() / 1000) * 1000 + 90_000;
  for (const [input, expected] of [
    [plus(79, 94), ready], [plus(0, 0), ready], [plus(80, 94), cooling],
    [plus(0, 95), weekly], [plus(80, 95), weekly], [plus(100, 100), weekly],
    [plus(100, 20, { allowed: false, limit_reached: true }), cooling],
    [plus(80, 0, { primary_window: { ...window(80, 18000), reset_at: resetAt / 1000, reset_after_seconds: 200 } }),
      { ...cooling, resetAt, validUntil: resetAt }],
    [plus(80, 0, { primary_window: { ...window(80, 18000), reset_after_seconds: 3600 } }),
      { ...cooling, resetAt: Date.now() + 3600000 }],
    [plus(80, 0, { primary_window: { ...window(80, 18000), reset_after_seconds: 86400 } }), cooling],
    [plus(0, 0, { allowed: false }), unavailable], [other("plus"), unavailable],
    [plus(80, 0, { primary_window: { ...window(80, 18000), reset_at: Math.floor(Date.now() / 1000) } }), unavailable],
    [plus(0, 0, { secondary_window: { ...window(0, 604800), reset_after_seconds: 0 } }), unavailable],
    [plus(5), ready], [json({}, 503), unavailable],
  ]) {
    quota.b = input;
    const view = await h.get(true);
    assert.deepEqual(view.autoSwitch.reserve[ids.beta], expected);
    assert.equal(activeId(view), ids.alpha);
  }
});

test("new hosts are off without upstream traffic; control is an owner-only explicit JSON action", async (t) => {
  const { f, open } = await accounts(t);
  const h = open();
  const original = await f.live();
  assert.equal(h.auth, "required");
  const initial = await h.get();
  assert.equal(initial.autoSwitch.supported, true);
  assert.equal(initial.autoSwitch.mode, "off");
  assert.deepEqual(initial.autoSwitch.accountIds, []);
  await h.tick({ required: false });
  const body = enableBody(initial, ["alpha", "beta"]);
  for (const [input, headers, status] of [
    [body, { "x-usage-lite-action": undefined }, 403],
    [body, { "x-usage-lite-action": "switch-account" }, 403],
    [body, { origin: "http://another.test" }, 403],
    [body, { "sec-fetch-site": "cross-site" }, 403],
    [body, { "content-type": "text/plain" }, 415],
    ["{oops", {}, 400],
    [{ ...body, rosterTag: undefined }, {}, 400],
    [{ ...body, rosterTag: null }, {}, 400],
    [{ ...body, unexpected: true }, {}, 400],
    [{ operation: "disable", accountIds: [] }, {}, 400],
    [{ operation: "resume", accountIds: [] }, {}, 400],
  ]) {
    const response = await post(h, input, headers);
    assert.equal(response.status, status, JSON.stringify({ input, headers, response }));
    assert.equal(response.ok, false);
  }
  const delegate = open({ peer: { principal: { kind: "delegate" } } });
  const anonymous = open({ peer: null });
  assert.equal((await post(delegate, body)).status, 403);
  assert.equal((await post(anonymous, body)).status, 401);
  assert.deepEqual([...delegate.requests, ...anonymous.requests], []);
  assert.equal((await h.get()).autoSwitch.mode, "off");
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.subscriptionRequests, []);
  assert.deepEqual(h.refreshes, []);
  assert.equal(f.store.calls, 0);
  assert.equal(await f.live(), original);
});

test("enabling a roster uses fresh paid plans, and requires at least one Plus", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  const visible = await h.get(true); // In particular, the displayed plan for beta is Plus.
  const body = enableBody(visible, ["alpha", "beta"]);
  for (const plan of ["free", "mystery"]) {
    quota.b = other(plan);
    h.requests.length = 0;
    assert.equal((await post(h, body)).status, 422);
    assert.ok(quotaAccounts(h).includes("b"), "owner enrollment rechecks the account instead of trusting the card");
    assert.equal((await h.get()).autoSwitch.mode, "off");
  }
  quota.a = other("prolite");
  quota.b = other("prolite");
  assert.equal((await post(h, body)).status, 422);
  assert.deepEqual((await h.get()).autoSwitch.accountIds, []);
  assert.equal(f.store.calls, 0);
});

test("fresh 5-hour threshold is inclusive at 80; a Plus target wins over an earlier Pro Lite", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  const initial = await h.get(true);
  assert.equal(initial.status, 200);
  await enable(h, ["alpha", "backup", "beta"]);
  h.requests.length = 0;
  quota.a = plus(79.99);
  await h.tick();
  assert.ok(quotaAccounts(h).includes("a"), "use a fresh active result, not the quota card");
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);

  h.requests.length = 0;
  quota.a = plus(80);
  await h.tick();
  const switched = await h.get();
  assert.equal(activeId(switched), ids.beta);
  assert.equal(switched.autoSwitch.rosterTag, initial.autoSwitch.rosterTag, "changes to quota and active status do not revoke otherwise valid owner reviews");
  assert.equal(f.store.writes, 1);
  assert.equal((await f.store.read()).payload.accountId, "b");
  assert.ok(quotaAccounts(h).includes("a") && quotaAccounts(h).includes("b"));
  assert.ok(catalogAccounts(h).includes("b"));
  const catalogRequest = h.requests.find(({ url }) => url.startsWith(modelsUrl));
  assert.equal(catalogRequest.url, `${modelsUrl}0.210.0`);
  assert.ok(catalogRequest.headers.includes("User-Agent: codex_cli_rs/0.210.0"));
  assert.ok(!h.requests.some((request) => accountOf(request) === "omitted"), "never query accounts outside the roster");
  assert.equal(h.refreshes.length, 0);
});

test("fresh 79 to exhausted 100 switches only after source and target are each revalidated", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(79);
  h.requests.length = 0;
  await h.tick();
  assert.deepEqual(quotaAccounts(h), ["a"]);
  assert.equal(f.store.writes, 0);
  quota.a = plus(100, 14, { allowed: false, limit_reached: true });
  h.requests.length = 0;
  await h.tick();
  assert.equal(quotaAccounts(h).filter((account) => account === "a").length, 2);
  assert.equal(quotaAccounts(h).filter((account) => account === "b").length, 2);
  assert.deepEqual(catalogAccounts(h), ["b"]);
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 1);
  assert.equal((await f.store.read()).payload.accountId, "b");
});

test("exhausted source must still be valid on the second fresh check before commit", async (t) => {
  for (const [name, secondReply] of [
    ["recovered just below threshold", plus(79.999)],
    ["contradictory flags", plus(100, 14, { allowed: false, limit_reached: false })],
    ["missing weekly window", plus(100, 14, { allowed: false, limit_reached: true, secondary_window: null })],
    ["429", { ...plus(100), status: 429 }],
  ]) await t.test(name, async (t) => {
    const { f, quota, open, intercept } = await accounts(t);
    const h = open();
    await h.get(true);
    await enable(h, ["alpha", "beta"]);
    quota.a = plus(100, 14, { allowed: false, limit_reached: true });
    let sourceChecks = 0;
    intercept((url, account) => {
      if (url === quotaUrl && account === "a" && ++sourceChecks === 2) quota.a = secondReply;
    });
    h.requests.length = 0;
    await h.tick();
    assert.equal(sourceChecks, 2);
    assert.equal(quotaAccounts(h).filter((account) => account === "b").length, 2);
    assert.equal(f.store.writes, 0);
    assert.equal(activeId(await h.get()), ids.alpha);
  });
});

test("failed fresh Plus eligibility falls back to Pro Lite, which returns only when Plus recovers", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await h.get(true); // The cached target is still below 80 here.
  await enable(h, ["alpha", "beta", "backup"]);
  h.requests.length = 0;
  quota.a = plus(99.9);
  quota.b = plus(80);
  await h.tick();
  assert.ok(quotaAccounts(h).includes("b"), "fresh candidate quota must override a previously eligible card");
  assert.ok(catalogAccounts(h).includes("z"));
  assert.equal(activeId(await h.get()), ids.backup);
  assert.equal(f.store.writes, 1);

  await h.tick();
  assert.equal(f.store.writes, 1, "Pro Lite must stay in use while both Plus accounts remain at threshold");
  quota.b = plus(79.999);
  h.requests.length = 0;
  await h.tick();
  assert.ok(quotaAccounts(h).includes("z") && quotaAccounts(h).includes("b"));
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 2);
});

test("a Plus target crossing 80 on revalidation cannot be committed", async (t) => {
  const { f, quota, open, intercept } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(80);
  quota.b = plus(79.999);
  let targetChecks = 0;
  intercept((url, account) => {
    if (url === quotaUrl && account === "b" && ++targetChecks === 2) quota.b = plus(80);
  });
  h.requests.length = 0;
  await h.tick();
  assert.equal(targetChecks, 2);
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
});

test("fresh free, unknown, incomplete, and blocked target quotas cannot use a cached Plus plan", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  const before = await f.live();
  for (const [name, reply] of [
    ["free", other("free")], ["unknown", other("mystery")],
    ["missing weekly window", plus(4, 0, { secondary_window: null })],
    ["not allowed", plus(4, 14, { allowed: false })],
    ["weekly exhausted", plus(4, 100)],
    ["failed query", json({}, 503)],
  ]) {
    await t.test(name, async () => {
      quota.b = reply;
      h.requests.length = 0;
      await h.tick();
      assert.ok(quotaAccounts(h).includes("b"));
      assert.equal(await f.live(), before);
      assert.equal(f.store.writes, 0);
    });
  }
  quota.a = plus(100, 14, { allowed: false, limit_reached: true });
  quota.b = plus(100, 14, { allowed: false, limit_reached: true });
  await h.tick();
  assert.equal(await f.live(), before, "an exhausted Plus is never an eligible destination");
  assert.equal(f.store.writes, 0);
});

test("active Plus at 80 cannot trigger if the provider disallows it or returns 429", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  quota.a = plus(80);
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  for (const denied of [plus(80, 14, { allowed: false }), { ...plus(80), status: 429 }]) {
    quota.a = denied;
    h.requests.length = 0;
    await h.tick();
    assert.deepEqual(quotaAccounts(h), ["a"]);
    assert.deepEqual(catalogAccounts(h), []);
    assert.equal(activeId(await h.get()), ids.alpha);
  }
  assert.equal(f.store.calls, 1); // enabling now serializes state with credential commits
  assert.deepEqual(h.refreshes, []);
});

test("an enrolled inactive grant that expires is neither queried nor renewed automatically", async (t) => {
  const { f, grants, quota, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", { ...grants.b, expires: 1 });
  quota.a = plus(90);
  h.requests.length = 0;
  await h.tick();
  assert.deepEqual(quotaAccounts(h), ["a"]);
  assert.deepEqual(catalogAccounts(h), []);
  assert.deepEqual(h.refreshes, []);
  assert.equal(f.store.calls, 1); // enable lock only
  assert.equal(activeId(await h.get()), ids.alpha);
});

test("a target must list the selected Codex model in its fresh, account-scoped catalog", async (t) => {
  const { f, quota, models, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  models.b = catalog("different-model");
  h.requests.length = 0;
  await h.tick();
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(f.store.writes, 0);
  models.b = catalog(model);
  h.requests.length = 0;
  await h.tick();
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 1);
});

test("candidate compatibility covers attached Codex model selections, not only the default", async (t) => {
  const { f, quota, models, open } = await accounts(t);
  const attachedModel = "gpt-test-attached";
  const h = open({ agents: { list: () => [
    { status: "running", model: { current: () => ({ provider: "openai-codex", model: attachedModel }) } },
    { status: "running", model: { current: () => ({ provider: "another-provider", model: "not-a-codex-model" }) } },
  ] } });
  models.b = catalog(model, attachedModel);
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  models.b = catalog(model);
  h.requests.length = 0;
  await h.tick();
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(f.store.writes, 0);
  models.b = catalog(model, attachedModel);
  await h.tick();
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 1);
});

test("an enrollment cannot approve a replacement account behind a label from an older owner view", async (t) => {
  const { f, grants, open } = await accounts(t);
  const h = open();
  const reviewed = enableBody(await h.get(true), ["alpha", "beta"]);
  await f.snapshot("beta", grants.replacement);
  h.requests.length = 0;
  const rejected = await post(h, reviewed);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.ok, false);
  assert.deepEqual(h.requests, [], "a stale approval must be rejected before querying replacement accounts");
  assert.equal(f.store.calls, 0);
  const updated = await h.get();
  assert.equal(updated.autoSwitch.mode, "off");
  assert.notEqual(updated.autoSwitch.rosterTag, reviewed.rosterTag);
  await enable(h, ["alpha", "beta"]);
  assert.ok(quotaAccounts(h).includes("replacement"));
});

test("an enrolled label reused for a different account does not enroll that identity", async (t) => {
  const { f, grants, quota, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", grants.replacement);
  quota.a = plus(90);
  h.requests.length = 0;
  await h.tick();
  assert.ok(!h.requests.some((request) => accountOf(request) === "replacement"));
  assert.equal(activeId(await h.get()), ids.alpha);
  assert.equal(f.store.writes, 0);
});

test("failed and successful manual switches preserve on across reload; disabled hosts stop polling", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "backup", "beta"]);
  quota.z = json({}, 503);
  assert.equal((await manual(h, ids.backup)).ok, false);
  assert.equal((await h.get()).autoSwitch.mode, "on");
  assert.equal(f.store.writes, 0);

  quota.z = other("prolite");
  const switched = await manual(h, ids.backup);
  assert.equal(switched.status, 200);
  assert.equal(switched.autoSwitch.mode, "on");
  assert.equal(activeId(switched), ids.backup);
  h.dispose();

  const reopened = open();
  const restored = await reopened.get();
  assert.equal(restored.autoSwitch.mode, "on");
  assert.deepEqual([...restored.autoSwitch.accountIds].sort(), [ids.alpha, ids.backup, ids.beta].sort());
  assert.equal(f.store.writes, 1);
  await reopened.tick();
  const recovered = activeId(await reopened.get());
  assert.ok([ids.alpha, ids.beta].includes(recovered));
  assert.equal(f.store.writes, 2);

  const disabled = await post(reopened, { operation: "disable" });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.autoSwitch.mode, "off");
  reopened.requests.length = 0;
  reopened.subscriptionRequests.length = 0;
  quota[recovered === ids.alpha ? "a" : "b"] = plus(90);
  await reopened.tick({ required: false });
  assert.deepEqual(reopened.requests, []);
  assert.deepEqual(reopened.subscriptionRequests, []);
  assert.equal(f.store.writes, 2);
  reopened.dispose();
  assert.equal((await open().get()).autoSwitch.mode, "off");
});

test("manual Plus switching uses inclusive reserves and fails closed on incomplete data", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const invalid = [
    [plus(80, 20), "AUTO_TARGET_FIVE_HOUR_LIMIT"],
    [plus(100, 20, { allowed: false, limit_reached: true }), "AUTO_TARGET_FIVE_HOUR_LIMIT"],
    [plus(79, 95), "AUTO_TARGET_WEEKLY_RESERVE"],
    [plus(79, 100, { allowed: false, limit_reached: true }), "AUTO_TARGET_WEEKLY_RESERVE"],
    [other("plus"), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
    [plus(5, 10, { allowed: null }), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
    [plus(5, 10, { secondary_window: window(10, 18000) }), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
    [json({ plan_type: "plus", rate_limit: { allowed: true, limit_reached: false, primary_window: window(5, 18000), secondary_window: window(10, 604800) }, additional_rate_limits: [{}] }), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
    [other("unknown"), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
    [json({}, 503), "AUTO_TARGET_QUOTA_UNAVAILABLE"],
  ];
  for (const [reply, code] of invalid) {
    quota.b = reply;
    const response = await manual(h, ids.beta);
    assert.equal(response.status, 422, JSON.stringify(response));
    assert.equal(response.code, code);
    assert.equal(f.store.writes, 0);
    assert.equal((await h.get()).autoSwitch.mode, "on");
    assert.equal((await f.store.read()).payload.accountId, "a");
  }
  quota.b = plus(79.99, 94.99);
  const response = await manual(h, ids.beta);
  assert.equal(response.status, 200);
  assert.equal(response.autoSwitch.mode, "on");
  assert.equal((await f.store.read()).payload.accountId, "b");
});

test("a thrown quota request fails before committing and does not expose its details", async (t) => {
  const { f, open, intercept } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  intercept(async (url, account) => { if (url === quotaUrl && account === "b") throw new Error("PRIVATE_UPSTREAM_FAILURE"); });
  const response = await manual(h, ids.beta);
  assert.equal(response.status, 422);
  assert.equal(response.code, "AUTO_TARGET_QUOTA_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(response), /PRIVATE_UPSTREAM_FAILURE/);
  assert.equal(f.store.writes, 0);
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal((await h.get()).autoSwitch.mode, "on");
});

test("unreadable automatic state fails closed with a pre-commit error", async (t) => {
  const { f, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const path = join(f.home, "usage-lite", "codex-auto-switch.json");
  await writeFile(path, "{invalid-state", { mode: 0o600 });
  const before = await readFile(path, "utf8");
  h.requests.length = 0;
  const response = await manual(h, ids.beta);
  assert.equal(response.status, 503);
  assert.equal(response.code, "AUTO_STATE_UNAVAILABLE");
  assert.equal(response.error, "无法读取自动换号状态，未切换；请检查状态后重试");
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal(f.store.writes, 0);
  assert.deepEqual(h.requests, []);
});

test("state becoming unreadable during preflight still rejects before commit", async (t) => {
  const { f, open, intercept } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const path = join(f.home, "usage-lite", "codex-auto-switch.json");
  intercept(async (url, account) => {
    if (url === quotaUrl && account === "b") await writeFile(path, "{invalid-state", { mode: 0o600 });
  });
  const response = await manual(h, ids.beta);
  assert.equal(response.status, 503);
  assert.equal(response.code, "AUTO_STATE_UNAVAILABLE");
  assert.equal(await readFile(path, "utf8"), "{invalid-state");
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal(f.store.writes, 0);
});

test("off allows nonmember and above-threshold Plus with prior behavior", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  quota.omitted = plus(100, 100, { allowed: false, limit_reached: true });
  const response = await manual(h, ids.omitted);
  assert.equal(response.status, 200);
  assert.equal(response.autoSwitch.mode, "off");
  assert.equal((await f.store.read()).payload.accountId, "omitted");
});

test("a verified target refresh can persist even if Plus quota later rejects", async (t) => {
  const { f, grants, quota, open } = await accounts(t);
  const rotated = grant("b", { refresh: "ROTATED-B" });
  const h = open({ refreshTokens: async () => { assert.equal(f.store.locked, true); grants.b = rotated; return rotated; } });
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", { ...grants.b, expires: 1, access: jwt("b", 1) });
  quota.b = plus(80);
  const response = await manual(h, ids.beta);
  assert.equal(response.status, 422);
  assert.equal(response.code, "AUTO_TARGET_FIVE_HOUR_LIMIT");
  assert.equal(codexRecord(await f.saved("beta")).fields.refresh, "ROTATED-B");
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal(f.store.writes, 0);
  assert.equal((await h.get()).autoSwitch.mode, "on");
});

test("configuration waits for a target refresh and prevents its stale manual commit", { timeout: 5_000 }, async (t) => {
  const { f, grants, open } = await accounts(t);
  const ready = deferred(), release = deferred();
  const rotated = grant("b", { refresh: "ROTATED-B" });
  const h = open({ refreshTokens: async () => {
    assert.equal(f.store.locked, true);
    ready.resolve();
    await release.promise;
    grants.b = rotated;
    return rotated;
  } });
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", { ...grants.b, expires: 1, access: jwt("b", 1) });
  const switching = manual(h, ids.beta);
  let disabling;
  try {
    await ready.promise;
    disabling = post(h, { operation: "disable" });
    // Ensure disable reaches configure and is queued behind the refresh lock.
    for (let i = 0; i < 50 && f.store.calls < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.store.calls, 3);
  } finally { release.resolve(); }
  const [switched, disabled] = await Promise.all([switching, disabling]);
  assert.equal(disabled.status, 200);
  assert.equal(switched.status, 409);
  assert.equal(switched.code, "AUTO_STATE_CHANGED");
  assert.equal(codexRecord(await f.saved("beta")).fields.refresh, "ROTATED-B");
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal(f.store.writes, 0);
  assert.equal((await h.get()).autoSwitch.mode, "off");
});

test("on rejects nonmembers and reused labels before querying; paused retains old behavior", async (t) => {
  const { f, grants, quota, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  h.requests.length = 0;
  const omitted = await manual(h, ids.omitted);
  assert.equal(omitted.status, 422);
  assert.equal(omitted.code, "AUTO_TARGET_NOT_ENROLLED");
  assert.match(omitted.error, /加入名单.*关闭自动换号/);
  assert.deepEqual(h.requests, []);
  await f.snapshot("beta", grants.replacement);
  const reused = await manual(h, ids.beta);
  assert.equal(reused.code, "AUTO_TARGET_NOT_ENROLLED");
  assert.deepEqual(h.requests, []);
  assert.equal(f.store.writes, 0);
  const stateStore = createCodexAutoStore(join(f.home, "usage-lite", "codex-auto-switch.json"));
  const on = stateStore.read();
  stateStore.write(on, { ...on, mode: "paused" });
  quota.omitted = plus(100, 100, { allowed: false, limit_reached: true });
  const switched = await manual(h, ids.omitted);
  assert.equal(switched.status, 200);
  assert.equal(switched.autoSwitch.mode, "paused");
  assert.deepEqual(switched.autoSwitch.accountIds.sort(), [ids.alpha, ids.beta].sort());
  assert.equal((await f.store.read()).payload.accountId, "omitted");
});

test("turning automation off while manual quota is in flight aborts the old manual decision", { timeout: 5_000 }, async (t) => {
  const { f, open, intercept } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const ready = deferred(), release = deferred();
  intercept(async (url, account) => { if (url === quotaUrl && account === "b") { ready.resolve(); await release.promise; } });
  const request = manual(h, ids.beta);
  try {
    await ready.promise;
    assert.equal((await post(h, { operation: "disable" })).status, 200);
  } finally { release.resolve(); }
  const response = await request;
  assert.equal(response.status, 409);
  assert.equal(response.code, "AUTO_STATE_CHANGED");
  assert.equal(f.store.writes, 0);
  assert.equal((await f.store.read()).payload.accountId, "a");
  assert.equal((await h.get()).autoSwitch.mode, "off");
});

test("manual switch cannot race an in-flight automatic decision or overwrite its result", { timeout: 5_000 }, async (t) => {
  const { f, quota, open, intercept } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  const ready = deferred(), release = deferred();
  intercept(async (url, account) => { if (url.startsWith(modelsUrl) && account === "b") { ready.resolve(); await release.promise; } });
  const automatic = Promise.resolve(h.tick());
  try {
    await ready.promise;
    const response = await manual(h, ids.beta);
    assert.equal(response.status, 409);
    assert.match(response.error, /操作正在进行/);
    assert.equal(f.store.writes, 0);
  } finally { release.resolve(); await automatic; }
  assert.equal(f.store.writes, 1);
  assert.equal((await f.store.read()).payload.accountId, "b");
  const response = await manual(h, ids.beta); // stale active-account expectation
  assert.equal(response.status, 409);
  assert.equal(f.store.writes, 1);
  assert.equal((await h.get()).autoSwitch.mode, "on");
});

test("a Codex model selected during the catalog check blocks committing the older decision", { timeout: 5_000 }, async (t) => {
  const { f, quota, models, open, intercept } = await accounts(t);
  let selected = model;
  const h = open({ agentDefaultModel: { currentSelection: () => ({ provider: "openai-codex", model: selected }) } });
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url.startsWith(modelsUrl) && account === "b") { checking.resolve(); await release.promise; }
  });
  const tick = Promise.resolve(h.tick());
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), tick.then(() => false)]), true);
    selected = "gpt-test-new";
  } finally { release.resolve(); await tick; }
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
  models.b = catalog(selected);
  await h.tick();
  assert.equal(f.store.writes, 1);
  assert.equal(activeId(await h.get()), ids.beta);
});

test("disabling while a target is being checked prevents a late automatic commit", { timeout: 5_000 }, async (t) => {
  const { f, quota, open, intercept } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url.startsWith(modelsUrl) && account === "b") { checking.resolve(); await release.promise; }
  });
  const tick = Promise.resolve(h.tick());
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), tick.then(() => false)]), true);
    const disabled = await post(h, { operation: "disable" });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.autoSwitch.mode, "off");
  } finally { release.resolve(); await tick; }
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
});

test("overlapping timer ticks do not start a second check or overwrite an external active change", { timeout: 5_000 }, async (t) => {
  const { f, grants, quota, open, intercept } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(90);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url === quotaUrl && account === "a") { checking.resolve(); await release.promise; }
  });
  f.store.beforeModify = () => f.current(grants.omitted);
  h.requests.length = 0;
  const first = Promise.resolve(h.tick());
  let second;
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), first.then(() => false)]), true);
    second = Promise.resolve(h.tick());
  } finally { release.resolve(); await Promise.all([first, second]); }
  assert.equal(quotaAccounts(h).filter((account) => account === "a").length, 2, "one poll checks the active account once up front and once again before committing");
  assert.deepEqual(catalogAccounts(h), ["b"]);
  assert.equal(f.store.calls, 2, "enable plus one live-identity check inside the credential lock");
  assert.equal(f.store.writes, 0);
  assert.equal((await f.store.read()).payload.accountId, "omitted");
});
