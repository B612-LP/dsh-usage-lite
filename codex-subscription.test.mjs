import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { accountTag } from "./codex-renewal.mjs";
import { deferred, fixture, grant, host, jwt, quotaReply } from "./host-fixture.test-helpers.mjs";

const card = (data, label) => data.providers.find((p) => p.account?.label === label);
const reply = (active_until) => ({ status: 200, text: JSON.stringify({ active_until }) });

async function refreshSubscription(h, label) {
  const { id, accountTag } = (await h.get()).providers.find((p) => p.account && (!label || p.account.label === label));
  return h.request("/usage-lite/quotas/refresh", { method: "POST", headers: { "x-usage-lite-action": "refresh-quota" },
    body: { id, accountTag, scope: "subscription" } });
}

test("subscriptions use the matching account credentials, isolate results from quotas and survive reload", async (t) => {
  const f = await fixture(t);
  const a = grant("account/a&b", { access: "FAKE-SECRET-A" });
  const b = grant("account-b", { access: "FAKE-SECRET-B" });
  await f.current(a); await f.snapshot("alpha", a); await f.snapshot("beta", b);
  const h = host(t, f, {
    quotaRequest: async (_url, { headers }) => headers.includes("chatgpt-account-id: account-b") ? quotaReply() : { status: 500, text: "FAKE-SECRET-A" },
    subscriptionRequest: async (url) => new URL(url).searchParams.get("account_id") === a.accountId
      ? reply("2027-08-08T07:23:45+08:00") : { status: 500, text: "FAKE-SECRET-B" },
  });
  const pending = await h.get();
  assert.equal(card(pending, "alpha").subscription.status, "pending");
  assert.equal(Object.hasOwn(pending.providers.find((p) => p.id === "zai-coding-cn"), "subscription"), false);
  await h.get(true);
  assert.equal(h.subscriptionRequests.length, 0);
  await refreshSubscription(h, "alpha");
  const result = await refreshSubscription(h, "beta");
  assert.equal(card(result, "alpha").status, "error");
  assert.equal(card(result, "alpha").subscription.status, "ok");
  assert.equal(card(result, "alpha").subscription.activeUntil, "2027-08-07T23:23:45.000Z");
  assert.equal(card(result, "beta").status, "ok");
  assert.equal(card(result, "beta").subscription.status, "error");
  assert.equal(h.subscriptionRequests.length, 2);
  for (const [id, access] of [[a.accountId, a.access], [b.accountId, b.access]]) {
    const req = h.subscriptionRequests.find((r) => new URL(r.url).searchParams.get("account_id") === id);
    assert.ok(req.headers.includes(`Authorization: Bearer ${access}`));
    assert.ok(req.headers.includes(`chatgpt-account-id: ${id}`));
  }
  const reloaded = await host(t, f).get();
  assert.deepEqual(card(reloaded, "alpha").subscription, card(result, "alpha").subscription);
  const cache = await readFile(join(f.home, "usage-lite", "quotas.json"), "utf8");
  assert.doesNotMatch(JSON.stringify([result, reloaded, cache, h.logs]), /FAKE-SECRET/);
});

test("failed and unavailable refreshes retain only same-account values with distinct stale reasons", async (t) => {
  const f = await fixture(t);
  await f.current(grant("a")); await f.snapshot("alpha", grant("a"));
  let next = reply("2027-01-02T03:04:05Z");
  const h = host(t, f, { quotaRequest: async () => quotaReply(), subscriptionRequest: async () => next });
  await h.get(true);
  const original = card(await refreshSubscription(h), "alpha").subscription;
  next = { status: 500, text: "TOKEN-OR-RAW-ERROR" };
  let data = await refreshSubscription(h);
  assert.equal(card(data, "alpha").status, "ok");
  assert.deepEqual(card(data, "alpha").subscription, { ...original, status: "stale", reason: "error" });
  next = reply(null);
  data = await refreshSubscription(h);
  assert.deepEqual(card(data, "alpha").subscription, { ...original, status: "stale", reason: "unavailable" });
  await f.current(grant("new-account")); await f.snapshot("alpha", grant("new-account"));
  assert.equal(card(await h.get(), "alpha").subscription.status, "pending");
  assert.equal(card(await refreshSubscription(h), "alpha").subscription.status, "unavailable");
});

test("missing, invalid and arbitrary upstream data never become trusted expiry", async (t) => {
  const f = await fixture(t); await f.current(grant("a"));
  for (const value of ["{}", "[]", "not json", '{"active_until":123}', '{"active_until":"FAKE-SECRET"}', '{"active_until":"2027-01-01"}', '{"active_until":"2027-02-30T00:00:00Z"}', '{"active_until":"2027-01-01T24:00:00Z"}', '{"active_until":"2027-01-01T00:00:00+24:00"}', '{"active_until":"2027-01-01T00:00:00+12:60"}']) {
    const h = host(t, f, { quotaRequest: async () => quotaReply(), subscriptionRequest: async () => ({ status: 200, text: value }) });
    const data = await refreshSubscription(h);
    const subscription = data.providers.find((p) => p.account).subscription;
    assert.equal(subscription.status, "error");
    assert.equal(subscription.activeUntil, null);
    assert.doesNotMatch(JSON.stringify([data, h.logs]), /FAKE-SECRET/);
  }
});

test("a JWT explicitly claiming a different account is never used for subscription lookup", async (t) => {
  const f = await fixture(t);
  await f.current(grant("a", { access: jwt("b") }));
  const h = host(t, f, { quotaRequest: async () => quotaReply(), subscriptionRequest: async () => assert.fail("mismatched token sent") });
  const data = await refreshSubscription(h);
  assert.equal(data.providers.find((p) => p.account).subscription.status, "error");
  assert.equal(h.subscriptionRequests.length, 0);
  assert.equal(data.providers.find((p) => p.account).status, "pending");
  assert.equal((await h.get(true)).providers.find((p) => p.account).status, "error");
  assert.equal(h.requests.length, 0);
});

test("account replacement during an in-flight request cannot expose the old account's date", async (t) => {
  const f = await fixture(t); await f.current(grant("a")); await f.snapshot("alpha", grant("a"));
  const started = deferred(), finish = deferred();
  const h = host(t, f, { quotaRequest: async () => quotaReply(), subscriptionRequest: async () => { started.resolve(); return finish.promise; } });
  const refresh = refreshSubscription(h);
  await started.promise;
  await f.current(grant("b")); await f.snapshot("alpha", grant("b"));
  finish.resolve(reply("2027-01-01T00:00:00Z"));
  const data = await refresh;
  assert.equal(card(data, "alpha").subscription.status, "pending");
  assert.equal(card(data, "alpha").subscription.activeUntil, null);
});

test("expired grants are never sent, and explicit renewal uses the rotated matching grant", async (t) => {
  const f = await fixture(t);
  const expired = grant("a", { access: jwt("a", 1), expires: 1 });
  await f.current(expired); await f.snapshot("alpha", expired);
  const h = host(t, f, { renewalEnabled: true, quotaRequest: async () => quotaReply(), subscriptionRequest: async () => reply("2027-01-01T00:00:00Z"),
    refreshTokens: async () => ({ access: jwt("a", undefined, "ROTATED"), refresh: "ROTATED-REFRESH", expires: Date.now() + 3600000 }) });
  const before = await refreshSubscription(h);
  assert.equal(card(before, "alpha").subscription.status, "error");
  assert.equal(h.subscriptionRequests.length, 0);
  const renewed = await h.request("/usage-lite/quotas/renew", { method: "POST", headers: { "x-usage-lite-action": "renew-codex" }, body: { expectedActiveId: "openai-codex:alpha", expectedActiveAccountTag: accountTag("a") } });
  assert.equal(renewed.status, 200);
  assert.equal(card(renewed, "alpha").subscription.status, "error");
  assert.equal(h.subscriptionRequests.length, 0);
  assert.equal(card(await refreshSubscription(h), "alpha").subscription.status, "ok");
  assert.equal(h.subscriptionRequests.length, 1);
  assert.ok(h.subscriptionRequests[0].headers.some((v) => v.includes("ROTATED")));
  assert.doesNotMatch(JSON.stringify(renewed), /ROTATED/);
});
