import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverCodexAccounts } from "./index.mjs";
import { accountTag } from "./codex-renewal.mjs";
import { fixture, grant, host, quotaReply } from "./host-fixture.test-helpers.mjs";

const refresh = (h, id) => h.request("/usage-lite/quotas/refresh", {
  method: "POST", headers: { "x-usage-lite-action": "refresh-quota" }, body: { id, scope: "quota" },
});

test("malformed snapshots and JWT claims do not prevent independent discovery", async (t) => {
  const { home } = await fixture(t);
  for (const label of ["bad", "good"]) await mkdir(join(home, "accounts", label), { recursive: true });
  await writeFile(join(home, "accounts", "bad", "credential.yaml"), "not a record");
  await writeFile(join(home, "accounts", "bad", "meta.json"), "{invalid JSON");
  await writeFile(join(home, "accounts", "good", "credential.yaml"), "  llm-pi-ai/openai-codex:\n    payload:\n      accountId: good\n      access: test.bnVsbA.signature\n");
  await writeFile(join(home, "accounts", "good", "meta.json"), JSON.stringify({ email: "fallback@example.test" }));
  const accounts = await discoverCodexAccounts(home);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].account.email, "fallback@example.test");
  assert.equal(accounts[0].account.active, false);
});

test("old quota version is ignored and GLM quota fields remain unchanged", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.home, "usage-lite"));
  await writeFile(join(f.home, "usage-lite", "quotas.json"), JSON.stringify({ version: 2, providers: [{ id: "openai-codex", status: "ok" }] }));
  await writeFile(f.livePath, "refs:\n  ZAI_CODING_CN_API_KEY: FAKE-GLM-KEY\n", { mode: 0o600 });
  const h = host(t, f, { quotaRequest: async () => ({
    status: 200, timedOut: false,
    text: JSON.stringify({ success: true, data: { level: "Pro", limits: [{ type: "CREDIT_LIMIT", unit: 3, percentage: 10, usage: 100, currentValue: 10, remaining: 90, nextResetTime: 12345 }] } }),
  }) });
  const cached = await h.get();
  assert.equal(cached.version, 3);
  assert.equal(cached.queriedAt, null);
  assert.ok(cached.providers.every((p) => p.status === "pending"));
  assert.equal(h.requests.length, 0);
  const refreshed = await refresh(h, "zai-coding-cn");
  const glm = refreshed.providers.find((p) => p.id === "zai-coding-cn");
  assert.equal(glm.label, "智谱 GLM Coding Pro");
  assert.equal(glm.plan, "Pro");
  assert.equal(glm.status, "ok");
  assert.deepEqual(glm.windows, [{ label: "5 小时窗口", usedPercent: 10, detail: "剩 90 / 100 积分", resetAfterSeconds: null, resetAt: 12345 }]);
  assert.deepEqual(h.requests, [{ url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit", headers: ["Authorization: Bearer FAKE-GLM-KEY"] }]);
  assert.deepEqual(h.refreshes, []);
  assert.equal(f.store.calls, 0);
});

test("admitted quota responses and the saved cache omit discovered JWT and snapshot emails", async (t) => {
  const f = await fixture(t);
  const jwtEmail = "fake-jwt-email@example.test";
  const metaEmail = "fake-meta-email@example.test";
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "a" }, "https://api.openai.com/profile": { email: jwtEmail } };
  const current = grant("a", { access: `fake.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature` });
  await f.current(current);
  await f.snapshot("alpha", grant("a"));
  const beta = await f.snapshot("beta", grant("b"));
  await writeFile(join(beta, "meta.json"), JSON.stringify({ email: metaEmail }));
  const discovered = await discoverCodexAccounts(f.home);
  assert.deepEqual(discovered.map((entry) => entry.account.email), [jwtEmail, metaEmail]);

  const h = host(t, f, { quotaRequest: async () => quotaReply() });
  const pending = await h.get();
  const fresh = await h.get(true);
  const reloaded = await host(t, f).get();
  const cache = await readFile(join(f.home, "usage-lite", "quotas.json"), "utf8");
  assert.deepEqual(fresh.providers.filter((p) => p.account).map((p) => p.status), ["ok", "ok"]);
  for (const view of [pending, fresh, reloaded, JSON.parse(cache)]) {
    const accounts = view.providers.filter((p) => p.account).map((p) => p.account);
    assert.deepEqual(accounts, [
      { label: "alpha", active: true, switchable: true }, { label: "beta", active: false, switchable: true },
    ]);
  }
  assert.doesNotMatch(JSON.stringify([pending, fresh, reloaded, cache]), /fake-(?:jwt|meta)-email@example\.test/);
});

const protectedRoutes = [
  ["/usage-lite/quotas"], ["/usage-lite/quotas?refresh=1"], ["/usage-lite/quotas/renewal-status"],
  ["/usage-lite/quotas/refresh", { method: "POST" }],
  ["/usage-lite/quotas/renew", { method: "POST", body: { expectedActiveId: "openai-codex:current", expectedActiveAccountTag: accountTag("a") }, headers: { "x-usage-lite-action": "renew-codex" } }],
  ["/usage-lite/accounts/switch", { method: "POST", body: { id: "openai-codex:beta", expectedActiveId: "openai-codex:current", expectedActiveAccountTag: accountTag("a"), confirmed: true }, headers: { "x-usage-lite-action": "switch-account" } }],
];

test("all quota and switch routes fail closed without an owner Peer supplied by the host", async (t) => {
  const f = await fixture(t);
  await f.current(grant("a"));
  await f.snapshot("beta", grant("b"));
  for (const [peer, status] of [[null, 401], [{ principal: { kind: "guest" } }, 403]]) {
    const before = await f.live();
    const h = host(t, f, { peer, renewalEnabled: true });
    assert.equal(h.auth, "required");
    for (const [path, options] of protectedRoutes) {
      const result = await h.request(path, options);
      assert.equal(result.status, status, path);
      assert.equal(result.ok, false);
      assert.equal(Object.hasOwn(result, "providers"), false);
      assert.equal(Object.hasOwn(result, "renewing"), false);
    }
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.refreshes, []);
    assert.equal(f.store.calls, 0);
    assert.equal(await f.live(), before);
  }
});

test("admitted Desktop and same-origin TLS proxy can refresh quota without local scheme guessing", async (t) => {
  const f = await fixture(t);
  await f.current(grant("a"));
  const h = host(t, f, { quotaRequest: async () => quotaReply() });
  const path = "/usage-lite/quotas/refresh";
  for (const options of [
    { headers: { origin: undefined } },
    { headers: { origin: "https://proxy.example.test", host: "proxy.example.test", "sec-fetch-site": "same-origin" }, socket: { encrypted: false } },
  ]) {
    const result = await h.request(path, { method: "POST", ...options });
    assert.equal(result.status, 200);
    assert.equal(result.providers.find((p) => p.account?.active).status, "ok");
  }
  for (const headers of [
    { origin: "https://other.example.test", host: "proxy.example.test", "x-forwarded-host": "other.example.test", "x-forwarded-proto": "https" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal((await h.request(path, { method: "POST", headers })).status, 403);
  }
  assert.equal(h.requests.length, 2);
  assert.equal(f.store.calls, 0);
});

test("an owner can read and refresh without a writable Credentials service", async (t) => {
  const f = await fixture(t);
  await f.current(grant("a"));
  const h = host(t, f, { credentials: null, renewalEnabled: true, quotaRequest: async () => quotaReply() });
  for (const refresh of [false, true]) {
    const result = await h.get(refresh);
    assert.equal(result.status, 200);
    assert.equal(result.canSwitch, false);
    assert.equal(result.canRenew, false);
  }
  for (const [path, options] of protectedRoutes.slice(-2)) {
    assert.equal((await h.request(path, options)).status, 503);
  }
  assert.equal(h.requests.length, 1);
  assert.equal(h.refreshes.length, 0);
  assert.equal(f.store.calls, 0);
});

const minimaxReply = (overrides = {}) => ({ status: 200, timedOut: false, text: JSON.stringify({
  model_remains: [{ model_name: "general", start_time: 1796279365324, end_time: 1796297365324, remains_time: 14011529,
    current_interval_total_count: 0, current_interval_usage_count: 0, current_weekly_total_count: 0, current_weekly_usage_count: 0,
    weekly_start_time: 1796279365324, weekly_end_time: 1796884165324, weekly_remains_time: 600811529,
    current_interval_status: 1, current_interval_remaining_percent: 98, current_weekly_status: 1, current_weekly_remaining_percent: 99, ...overrides }],
  base_resp: { status_code: 0, status_msg: "success" },
}) });

test("MiniMax M Plan quota exposes 5-hour and weekly windows as percentages", async (t) => {
  const f = await fixture(t);
  await writeFile(f.livePath, "refs:\n  MINIMAX_CN_API_KEY: FAKE-MM-KEY\n", { mode: 0o600 });
  const h = host(t, f, { quotaRequest: async (url, { headers }) => url.includes("minimax.cn") ? minimaxReply() : quotaReply() });
  const data = await refresh(h, "minimax-cn");
  const mm = data.providers.find((p) => p.id === "minimax-cn");
  assert.deepEqual([mm.label, mm.plan, mm.status, mm.note], ["MiniMax M Plan", "M Plan", "ok", null]);
  // 非 Codex 卡不带 account 字段，accountTag 对外剥离（与 GLM 卡一致）。
  assert.equal(Object.hasOwn(mm, "account"), false);
  assert.deepEqual(mm.windows, [
    { label: "5 小时窗口", usedPercent: 2, detail: null, resetAfterSeconds: null, resetAt: 1796297365324 },
    { label: "周窗口（7 天）", usedPercent: 1, detail: null, resetAfterSeconds: null, resetAt: 1796884165324 },
  ]);
  assert.deepEqual(h.requests.find((r) => r.url.includes("minimax.cn")),
    { url: "https://www.minimax.cn/v1/token_plan/remains", headers: ["Authorization: Bearer FAKE-MM-KEY", "Content-Type: application/json"] });
  // 凭据只走请求头，绝不进响应或落盘快照。
  assert.doesNotMatch(JSON.stringify(data), /FAKE-MM-KEY/);
  assert.doesNotMatch(await readFile(join(f.home, "usage-lite", "quotas.json"), "utf8"), /FAKE-MM-KEY/);
});

test("removing MiniMax hides cached quotas immediately and skips subsequent queries", async (t) => {
  const f = await fixture(t);
  const glm = "refs:\n  ZAI_CODING_CN_API_KEY: FAKE-GLM-KEY\n";
  const both = `${glm}  MINIMAX_CN_API_KEY: FAKE-MM-KEY\n`;
  await writeFile(f.livePath, both, { mode: 0o600 });
  const h = host(t, f, { quotaRequest: async (url) => url.includes("minimax.cn") ? minimaxReply() : quotaReply() });
  const miniMax = (data) => data.providers.find((p) => p.id === "minimax-cn");
  assert.equal(miniMax(await refresh(h, "minimax-cn")).status, "ok");

  await writeFile(f.livePath, glm);
  assert.equal(miniMax(await h.get()), undefined);
  assert.equal(miniMax(await host(t, f).get()), undefined);
  const refreshed = await refresh(h, "zai-coding-cn");
  assert.equal(miniMax(refreshed), undefined);
  assert.ok(refreshed.providers.some((p) => p.id === "zai-coding-cn"));
  assert.equal(h.requests.filter((r) => r.url.includes("minimax.cn")).length, 1);
  assert.doesNotMatch(await readFile(join(f.home, "usage-lite", "quotas.json"), "utf8"), /minimax-cn/);

  await writeFile(f.livePath, both);
  assert.equal(miniMax(await h.get()).status, "pending");
});

test("configured MiniMax surfaces API or transport errors", async (t) => {
  const f = await fixture(t);
  await writeFile(f.livePath, "refs:\n  MINIMAX_CN_API_KEY: FAKE-MM-KEY\n", { mode: 0o600 });
  const rejected = host(t, f, { quotaRequest: async (url) => url.includes("minimax.cn")
    ? { status: 200, timedOut: false, text: JSON.stringify({ base_resp: { status_code: 1004, status_msg: "login fail" } }) } : quotaReply() });
  let mm = (await refresh(rejected, "minimax-cn")).providers.find((p) => p.id === "minimax-cn");
  assert.deepEqual([mm.status, mm.error], ["error", "MiniMax 接口：login fail"]);

  const timedOut = host(t, f, { quotaRequest: async (url) => url.includes("minimax.cn") ? { status: 0, text: "", timedOut: true } : quotaReply() });
  mm = (await refresh(timedOut, "minimax-cn")).providers.find((p) => p.id === "minimax-cn");
  assert.deepEqual([mm.status, mm.error], ["error", "网络不通：请求超时（12s）"]);
  // 上一次成功缓存（rejected 之前没有成功）→ 这里仍不应把错误覆盖成 ok。
  assert.equal(mm.status, "error");
});
