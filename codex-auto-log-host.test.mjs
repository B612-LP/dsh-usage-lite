import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { accountTag } from "./codex-renewal.mjs";
import { fixture, grant, host } from "./host-fixture.test-helpers.mjs";

test("host writes a private, sanitized diagnostic record for a live automatic quota check", async (t) => {
  const f = await fixture(t);
  const a = grant("test-account-a");
  const b = grant("test-account-b");
  await f.current(a);
  await f.snapshot("private-alpha@example.test", a);
  await f.snapshot("private-beta@example.test", b);
  let tick;
  const h = host(t, f, {
    agentDefaultModel: { currentSelection: () => ({ provider: "openai-codex", model: "gpt-test" }) },
    agents: { list: () => [] },
    scheduleCodexAutoTick(callback) { tick = callback; return () => {}; },
    async quotaRequest() {
      return { status: 200, timedOut: false, text: JSON.stringify({ plan_type: "plus", rate_limit: {
        allowed: true, limit_reached: false,
        primary_window: { used_percent: 25, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 14, limit_window_seconds: 604800 },
      } }) };
    },
  });
  const snapshot = await h.get();
  const selection = snapshot.providers.filter((p) => p.account?.switchable).map((p) => p.id);
  assert.equal(selection.length, 2);
  const configured = await h.request("/usage-lite/accounts/auto-switch", {
    method: "POST", headers: { "x-usage-lite-action": "auto-switch" },
    body: { operation: "enable", accountIds: selection, rosterTag: snapshot.autoSwitch.rosterTag },
  });
  assert.equal(configured.status, 200);
  assert.equal(typeof tick, "function");
  await tick();
  const path = join(f.home, "usage-lite", "diagnostics", "codex-auto.log.jsonl");
  let text = "";
  for (let attempt = 0; attempt < 100; attempt++) {
    text = await readFile(path, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    if (text.includes('"check-end"')) break;
    await delay(10);
  }
  const events = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.type === "check-start"));
  assert.ok(events.some((event) => event.type === "check-end"));
  assert.ok(text.includes(accountTag(a.accountId).slice(0, 12)));
  for (const secret of [a.access, a.refresh, b.access, b.refresh, a.accountId, b.accountId, "private-alpha@example.test", "private-beta@example.test"]) {
    assert.equal(text.includes(secret), false, "the diagnostic log must not include identifying or credential input");
  }
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.equal(f.store.writes, 0);
});
