import assert from "node:assert/strict";
import test from "node:test";
import { accountTag } from "./codex-renewal.mjs";
import { createCodexAutoStore } from "./codex-auto-state.mjs";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  await h.tick({ advance: 0 }); // Join asynchronous preparation before changing the fixture.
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
  // Control the standby clock without advancing unrelated timers or doing real I/O.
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
      advance(ms) { now += ms; },
      tick({ required = true, advance = 5 * 60_000 } = {}) {
        if (required) assert.equal(typeof tick, "function", "Host did not register standby maintenance");
        now += advance;
        return tick?.();
      },
      timerCounts: () => ({ schedules, disposals }),
    });
  }
  t.after(() => assert.deepEqual(unexpected, [], "all mock requests carry the correct account and token"));
  return { f, grants, quota, models, open, intercept: (fn) => { intercept = fn; } };
}

test('maintenance renews only enrolled non-current grants within 24h, under lock, without activation', async t => {
  const { f, open, grants } = await accounts(t);
  const h = open({ renewalEnabled: true, refreshTokens: async token => {
    assert.equal(f.store.locked, true);
    assert.equal(token, grants.b.refresh);
    return grants.b;
  } });
  await enable(h, ['alpha', 'beta', 'backup']);
  const before = await f.live();
  await f.snapshot('omitted', grant('omitted', { expires: 1 }));
  await f.snapshot('beta', { ...grants.b, expires: Date.now() + 25 * 3600000 });
  await h.tick();
  assert.equal(h.refreshes.length, 0);
  await h.tick({ advance: 3600000 });
  await h.tick();
  assert.equal(h.refreshes.length, 1);
  assert.equal(Number(codexRecord(await f.saved('beta')).fields.expires), grants.b.expires);
  assert.equal(await f.live(), before);
  assert.equal(f.store.writes, 0);
});

test('ambiguous expired backup rotation is not retried and prompts the owner', async t => {
  const { f, open, grants } = await accounts(t);
  const h = open({ renewalEnabled: true, refreshTokens: async () => { throw Error('private-upstream'); } });
  await enable(h, ['alpha', 'beta']);
  await f.snapshot('beta', { ...grants.b, expires: 1 });
  await h.tick(); await h.tick();
  assert.equal(h.refreshes.length, 1);
  assert.match((await h.get()).autoSwitch.status, /续期未完成.*beta/);
  await f.snapshot('beta', grants.b);
  assert.doesNotMatch((await h.get()).autoSwitch.status, /续期未完成/);
  assert.equal(f.store.writes, 0);
});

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

test("reserve cools high five-hour windows and rejects stale or reset samples", async (t) => {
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
    [plus(0, 95), ready], [plus(99.99, 99.99), cooling], [plus(79, 100), weekly], [plus(80, 100), cooling], [plus(100, 100), cooling],
    [plus(100, 20, { allowed: false, limit_reached: true }), cooling],
    [plus(100, 0, { primary_window: { ...window(100, 18000), reset_at: resetAt / 1000, reset_after_seconds: 200 } }),
      { ...cooling, resetAt, validUntil: resetAt }],
    [plus(100, 0, { primary_window: { ...window(100, 18000), reset_after_seconds: 3600 } }),
      { ...cooling, resetAt: Date.now() + 3600000, validUntil: Date.now() + 3600000 }],
    [plus(100, 0, { primary_window: { ...window(100, 18000), reset_after_seconds: 86400 } }), unavailable],
    [plus(0, 0, { allowed: false }), unavailable], [other("plus"), unavailable],
    [plus(100, 0, { primary_window: { ...window(100, 18000), reset_at: Math.floor(Date.now() / 1000) } }), unavailable],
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

test("five-minute maintenance validates one standby, never the active or sleeping accounts", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  const initial = await h.get();
  await enable(h, ["alpha", "backup", "beta"]);
  const first = (await h.get()).autoSwitch.standby;
  assert.equal(first.id, ids.beta, "a Plus target wins over an earlier Pro Lite");
  assert.equal(first.checkedAt, Date.now());
  assert.equal(first.validUntil, Date.now() + 6 * 60_000);
  assert.deepEqual(catalogAccounts(h), ["b"]);
  const catalogRequest = h.requests.find(({ url }) => url.startsWith(modelsUrl));
  assert.equal(catalogRequest.url, `${modelsUrl}0.210.0`);
  assert.ok(catalogRequest.headers.includes("User-Agent: codex_cli_rs/0.210.0"));
  h.requests.length = 0;
  quota.a = plus(100, 14, { allowed: false, limit_reached: true });
  quota.b = plus(79.99, 99.99);
  await h.tick({ advance: 299_999 });
  assert.deepEqual(h.requests, []);
  await h.tick({ advance: 1 });
  assert.deepEqual(quotaAccounts(h), ["b"]);
  assert.deepEqual(catalogAccounts(h), []);
  const maintained = await h.get();
  assert.equal(maintained.autoSwitch.standby.checkedAt, Date.now());
  assert.equal(activeId(maintained), ids.alpha);
  assert.equal(f.store.writes, 0);
  assert.deepEqual(h.subscriptionRequests, []);
  assert.deepEqual(h.refreshes, []);

  // A voluntary panel refresh can see 100%, but only a real request error triggers recovery.
  assert.equal(activeId(await h.get(true)), ids.alpha);
  assert.equal(f.store.writes, 0);
  h.requests.length = 0;
  h.advance(4 * 60_000); // well past the old 45-second preflight boundary
  f.store.beforeSave = () => assert.deepEqual(h.requests, [], "no network call before the warm commit");
  assert.equal(await h.exhaust("a"), true);
  const switched = await h.get();
  assert.equal(activeId(switched), ids.beta);
  assert.equal(switched.autoSwitch.rosterTag, initial.autoSwitch.rosterTag);
  assert.equal(f.store.writes, 1);
  assert.equal((await f.store.read()).payload.accountId, "b");
  await h.tick({ advance: 0 });
  assert.deepEqual(catalogAccounts(h), ["z"]);
  assert.ok(h.requests.every((request) => accountOf(request) === "z" || (accountOf(request) === "a" && request.url === quotaUrl)),
    "only backfill and learning the old account's cooldown may query after the commit");
});

for (const scenario of ["promotion", "recovery", "tie"]) {
  const title = {
    promotion: "a higher scoring account returning from cooldown replaces only the standby",
    recovery: "a pending challenger never blocks the current standby's handoff",
    tie: "a challenger's fresh score tying the standby leaves the incumbent on duty",
  }[scenario];
  test(title, { timeout: 5_000 }, async (t) => {
    const { f, quota, open, intercept } = await accounts(t);
    const h = open();
    const week = (used) => ({ ...window(used, 604800), reset_after_seconds: 86400 });
    quota.b = plus(25, 70, { secondary_window: week(70) });
    quota.z = plus(100, 10, { allowed: false, limit_reached: true,
      primary_window: { ...window(100, 18000), reset_after_seconds: 240 }, secondary_window: week(10) });
    await enable(h, ["alpha", "backup", "beta"]);
    assert.equal((await h.get()).autoSwitch.standby.id, ids.beta);
    quota.z = plus(0, scenario === "tie" ? 70 : 10, { secondary_window: week(scenario === "tie" ? 70 : 10) });
    // The dedicated quota refresh is due three minutes after the reset;
    // standby competition remains on its independent five-minute cadence.
    await h.tick({ advance: 7 * 60_000 });
    if (scenario === "tie") {
      h.requests.length = 0;
      await h.tick();
      assert.deepEqual(quotaAccounts(h), ["b"]);
      assert.deepEqual(catalogAccounts(h), []);
      const standby = (await h.get()).autoSwitch.standby;
      assert.equal(standby.id, ids.beta);
      assert.equal(standby.checkedAt, Date.now());
      assert.equal(f.store.writes, 0);
      return;
    }
    const duringRecovery = scenario === "recovery";
    quota.z = plus(0, 10, { secondary_window: week(10) });
    const checking = deferred(), release = deferred();
    intercept(async (url, account) => {
      if (url.startsWith(modelsUrl) && account === "z") { checking.resolve(); await release.promise; }
    });
    h.requests.length = 0;
    const tick = h.tick();
    try {
      assert.equal(await Promise.race([checking.promise.then(() => true), tick.then(() => false)]), true);
      assert.deepEqual(quotaAccounts(h), ["z"]);
      assert.equal((await h.get()).autoSwitch.standby.id, ids.beta);
      if (duringRecovery) assert.equal(await h.exhaust("a"), true);
    } finally { release.resolve(); await tick; }
    if (duringRecovery) {
      assert.equal(activeId(await h.get()), ids.beta);
      assert.equal(f.store.writes, 1);
    } else {
      const view = await h.get();
      assert.equal(activeId(view), ids.alpha);
      assert.equal(view.autoSwitch.standby.id, ids.backup);
      assert.equal(f.store.writes, 0);
      assert.deepEqual(quotaAccounts(h), ["z"]);
      assert.deepEqual(catalogAccounts(h), ["z"]);
    }
  });
}

test("a standby older than six minutes must be requalified before recovery", async (t) => {
  const { f, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  h.advance(6 * 60_000 + 1);
  h.requests.length = 0;
  f.store.beforeSave = () => {
    assert.deepEqual(quotaAccounts(h), ["b"]);
    assert.deepEqual(catalogAccounts(h), []);
  };
  assert.equal(await h.exhaust("a"), true);
  assert.equal(f.store.writes, 1);
  assert.equal(activeId(await h.get()), ids.beta);
});

test("a failed Plus check falls back to Pro Lite, which stays active until a new exhaustion", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta", "backup"]);
  quota.b = plus(100, 14, { allowed: false, limit_reached: true,
    primary_window: { ...window(100, 18000), reset_after_seconds: 120 } });
  h.requests.length = 0;
  await h.tick();
  assert.ok(quotaAccounts(h).includes("b"));
  assert.ok(catalogAccounts(h).includes("z"));
  assert.equal((await h.get()).autoSwitch.standby.id, ids.backup);
  assert.equal(f.store.writes, 0);
  quota.a = plus(100, 14, { allowed: false, limit_reached: true,
    primary_window: { ...window(100, 18000), reset_after_seconds: 3600 } });
  const failure = { code: "QUOTA", message: "Codex error: You have reached your usage limit." };
  assert.equal(await h.exhaust("a", { failure }), true);
  assert.equal(activeId(await h.get()), ids.backup);
  await h.tick({ advance: 0 });
  quota.b = plus(12);
  h.requests.length = 0;
  await h.tick(); // targeted post-cooldown quota refresh
  await h.tick(); // ordinary standby requalification
  assert.ok(!quotaAccounts(h).includes("z"));
  assert.equal((await h.get()).autoSwitch.standby.id, ids.beta);
  assert.equal(activeId(await h.get()), ids.backup);
  assert.equal(f.store.writes, 1);
  assert.equal(await h.exhaust("z"), true);
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 2);
});

const ambiguousLimit = { code: "RATE_LIMIT", status: 429, message: "You have hit your ChatGPT usage limit (plus plan). Try again in ~10 min." };
const timeout = { status: 0, text: "", timedOut: true };

test("a single 429 survives four catalog outages without probing the exhausted source again", async t => {
  const { f, quota, models, open } = await accounts(t);
  const waits = [];
  const h = open({ recoverySleep: async ms => {
    h.advance(ms);
    waits.push(ms);
    if (waits.length === 4) models.b = catalog(model);
  } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(100, 55, { allowed: false, limit_reached: true });
  h.requests.length = 0;
  let ordinary = 0;
  assert.equal(await h.exhaust("a", { failure: ambiguousLimit, onDefault() { ordinary++; } }), true);
  assert.deepEqual(waits, [5000, 10000, 20000, 30000]);
  assert.equal(ordinary, 0);
  assert.equal(quotaAccounts(h).filter(id => id === "a").length, 1);
  assert.equal(catalogAccounts(h).length, 5);
  assert.equal(f.store.writes, 1);
  assert.equal(activeId(await h.get()), ids.beta);
});

test("a source reset during a catalog outage requires fresh proof and avoids a needless switch", async t => {
  const { f, quota, models, open } = await accounts(t);
  const h = open({ recoverySleep: async ms => {
    h.advance(ms);
    models.b = catalog(model);
    quota.a = plus(0, 55);
  } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(100, 55, { allowed: false, limit_reached: true,
    primary_window: { ...window(100, 18000), reset_after_seconds: 3 } });
  h.requests.length = 0;
  assert.equal(await h.exhaust("a", { failure: ambiguousLimit }), true);
  assert.deepEqual(quotaAccounts(h), ["a", "b", "a"]);
  assert.equal(f.store.writes, 0);
});

test("ten minutes offline during catalog validation only polls local state, then revalidates and hands off", async t => {
  const { f, quota, models, open, intercept } = await accounts(t);
  const path = join(f.home, "state", "ai-egress.json");
  await mkdir(join(f.home, "state"), { recursive: true });
  const save = status => writeFile(path, JSON.stringify({ version: 4, status, node: status === "healthy" ? "test" : "REJECT",
    checked_at: Date.now() / 1000, success_at: 0 }));
  let elapsed = 0, atOutage, leaked = false;
  const h = open({ recoverySleep: async ms => {
    if (h.requests.length !== atOutage) leaked = true;
    h.advance(ms);
    elapsed += ms;
    if (elapsed >= 600_000) { models.b = catalog(model); await save("healthy"); }
    else if (elapsed % 30000 === 0) {
      await save(elapsed < 540_000 ? "local_offline" : "scanning");
      await h.tick({ advance: 0 }); // The background maintenance timer still fires.
    }
  } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  quota.a = plus(100, 55, { allowed: false, limit_reached: true });
  h.requests.length = 0;
  intercept(async url => {
    if (url.startsWith(modelsUrl) && !atOutage) { atOutage = h.requests.length; await save("local_offline"); }
  });
  assert.equal(await h.exhaust("a", { failure: ambiguousLimit }), true);
  assert.equal(elapsed, 600_000);
  assert.equal(leaked, false);
  assert.deepEqual(catalogAccounts(h), ["b", "b"]);
  assert.equal(f.store.writes, 1);
});

test("confirmed exhaustion with a persistent outage stops at the shared deadline, not the ordinary retry policy", async t => {
  const { f, models, open } = await accounts(t);
  let elapsed = 0, ordinary = 0;
  const h = open({ recoverySleep: async ms => { elapsed += ms; h.advance(ms); } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  assert.equal(await h.exhaust("a", { onDefault() { ordinary++; } }), false);
  assert.equal(ordinary, 0);
  assert.ok(elapsed >= 900_000 && elapsed < 930_000);
  assert.equal(f.store.writes, 0);
});

test("three sessions can share a failed preflight and a single commit even when one stops", async t => {
  const { f, quota, models, open } = await accounts(t);
  const waiting = deferred(), dispatched = deferred(), release = deferred(), stopped = new AbortController();
  let pauses = 0, calls = 0;
  const h = open({ recoverySleep: async () => { pauses++; waiting.resolve(); await release.promise; } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  h.requests.length = 0;
  quota.a = plus(100, 55, { allowed: false, limit_reached: true });
  const start = (id, signal) => h.exhaust("a", { agent: { session: { id } }, signal, failure: ambiguousLimit,
    onDispatch() { if (++calls === 3) dispatched.resolve(); } });
  const first = start("one"), second = start("two"), third = start("three", stopped.signal);
  await Promise.all([dispatched.promise, waiting.promise]);
  stopped.abort();
  models.b = catalog(model);
  release.resolve();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, false]);
  assert.equal(pauses, 1);
  assert.equal(quotaAccounts(h).filter(id => id === "a").length, 1);
  assert.equal(f.store.writes, 1);
});

test("cancelling during recovery prevents a late switch even if the catalog subsequently recovers", async t => {
  const { f, models, open } = await accounts(t);
  const waiting = deferred(), release = deferred(), stopped = new AbortController();
  const h = open({ recoverySleep: async () => { waiting.resolve(); await release.promise; } });
  models.b = timeout;
  await enable(h, ["alpha", "beta"]);
  const result = h.exhaust("a", { signal: stopped.signal });
  await waiting.promise;
  stopped.abort();
  assert.equal(await result, false);
  models.b = catalog(model);
  release.resolve();
  await h.tick();
  assert.equal(f.store.writes, 0);
});

test("a generic limit message needs an unambiguous fresh source quota, not the cached card", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  quota.a = plus(100, 14, { allowed: false, limit_reached: true });
  await enable(h, ["alpha", "beta"]);
  for (const reply of [
    plus(99.99), plus(100), // rounded display while the provider still allows requests
    plus(100, 14, { allowed: false, limit_reached: false }),
    plus(100, 14, { allowed: false, limit_reached: true, secondary_window: null }),
    { ...plus(100, 14, { allowed: false, limit_reached: true }), status: 429 },
  ]) {
    quota.a = reply;
    h.requests.length = 0;
    const failure = { code: "QUOTA", message: "Codex error: You have reached your usage limit." };
    assert.equal(await h.exhaust("a", { failure }), false);
    assert.deepEqual(quotaAccounts(h), ["a"]);
    assert.deepEqual(catalogAccounts(h), []);
    assert.equal(f.store.writes, 0);
    assert.equal(activeId(await h.get()), ids.alpha);
  }
});

test("invalid or exhausted fresh quotas cannot qualify a previously ready target", async (t) => {
  for (const [name, reply] of [
    ["free", other("free")], ["unknown", other("mystery")],
    ["missing weekly window", plus(4, 0, { secondary_window: null })],
    ["not allowed", plus(4, 14, { allowed: false })],
    ["weekly exhausted", plus(4, 100)],
    ["five-hour exhausted", plus(100, 14, { allowed: false, limit_reached: true })],
    ["contradictory flags", plus(100, 14, { allowed: false, limit_reached: false })],
    ["rate limited", { ...plus(10), status: 429 }],
    ["failed query", json({}, 503)],
  ]) await t.test(name, async (t) => {
    const { f, quota, open } = await accounts(t);
    const h = open({ recoverySleep: async ms => h.advance(ms) });
    await enable(h, ["alpha", "beta"]);
    const before = await f.live();
    quota.b = reply;
    h.requests.length = 0;
    await h.tick({ advance: 7 * 60_000 });
    assert.deepEqual(quotaAccounts(h), ["b"]);
    assert.equal((await h.get()).autoSwitch.standby, null);
    assert.equal(await h.exhaust("a"), false);
    assert.equal(await f.live(), before);
    assert.equal(f.store.writes, 0);
  });
});

test("an enrolled inactive grant that expires is neither queried nor renewed automatically", async (t) => {
  const { f, grants, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", { ...grants.b, expires: 1 });
  h.requests.length = 0;
  await h.tick();
  assert.equal(await h.exhaust("a"), false);
  assert.deepEqual(quotaAccounts(h), []);
  assert.deepEqual(catalogAccounts(h), []);
  assert.deepEqual(h.refreshes, []);
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
});

test("standby polls quota but does not slide the one-hour catalog TTL", async (t) => {
  const { open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  h.requests.length = 0;
  for (let i = 0; i < 11; i++) await h.tick();
  assert.deepEqual(quotaAccounts(h), Array(11).fill("b"));
  assert.deepEqual(catalogAccounts(h), []);
  await h.tick();
  assert.deepEqual(catalogAccounts(h), ["b"]);
});

test("catalog is bound to the grant and selected model set and discarded on quota errors", async (t) => {
  const { open, grants, f, models, quota } = await accounts(t);
  let selected = model;
  models.b = catalog(model, "another");
  const h = open({ agentDefaultModel: { currentSelection: () => ({ provider: "openai-codex", model: selected }) } });
  await enable(h, ["alpha", "beta"]);
  h.requests.length = 0;
  selected = "another";
  await h.tick();
  assert.deepEqual(catalogAccounts(h), ["b"]);
  grants.b = { ...grants.b, refresh: "FAKE-ROTATED" };
  await f.snapshot("beta", grants.b);
  await h.tick();
  assert.deepEqual(catalogAccounts(h), ["b", "b"]);
  quota.b = json({}, 503);
  await h.tick();
  quota.b = plus(12);
  await h.tick();
  assert.deepEqual(catalogAccounts(h), ["b", "b", "b"]);
});

test("a target must list the selected Codex model in its fresh, account-scoped catalog", async (t) => {
  const { f, models, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  models.b = catalog("different-model");
  h.requests.length = 0;
  await h.tick({ advance: 60 * 60_000 });
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(await h.exhaust("a"), false);
  assert.equal(f.store.writes, 0);
  models.b = catalog(model);
  h.requests.length = 0;
  await h.tick();
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(await h.exhaust("a"), true);
  assert.equal(activeId(await h.get()), ids.beta);
  assert.equal(f.store.writes, 1);
});

test("candidate compatibility covers attached Codex model selections, not only the default", async (t) => {
  const { f, models, open } = await accounts(t);
  const attachedModel = "gpt-test-attached";
  const h = open({ agents: { list: () => [
    { status: "running", model: { current: () => ({ provider: "openai-codex", model: attachedModel }) } },
    { status: "running", model: { current: () => ({ provider: "another-provider", model: "not-a-codex-model" }) } },
  ] } });
  models.b = catalog(model, attachedModel);
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  models.b = catalog(model);
  h.requests.length = 0;
  await h.tick({ advance: 60 * 60_000 });
  assert.ok(catalogAccounts(h).includes("b"));
  assert.equal(await h.exhaust("a"), false);
  assert.equal(f.store.writes, 0);
  models.b = catalog(model, attachedModel);
  await h.tick();
  assert.equal(await h.exhaust("a"), true);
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
  const { f, grants, open } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  await f.snapshot("beta", grants.replacement);
  h.requests.length = 0;
  await h.tick();
  assert.equal(await h.exhaust("a"), false);
  assert.ok(!h.requests.some((request) => accountOf(request) === "replacement"));
  assert.equal(activeId(await h.get()), ids.alpha);
  assert.equal(f.store.writes, 0);
});

test("failed and successful manual switches preserve on across reload; disabled hosts stop standby maintenance", async (t) => {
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
  assert.equal(activeId(await reopened.get()), ids.backup);
  assert.equal(await reopened.exhaust("z"), true);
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
  assert.equal(await reopened.exhaust(recovered === ids.alpha ? "a" : "b"), false);
  assert.deepEqual(reopened.requests, []);
  assert.deepEqual(reopened.subscriptionRequests, []);
  assert.equal(f.store.writes, 2);
  reopened.dispose();
  assert.equal((await open().get()).autoSwitch.mode, "off");
});

test("cooldown refresh survives restart and retries stale failures without switching", async (t) => {
  const { f, quota, open } = await accounts(t);
  quota.b = plus(90, 14, { primary_window: { ...window(90, 18000), reset_after_seconds: 60 } });
  const first = open();
  await enable(first, ["alpha", "beta"]);
  await first.dispose();
  const h = open();
  await h.get();
  h.requests.length = 0;
  quota.b = json({}, 503);
  await h.tick({ advance: 4 * 60_000 - 1 });
  assert.ok(!quotaAccounts(h).includes("b"));
  await h.tick({ advance: 1 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  assert.equal((await h.get()).providers.find((p) => p.id === ids.beta).status, "stale");
  h.requests.length = 0;
  quota.b = plus(12);
  await h.tick({ advance: 5 * 60_000 - 1 });
  assert.ok(!quotaAccounts(h).includes("b"));
  await h.tick({ advance: 1 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  assert.equal((await h.get()).providers.find((p) => p.id === ids.beta).status, "ok");
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
});

for (const reset of [0, null, undefined]) test(`still-cooling relative reset ${reset} survives restart and retries slowly`, async (t) => {
  const { f, quota, open } = await accounts(t);
  quota.b = plus(90, 14, { primary_window: { ...window(90, 18000), reset_after_seconds: 60 } });
  const first = open();
  await enable(first, ["alpha", "beta"]);
  quota.b = plus(90, 14, { primary_window: { ...window(90, 18000), ...(reset === undefined ? {} : { reset_after_seconds: reset }) } });
  first.requests.length = 0;
  await first.tick({ advance: 4 * 60_000 });
  assert.equal(quotaAccounts(first).filter((id) => id === "b").length, 1);
  await first.dispose();
  const h = open();
  await h.get();
  h.requests.length = 0;
  await h.tick({ advance: 5 * 60_000 - 1 });
  assert.ok(!quotaAccounts(h).includes("b"));
  await h.tick({ advance: 1 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  assert.equal(f.store.writes, 0);
});

for (const [name, reply] of [
  ["missing window", json({ plan_type: "plus", rate_limit: { allowed: true, limit_reached: false, secondary_window: window(10, 604800) } })],
  ["contradictory flags", plus(10, 10, { allowed: true, limit_reached: true })],
  ["invalid window", plus(10, 10, { primary_window: window(101, 18000) })],
  ["unexpected plan", other("prolite")],
]) test(`untrustworthy ${name} refresh preserves cooling and retries`, async (t) => {
  const { f, quota, open } = await accounts(t);
  quota.b = plus(90, 14, { primary_window: { ...window(90, 18000), reset_after_seconds: 60 } });
  const h = open();
  await enable(h, ["alpha", "beta"]);
  quota.b = reply;
  h.requests.length = 0;
  await h.tick({ advance: 4 * 60_000 });
  const card = (await h.get()).providers.find((p) => p.id === ids.beta);
  assert.equal(card.status, "stale");
  assert.equal(card.windows.find((w) => w.windowSeconds === 18000).usedPercent, 90);
  quota.b = plus(12);
  h.requests.length = 0;
  await h.tick({ advance: 5 * 60_000 - 1 });
  assert.ok(!quotaAccounts(h).includes("b"));
  await h.tick({ advance: 1 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  assert.equal((await h.get()).providers.find((p) => p.id === ids.beta).status, "ok");
  assert.equal(f.store.writes, 0);
});

test("cooldown refresh honors Retry-After even after a schedule invalidation", async (t) => {
  const { f, quota, open } = await accounts(t);
  quota.b = plus(90, 14, { primary_window: { ...window(90, 18000), reset_after_seconds: 60 } });
  const h = open();
  await enable(h, ["alpha", "beta"]);
  quota.b = { ...json({}, 429), errorKind: "rate_limit", retryAfterMs: 10 * 60_000 };
  h.requests.length = 0;
  await h.tick({ advance: 4 * 60_000 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  await post(h, { operation: "disable" });
  h.requests.length = 0;
  // The limiter survives invalidation; restore on through the local fixture
  // rather than triggering enable's intentional foreground quota checks.
  const store = createCodexAutoStore(join(f.home, "usage-lite", "codex-auto-switch.json"));
  const state = store.read();
  store.write(state, { ...state, mode: "on" });
  quota.b = plus(12);
  await h.tick({ advance: 10 * 60_000 - 1 });
  assert.ok(!quotaAccounts(h).includes("b"));
  await h.tick({ advance: 1 });
  assert.equal(quotaAccounts(h).filter((id) => id === "b").length, 1);
  assert.equal(f.store.writes, 0);
});

test("manual Plus switching blocks exhausted windows and fails closed on incomplete data", async (t) => {
  const { f, quota, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const invalid = [
    [plus(100, 20), "AUTO_TARGET_FIVE_HOUR_LIMIT"],
    [plus(100, 20, { allowed: false, limit_reached: true }), "AUTO_TARGET_FIVE_HOUR_LIMIT"],
    [plus(79, 100), "AUTO_TARGET_WEEKLY_RESERVE"],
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
  quota.b = plus(99.99, 99.99);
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
  quota.b = plus(100);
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
  const { f, open } = await accounts(t);
  const h = open();
  await enable(h, ["alpha", "beta"]);
  const ready = deferred(), release = deferred();
  f.store.beforeSave = async () => { ready.resolve(); await release.promise; };
  const automatic = h.exhaust("a");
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
  const { f, models, open, intercept } = await accounts(t);
  let selected = model;
  const h = open({ agentDefaultModel: { currentSelection: () => ({ provider: "openai-codex", model: selected }) } });
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url.startsWith(modelsUrl) && account === "b") { checking.resolve(); await release.promise; }
  });
  h.advance(60 * 60_000); // recovery must preflight the expired catalog
  const recovery = h.exhaust("a");
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), recovery.then(() => false)]), true);
    selected = "gpt-test-new";
  } finally { release.resolve(); }
  assert.equal(await recovery, false);
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
  models.b = catalog(selected);
  await h.tick();
  assert.equal(await h.exhaust("a", { model: selected }), true);
  assert.equal(f.store.writes, 1);
  assert.equal(activeId(await h.get()), ids.beta);
});

test("disabling while a target is being checked prevents a late automatic commit", { timeout: 5_000 }, async (t) => {
  const { f, open, intercept } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url.startsWith(modelsUrl) && account === "b") { checking.resolve(); await release.promise; }
  });
  h.advance(60 * 60_000); // recovery must preflight the expired catalog
  const recovery = h.exhaust("a");
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), recovery.then(() => false)]), true);
    const disabled = await post(h, { operation: "disable" });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.autoSwitch.mode, "off");
  } finally { release.resolve(); }
  assert.equal(await recovery, false);
  assert.equal(f.store.writes, 0);
  assert.equal(activeId(await h.get()), ids.alpha);
});

test("overlapping timer ticks do not start a second check or overwrite an external active change", { timeout: 5_000 }, async (t) => {
  const { f, grants, open, intercept } = await accounts(t);
  const h = open();
  await h.get(true);
  await enable(h, ["alpha", "beta"]);
  const checking = deferred();
  const release = deferred();
  intercept(async (url, account) => {
    if (url === quotaUrl && account === "b") { checking.resolve(); await release.promise; }
  });
  h.requests.length = 0;
  const first = Promise.resolve(h.tick());
  let second;
  try {
    assert.equal(await Promise.race([checking.promise.then(() => true), first.then(() => false)]), true);
    second = Promise.resolve(h.tick({ advance: 0 }));
  } finally { release.resolve(); await Promise.all([first, second]); }
  assert.deepEqual(quotaAccounts(h), ["b"]);
  assert.deepEqual(catalogAccounts(h), []);
  f.store.beforeModify = () => f.current(grants.omitted);
  assert.equal(await h.exhaust("a"), false);
  assert.equal(f.store.calls, 2, "enable plus one live-identity check inside the credential lock");
  assert.equal(f.store.writes, 0);
  assert.equal((await f.store.read()).payload.accountId, "omitted");
});

test('shared outage stops after two, preserves ranking across rounds and recovers without manual refresh', async (t) => {
  const { open, quota } = await accounts(t);
  const h = open();
  function scored(used) {
    const body = JSON.parse(plus(0, used).text);
    body.rate_limit.secondary_window.reset_at = Math.floor(Date.now() / 1000) + 86400;
    return json(body);
  }
  quota.b = scored(1); quota.z = scored(25); quota.omitted = scored(50);
  await enable(h, ['alpha', 'omitted', 'backup', 'beta']);
  assert.equal((await h.get()).autoSwitch.standby.id, ids.beta);
  quota.b = { status: 0, text: '', timedOut: true };
  quota.z = { status: 0, text: '', timedOut: false };
  for (let round = 0; round < 3; round++) {
    h.requests.length = 0;
    await h.tick();
    assert.deepEqual(quotaAccounts(h), round ? ['b'] : ['b', 'z']);
    const view = await h.get();
    assert.doesNotMatch(view.autoSwitch.status, /没有额度|没有可用/);
    assert.equal(view.networkUnavailable, true);
    assert.equal(view.autoSwitch.standby, null);
    assert.equal(activeId(view), ids.alpha);
    assert.equal(view.providers.find(p => p.id === ids.beta).windows[1].usedPercent, 1);
  }
  quota.b = scored(2);
  h.requests.length = 0;
  await h.tick();
  const view = await h.get();
  assert.deepEqual(quotaAccounts(h), ['b']);
  assert.equal(view.networkUnavailable, false);
  assert.equal(view.autoSwitch.standby.id, ids.beta);
  assert.equal(view.providers.find(p => p.id === ids.backup).status, 'stale');
});

test('one timeout falls through to a healthy backup; 401 requires successful revalidation', async t => {
  const { open, quota } = await accounts(t);
  const h = open();
  await enable(h, ['alpha', 'beta', 'backup']);
  const check = async (reply, expected) => {
    quota.b = reply;
    h.requests.length = 0;
    await h.tick();
    const view = await h.get();
    assert.equal(view.networkUnavailable, false);
    assert.deepEqual(quotaAccounts(h), expected);
    assert.equal(view.autoSwitch.standby.id, expected.at(-1) === 'b' ? ids.beta : ids.backup);
  };
  await check({ status: 0, timedOut: true, text: '' }, ['b', 'z']);
  await check(plus(5), ['b']);
  await check(json({}, 401), ['b', 'z']);
  h.advance(31 * 60000);
  await check(plus(2), ['z']);
  await h.get(true);
  await check(plus(3), ['b']);
});
