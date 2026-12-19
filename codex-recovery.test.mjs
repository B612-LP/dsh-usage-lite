import test from "node:test";
import assert from "node:assert/strict";
import { registerCodexRecovery } from "./codex-recovery.mjs";
import { accountTag, CODEX_KEY } from "./codex-renewal.mjs";

const explicit = { message: "Codex error: usage_limit_reached", code: "QUOTA" };
const friendly = { status: 429, message: "You have hit your ChatGPT usage limit (plus plan). Try again in ~10 min.", code: "RATE_LIMIT" };
function setup(recover = async () => true) {
  const handlers = new Map(), calls = [];
  let id = "source", reads = 0;
  const dispose = registerCodexRecovery({
    on(name, fn, { prepend }) {
      assert.ok(prepend);
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    get(name) {
      assert.equal(name, "credentials");
      return { async readRecord(key) {
        assert.equal(key, CODEX_KEY);
        reads++;
        if (!id) throw Error("no grant");
        return { kind: "grant", payload: { type: "oauth", accountId: id } };
      } };
    },
  }, { fingerprint: (grant) => `fixture:${grant.accountId}`, recover(args) { calls.push(args); return recover(args); } });
  const stream = handlers.get("llm/stream"), error = handlers.get("agent/request-error");
  async function fail(failure = explicit, { provider = "openai-codex", signal = new AbortController().signal,
    agent = { session: { id: "session" } }, kind = "error", step = 1, turn = 1, prefix = [] } = {}) {
    const options = Object.freeze({ provider, signal, sessionId: agent.session?.id ?? agent.id, model: "codex-test" });
    const chunk = Object.freeze({ type: "finish", reason: { kind, failure } });
    const result = [];
    for await (const item of stream(options, () => [...prefix, chunk])) result.push(item);
    assert.deepEqual(result, [...prefix, chunk]);
    return (change = {}) => error({ agent, turn, step, provider, signal, failure: structuredClone(failure), ...change }, async () => "default");
  }
  return { calls, dispose, fail, handlers, get reads() { return reads; }, change(value) { id = value; } };
}

test("bind cloned failures to the initiating account across simultaneous turns and late errors", async () => {
  const h = setup();
  const first = await h.fail();
  h.change("second");
  const second = await h.fail(friendly);
  assert.deepEqual(await second(), { kind: "retry" });
  assert.equal(await first({ agent: { session: { id: "other" } } }), "default");
  assert.equal(await first({ failure: friendly }), "default");
  assert.equal(await first({ signal: new AbortController().signal }), "default");
  assert.deepEqual(await first(), { kind: "retry" });
  assert.equal(await first(), "default");
  assert.deepEqual(h.calls.map(({ sourceTag, confirmed, model }) => [sourceTag, confirmed, model]), [
    [accountTag("second"), false, "codex-test"], [accountTag("source"), true, "codex-test"],
  ]);
  h.dispose();
  assert.equal(h.handlers.size, 0);
});

test("generic rate limits, network failures, other providers and aborts pass through unchanged", async () => {
  const h = setup();
  assert.equal(await (await h.fail(explicit, { provider: "other" }))(), "default");
  assert.equal(h.reads, 0);
  for (const failure of [
    { code: "NETWORK", message: "timeout" }, { code: "RATE_LIMIT", status: 429, message: "Slow down" },
    { ...friendly, status: 401 }, { ...explicit, status: 503 }, { code: "QUOTA", message: "billing" },
    { code: "RATE_LIMIT", message: "rate_limit_exceeded" },
  ]) assert.equal(await (await h.fail(failure))(), "default");
  assert.equal(await (await h.fail(explicit, { signal: AbortSignal.abort() }))(), "default");
  assert.equal(await (await h.fail(explicit, { kind: "aborted" }))(), "default");
  h.change(null);
  assert.equal(await (await h.fail())(), "default");
  assert.equal(h.calls.length, 0);
});

test("one recovery per agent step, preserving downstream error handling on rejection", async () => {
  const h = setup(async ({ confirmed }) => { if (!confirmed) throw Error(); return true; });
  const context = { agent: { session: { id: "a" } }, signal: new AbortController().signal };
  assert.deepEqual(await (await h.fail(explicit, context))(), { kind: "retry" });
  assert.equal(await (await h.fail(explicit, context))(), "default");
  assert.equal(await (await h.fail({ code: "PI_AI_ERROR", message: "Codex error: You have reached your usage limit." }, { ...context, step: 2 }))(), "default");
  assert.deepEqual(await (await h.fail({ status: 429, message: '{"error":{"type":"usage_limit_reached"}}' }, { ...context, turn: 2 }))(), { kind: "retry" });
  assert.deepEqual(h.calls.map((call) => call.confirmed), [true, false, true]);
});

test("short Retry-After never buys an extra retry after a handoff or for a new peer", async () => {
  const h = setup(async ({ confirmed }) => confirmed);
  const context = { agent: { id: "first" }, signal: new AbortController().signal };
  const limit = { ...friendly, message: "You have hit your ChatGPT usage limit.", providerRetryAfterMs: 1000 };
  const retryPolicy = { mode: "normal", maxRetries: 20, retryableCodes: ["RATE_LIMIT"], maxDelayMs: 60_000 };
  assert.deepEqual(await (await h.fail(explicit, context))(), { kind: "retry" });
  h.change("target");
  for (let i = 0; i < 4; i++) assert.equal(await (await h.fail(limit, context))({ retryPolicy }), "default");
  const peer = { agent: { id: "peer" } };
  assert.equal(await (await h.fail(limit, peer))({ retryPolicy }), "default");
  assert.equal(await (await h.fail(limit, peer))({ retryPolicy }), "default");
  assert.deepEqual(h.calls.map(({ sourceFingerprint, confirmed }) => [sourceFingerprint, confirmed]), [
    ["fixture:source", true], ["fixture:target", false],
  ]);
});

const invalidated = { code: "AUTH", status: 401, message: "Encountered invalidated oauth token for user, failing request" };
const generic = { code: "AUTH", status: 401, message: "Invalid API key" };

test("bind auth evidence to the initiating grant, distinguish generic 401 and share the per-step quota budget", async () => {
  const h = setup();
  const context = { agent: { id: "session" }, signal: new AbortController().signal };
  const error = await h.fail(invalidated, context);
  h.change("second");
  assert.deepEqual(await error(), { kind: "retry" });
  assert.equal(await (await h.fail(explicit, context))(), "default");
  assert.deepEqual(await (await h.fail(generic, { ...context, step: 2 }))(), { kind: "retry" });
  assert.equal(await (await h.fail(invalidated, context))(), "default");
  assert.deepEqual(h.calls.map(({ reason, confirmed, sourceFingerprint }) => [reason, confirmed, sourceFingerprint]), [
    ["auth", true, "fixture:source"], ["auth", false, "fixture:second"],
  ]);
  assert.equal(JSON.stringify(h.calls).includes(invalidated.message), false);
});

test("auth recovery rejects conflicting statuses, evidence substitutions, and partially emitted work", async () => {
  const h = setup();
  for (const status of [403, 429, 503]) assert.equal(await (await h.fail({ ...invalidated, status }))(), "default");
  assert.equal(await (await h.fail({ ...generic, status: undefined }))(), "default");
  assert.equal(await (await h.fail(generic))({ failure: invalidated }), "default");
  for (const chunk of [
    { type: "block-start", blockType: "tool-call" }, { type: "tool-call-delta", argumentsDelta: "{}" },
    { type: "block-end", block: { type: "tool-call" } }, { type: "text-delta", text: "already delivered" },
  ]) assert.equal(await (await h.fail(invalidated, { prefix: [chunk] }))(), "default");
  assert.equal(h.calls.length, 0);
  for (const message of ["Codex error: token_expired", "The access token has been revoked", '{"error":{"code":"token_invalidated"}}']) {
    assert.deepEqual(await (await h.fail({ ...invalidated, message }))(), { kind: "retry" });
  }
  assert.ok(h.calls.every(({ reason, confirmed }) => reason === "auth" && confirmed));
});
