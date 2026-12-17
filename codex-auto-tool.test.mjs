import test from "node:test";
import assert from "node:assert/strict";
import { createCodexAutoTool, registerCodexAutoTool } from "./codex-auto-tool.mjs";

const snapshot = () => ({ autoSwitch: { supported: true, mode: "paused", status: "已暂停", accountIds: ["openai-codex:no-3"], revision: "rev-1", rosterTag: "tag-1" }, providers: [{ id: "openai-codex:no-3", providerId: "openai-codex", account: { active: true, switchable: true, label: "no-3" } }] });

test("status emits only public fields and never mutates", async () => {
  const s = snapshot(); s.privateSecret = "secret"; s.autoSwitch.rosterTag = "private-tag";
  const tool = createCodexAutoTool({ getView: async () => s, configure: () => assert.fail("must not configure") });
  const result = await tool.execute({ action: "status" });
  assert.deepEqual(result, { supported: true, mode: "paused", status: "已暂停", capacity: 60, members: ["no-3"], current: "no-3" });
  assert.doesNotMatch(JSON.stringify(result), /secret|private-tag/);
});

test("status hides raw account identity when active snapshot is missing", async () => {
  const s = snapshot();
  s.providers = [{ id: "openai-codex:private-account-id", providerId: "openai-codex", account: { label: "当前账号", active: true, switchable: false } }];
  const tool = createCodexAutoTool({ getView: async () => s, configure: () => assert.fail("must not configure") });
  const result = await tool.execute({ action: "status" });
  assert.equal(result.current, null);
  assert.doesNotMatch(JSON.stringify(result), /private-account-id/);
});

test("enroll passes current roster tag and revision to shared operation", async () => {
  const s = snapshot(); let body;
  const tool = createCodexAutoTool({ getView: async () => s, configure: async (b) => { body = b; return s; } });
  await tool.execute({ action: "enroll", alias: "no-4" });
  assert.deepEqual(body, { operation: "enroll", accountId: "openai-codex:no-4", expectedRevision: "rev-1", rosterTag: "tag-1" });
});

test("remove passes revision without promising to switch account", async () => {
  const s = snapshot(); let body;
  const tool = createCodexAutoTool({ getView: async () => s, configure: async (b) => { body = b; return s; } });
  await tool.execute({ action: "remove", alias: "no-3" });
  assert.deepEqual(body, { operation: "remove", accountId: "openai-codex:no-3", expectedRevision: "rev-1" });
});

test("rejects malformed input and unavailable host before mutation", async () => {
  const s = snapshot(); let writes = 0;
  const tool = createCodexAutoTool({ getView: async () => s, configure: async () => { writes++; } });
  for (const args of [{ action: "enroll", alias: "../x" }, { action: "remove" }, { action: "status", alias: "x" }, { action: "off" }, { action: "enroll", alias: "x", extra: true }]) {
    await assert.rejects(() => tool.execute(args), /参数无效/);
  }
  s.autoSwitch.supported = false;
  await assert.rejects(() => tool.execute({ action: "enroll", alias: "no-4" }), /不支持/);
  assert.equal(writes, 0);
});

test("conflict propagates without retry; register returns disposer", async () => {
  let calls = 0; let registered;
  const operations = { getView: async () => snapshot(), configure: async () => { calls++; throw new Error("名单已变化"); } };
  const dispose = () => {};
  const result = registerCodexAutoTool({ get: () => ({ register: (definition) => { registered = definition; return dispose; } }) }, operations);
  assert.equal(result, dispose);
  await assert.rejects(() => registered.execute({ action: "enroll", alias: "no-4" }), /名单已变化/);
  assert.equal(calls, 1);
  assert.equal(registerCodexAutoTool({ get: () => undefined }, operations), undefined);
});
