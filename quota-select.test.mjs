import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { accountTag } from "./codex-renewal.mjs";
import { deferred, fixture, grant, host, quotaReply } from "./host-fixture.test-helpers.mjs";

const headers = { "x-usage-lite-action": "refresh-quota" };
const refresh = (h, body, extra = {}) => h.request("/usage-lite/quotas/refresh", { method: "POST", headers, body, ...extra });
const alpha = { id: "openai-codex:alpha", accountTag: accountTag("a"), scope: "quota" };
const beta = { id: "openai-codex:beta", accountTag: accountTag("b"), scope: "quota" };
const glm = { id: "zai-coding-cn", scope: "quota" };
const all = { id: "codex-all", scope: "quota" };
const card = (view, { id }) => view.providers.find((p) => p.id === id);
const glmReply = { status: 200, text: JSON.stringify({ success: true, data: { level: "Pro", limits: [] } }) };
const subscriptionReply = { status: 200, text: JSON.stringify({ active_until: "2027-01-01T00:00:00Z" }) };
const setup = async (t) => {
  const f = await fixture(t);
  await f.current(grant("a"));
  await f.snapshot("alpha", grant("a"));
  await f.snapshot("beta", grant("b"));
  await writeFile(f.livePath, (await f.live()).replace("refs:\n", "refs:\n  ZAI_CODING_CN_API_KEY: FAKE-GLM-KEY\n  MINIMAX_CN_API_KEY: FAKE-MM-KEY\n"));
  return f;
};

test("all GETs are local; a GLM, Codex, or subscription action only queries its own endpoint", async (t) => {
  const f = await setup(t);
  const h = host(t, f, { renewalEnabled: true, quotaRequest: async (url) => url.includes("bigmodel") ? glmReply : quotaReply(),
    subscriptionRequest: async () => subscriptionReply });
  for (const view of [await h.get(), await h.request("/usage-lite/quotas?refresh=1")]) {
    assert.equal(card(view, alpha).accountTag, alpha.accountTag);
    assert.equal(card(view, beta).accountTag, beta.accountTag);
    assert.equal(card(view, glm).status, "pending");
    assert.equal(view.queriedAt, null);
  }
  assert.equal(h.requests.length + h.subscriptionRequests.length, 0);
  const first = await refresh(h, glm);
  assert.equal(card(first, glm).plan, "Pro");
  assert.equal(h.requests.length, 1);
  assert.equal(card(first, alpha).status, "pending");
  const second = await refresh(h, beta);
  assert.equal(h.requests.length, 2);
  assert.ok(h.requests[1].headers.includes("chatgpt-account-id: b"));
  assert.equal(card(second, beta).status, "ok");
  assert.ok(card(second, beta).lastSuccessAt > 0);
  const third = await refresh(h, { ...beta, scope: "subscription" });
  assert.equal(h.requests.length, 2);
  assert.equal(h.subscriptionRequests.length, 1);
  assert.equal(card(third, beta).lastSuccessAt, card(second, beta).lastSuccessAt);
  const fourth = await refresh(h, all);
  assert.equal(h.requests.length, 4);
  assert.equal(h.subscriptionRequests.length, 1);
  assert.equal(card(fourth, alpha).status, "ok");
  assert.equal(card(fourth, alpha).subscription.status, "pending");
  assert.deepEqual(card(fourth, beta).subscription, card(third, beta).subscription);
  assert.deepEqual(card(fourth, glm), card(first, glm));
  assert.equal(card(fourth, { id: "minimax-cn" }).status, "pending");
  assert.equal(f.store.calls + h.refreshes.length, 0);
  assert.deepEqual((await host(t, f).get()).providers, fourth.providers);
});

test("invalid requests, stale Codex identities, and missing action markers cannot fan out", async (t) => {
  const f = await setup(t);
  const h = host(t, f);
  for (const body of [null, [], {}, { ...glm, scope: "subscription" }, { ...all, scope: "subscription" },
    { ...alpha, accountTag: undefined }, { ...alpha, confirmed: true }, { id: "unknown", scope: "quota" }]) {
    assert.equal((await refresh(h, body)).status, 400);
  }
  assert.equal((await refresh(h, alpha, { headers: {} })).status, 403);
  assert.equal((await refresh(h, alpha, { headers: { ...headers, "content-type": "text/plain" } })).status, 415);
  assert.equal((await refresh(h, alpha, { headers: { ...headers, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await refresh(h, { ...beta, accountTag: alpha.accountTag })).status, 409);
  await f.snapshot("beta", grant("replacement"));
  assert.equal((await refresh(h, beta)).status, 409);
  assert.equal((await refresh(h, { ...beta, scope: "subscription" })).status, 409);
  assert.equal(h.requests.length + h.subscriptionRequests.length + h.refreshes.length + f.store.calls, 0);
});

test("a slow all-Codex request cannot block other providers or overwrite their cache and a concurrent subscription", async (t) => {
  const f = await setup(t);
  const started = deferred(), finish = deferred();
  const h = host(t, f, { quotaRequest: async (url, { headers }) => {
    if (url.includes("bigmodel")) return glmReply;
    if (headers.includes("chatgpt-account-id: b")) { started.resolve(); return finish.promise; }
    return quotaReply();
  }, subscriptionRequest: async () => subscriptionReply });
  const batch = refresh(h, all);
  await started.promise;
  const [one, two] = await Promise.all([refresh(h, glm), refresh(h, { ...beta, scope: "subscription" })]);
  assert.equal(card(one, glm).status, "ok");
  assert.equal(card(two, beta).subscription.status, "ok");
  finish.resolve(quotaReply());
  const view = await batch;
  assert.equal(card(view, beta).status, "ok");
  assert.deepEqual(card(view, beta).subscription, card(two, beta).subscription);
  assert.deepEqual(card(view, glm), card(one, glm));
  assert.deepEqual((await host(t, f).get()).providers, view.providers);
});

test("a slow quota lookup cannot delay switching or overwrite the newer preflight", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await setup(t);
  const started = deferred(), finish = deferred();
  let calls = 0;
  const h = host(t, f, { quotaRequest: async () => {
    if (++calls === 1) { started.resolve(); return finish.promise; }
    return quotaReply();
  } });
  const old = refresh(h, beta);
  await started.promise;
  const result = await h.request("/usage-lite/accounts/switch", { method: "POST", headers: { "x-usage-lite-action": "switch-account" },
    body: { id: beta.id, expectedActiveId: alpha.id, expectedActiveAccountTag: alpha.accountTag, confirmed: true } });
  assert.equal(result.status, 200);
  assert.equal(card(result, beta).account.active, true);
  assert.equal(card(result, beta).windows[0].usedPercent, 10);
  finish.resolve({ status: 401 });
  assert.deepEqual(card(await old, beta), card(result, beta));
  assert.equal(calls, 2);
  assert.equal(f.store.writes, 1);
});

test("an outstanding lookup cannot write into a replacement host's cache after teardown", async (t) => {
  const f = await setup(t);
  const started = deferred(), finish = deferred();
  const old = host(t, f, { quotaRequest: async () => { started.resolve(); return finish.promise; } });
  const pending = refresh(old, alpha);
  await started.promise;
  await old.dispose();
  const current = host(t, f, { quotaRequest: async () => quotaReply() });
  const view = await refresh(current, alpha);
  finish.resolve({ status: 401 });
  await pending;
  assert.deepEqual(card(await host(t, f).get(), alpha), card(view, alpha));
});

test("an unauthorized read remains read-only; explicit renewal refreshes the active quota alone", async (t) => {
  const f = await setup(t);
  let unauthorized = true;
  const h = host(t, f, { renewalEnabled: true, quotaRequest: async () => unauthorized ? { status: 401 } : quotaReply() });
  const read = await refresh(h, alpha);
  assert.equal(card(read, alpha).status, "error");
  assert.equal(h.refreshes.length + f.store.calls, 0);
  unauthorized = false;
  const result = await h.request("/usage-lite/quotas/renew", { method: "POST", headers: { "x-usage-lite-action": "renew-codex" },
    body: { expectedActiveId: alpha.id, expectedActiveAccountTag: alpha.accountTag } });
  assert.equal(result.status, 200);
  assert.equal(card(result, alpha).status, "ok");
  assert.equal(card(result, beta).status, "pending");
  assert.equal(card(result, glm).status, "pending");
  assert.equal(h.requests.length, 2);
  assert.equal(h.subscriptionRequests.length, 0);
});

test("on-open quota markers use independent success times; guarded reads skip fresh and inactive cards", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await setup(t);
  const h = host(t, f, { quotaRequest: async (url) => url.includes("bigmodel") ? glmReply : quotaReply(),
    subscriptionRequest: async () => subscriptionReply });
  const due = async () => (await h.get()).providers.filter(p => p.refreshOnOpen).map(p => p.id).sort();
  const open = (p) => refresh(h, { ...p, onOpen: true });
  assert.deepEqual(await due(), [alpha.id, glm.id]);
  assert.equal(h.requests.length, 0);
  await open(alpha);
  now += 60_000;
  await open(glm);
  await open(alpha); // delayed request after another window refreshed
  await open(glm);
  assert.equal(h.requests.length, 2);
  now += 9 * 60_000 - 1;
  await refresh(h, { ...alpha, scope: "subscription" });
  assert.deepEqual(await due(), []);
  now++;
  assert.deepEqual(await due(), [alpha.id]);
  await refresh(h, glm); // manual always bypasses the guard
  assert.equal(h.requests.length, 3);
  assert.deepEqual(await due(), [alpha.id]);
  await f.current(grant("b"));
  await open(alpha);
  assert.deepEqual(await due(), [beta.id]);
  assert.equal(h.requests.length, 3);
  for (const invalid of [all, { ...glm, id: "minimax-cn" }, { ...beta, scope: "subscription" }]) {
    assert.equal((await open(invalid)).status, 400);
  }
  assert.equal(h.requests.length, 3);
  assert.equal(h.subscriptionRequests.length, 1);
  assert.equal(h.refreshes.length + f.store.calls, 0);
});

test("a failed quota refresh does not make expired data fresh", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await setup(t);
  let fail = false;
  const h = host(t, f, { quotaRequest: async () => fail ? { status: 401 } : quotaReply() });
  const before = await refresh(h, alpha);
  now += 600_000;
  fail = true;
  const after = await refresh(h, { ...alpha, onOpen: true });
  assert.equal(card(after, alpha).lastSuccessAt, card(before, alpha).lastSuccessAt);
  assert.equal(card(after, alpha).status, "stale");
  assert.equal(card(await h.get(), alpha).refreshOnOpen, true);
  assert.equal(h.requests.length, 2);
  assert.equal(h.refreshes.length + f.store.calls, 0);
});
