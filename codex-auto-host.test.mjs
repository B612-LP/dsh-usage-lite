import assert from "node:assert/strict";
import test from "node:test";
import { accountTag } from "./codex-renewal.mjs";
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
  assert.equal(f.store.calls, 0);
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
  assert.equal(f.store.calls, 0);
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

test("a failed manual switch stays on; success pauses across reload until resumed; disabled hosts stop polling", async (t) => {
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
  assert.equal(switched.autoSwitch.mode, "paused");
  assert.equal(activeId(switched), ids.backup);
  h.dispose();
  assert.deepEqual(h.timerCounts(), { schedules: 1, disposals: 1 });

  const reopened = open();
  const paused = await reopened.get();
  assert.equal(paused.autoSwitch.mode, "paused");
  assert.deepEqual([...paused.autoSwitch.accountIds].sort(), [ids.alpha, ids.backup, ids.beta].sort());
  await reopened.tick({ required: false });
  assert.deepEqual(reopened.requests, []);
  assert.deepEqual(reopened.subscriptionRequests, []);
  assert.equal(f.store.writes, 1);

  const resumed = await post(reopened, { operation: "resume" });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.autoSwitch.mode, "on");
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
  assert.equal(f.store.calls, 1, "exercise the live-identity check inside the credential lock once");
  assert.equal(f.store.writes, 0);
  assert.equal((await f.store.read()).payload.accountId, "omitted");
});
