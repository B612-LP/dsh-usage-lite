import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createCodexAutoLogger } from "./codex-auto-log.mjs";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-auto-log-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "auto.jsonl") };
}
async function entries(file) {
  return (await fs.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("strict field, value and nested whitelists prevent leaking arbitrary data", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  assert.equal(await logger.log({ type: "quota", account: "abcdef123456", status: "ok", plan: "plus",
    complete: true, allowed: false, limitReached: null,
    windows: [{ windowSeconds: 18000, usedPercent: 23.4, secret: "token-123" },
      { windowSeconds: 0, usedPercent: 3 }, { windowSeconds: 99, usedPercent: 101 }],
    reason: "person@example.org", phase: "bearer-token", error: new Error("password"),
    email: "person@example.org", token: "token-123", message: "secret" }), true);
  assert.equal(await logger.log({ type: "not-an-event", token: "token-123" }), false);
  assert.equal(await logger.log({ type: "error", account: "person@example.org", category: "unexpected", outcome: "token-123" }), true);
  assert.equal(await logger.log(Object.defineProperty({}, "type", { get() { throw new Error("token-123"); } })), false);
  await logger.flush();
  const raw = await fs.readFile(file, "utf8");
  assert.doesNotMatch(raw, /person@example|token-123|password|secret/);
  const [quota, error] = await entries(file);
  assert.match(quota.at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual({ ...quota, at: undefined }, { at: undefined, type: "quota", account: "abcdef123456", status: "ok", plan: "plus", complete: true, allowed: false, limitReached: null, windows: [{ windowSeconds: 18000, usedPercent: 23.4 }] });
  assert.deepEqual(Object.keys(error).sort(), ["at", "category", "type"]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
});

test("handoff retries log bounded elapsed times, not raw failure data", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  for (const waitMs of [1003, -1, 10_001, 'secret']) {
    await logger.log({ type: 'handoff-retry', waitMs, message: 'secret' });
  }
  const records = await entries(file);
  assert.deepEqual(records.map(r => r.waitMs), [1003, undefined, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(records), /secret/);
});

test("ranking diagnostics retain only bounded values and fixed fallback reasons", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  assert.equal(await logger.log({ type: "switch-attempt", account: "abcdef123456", intent: "threshold",
    weeklyRemaining: 80, resetInSeconds: 172800, score: 40, fallbackReason: null, email: "person@example.org" }), true);
  assert.equal(await logger.log({ type: "switch-attempt", weeklyRemaining: 70, resetInSeconds: null,
    score: null, fallbackReason: "missing-reset", raw: "secret-token" }), true);
  assert.equal(await logger.log({ type: "switch-attempt", weeklyRemaining: "secret-token", resetInSeconds: 605101,
    score: Infinity, fallbackReason: "person@example.org" }), true);
  assert.equal(await logger.log({ type: "quota", weeklyRemaining: 42, resetInSeconds: 1, score: 1, fallbackReason: "missing-reset" }), true);
  const [scored, fallback, invalid, wrongType] = await entries(file);
  assert.deepEqual({ ...scored, at: undefined }, { at: undefined, type: "switch-attempt", account: "abcdef123456", intent: "threshold",
    weeklyRemaining: 80, resetInSeconds: 172800, score: 40, fallbackReason: null });
  assert.equal(fallback.weeklyRemaining, 70);
  assert.equal(fallback.resetInSeconds, null);
  assert.equal(fallback.score, null);
  assert.equal(fallback.fallbackReason, "missing-reset");
  for (const entry of [invalid, wrongType]) for (const key of ["weeklyRemaining", "resetInSeconds", "score", "fallbackReason"]) assert.equal(Object.hasOwn(entry, key), false);
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /secret-token|person@example/);
});

test("schedule logging accepts only a bounded timestamp and reason enum", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  assert.equal(await logger.log({ type: "schedule", account: "abcdef123456", nextAt: 1800000000000, reason: "candidate-wait", token: "secret" }), true);
  assert.equal(await logger.log({ type: "schedule", nextAt: "secret", reason: "secret" }), true);
  assert.equal(await logger.log({ type: "schedule", nextAt: 1800000000000, reason: "rate-limit-server" }), true);
  const [planned, invalid, limited] = await entries(file);
  assert.equal(planned.nextAt, 1800000000000);
  assert.equal(planned.reason, "candidate-wait");
  assert.equal(Object.hasOwn(invalid, "nextAt"), false);
  assert.equal(Object.hasOwn(invalid, "reason"), false);
  assert.equal(limited.reason, "rate-limit-server");
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /secret/);
});

test("weekly and exhausted decisions retain only allowlisted diagnostic fields", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  await logger.log({ type: "switch-attempt", intent: "weekly", token: "secret" });
  await logger.log({ type: "switch-attempt", intent: "exhausted" });
  await logger.log({ type: "candidate-excluded", reason: "weekly-threshold" });
  await logger.log({ type: "candidate-excluded", reason: "weekly-requires-plus" });
  await logger.log({ type: "schedule", reason: "no-target-wait" });
  const records = await entries(file);
  assert.deepEqual(records.map((r) => r.intent ?? r.reason), ["weekly", "exhausted", "weekly-threshold", "weekly-requires-plus", "no-target-wait"]);
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /secret/);
});

test("401 diagnostics retain only their explicit enum values", async (t) => {
  const { file } = await fixture(t);
  const logger = createCodexAutoLogger({ path: file });
  assert.equal(await logger.log({ type: "quota", status: "unauthorized", error: "secret" }), true);
  assert.equal(await logger.log({ type: "candidate-excluded", reason: "quota-unauthorized" }), true);
  const [quota, candidate] = await entries(file);
  assert.equal(quota.status, "unauthorized");
  assert.equal(candidate.reason, "quota-unauthorized");
  assert.equal(Object.hasOwn(quota, "error"), false);
});

test("rotation is bounded and concurrent logger instances preserve JSONL integrity", async (t) => {
  const { file } = await fixture(t);
  const loggers = Array.from({ length: 3 }, () => createCodexAutoLogger({ path: file, maxBytes: 512, backups: 3 }));
  const results = await Promise.all(Array.from({ length: 80 }, (_, i) => loggers[i % 3].log({ type: "check-end", account: i.toString(16).padStart(12, "0") })));
  assert.ok(results.every(Boolean));
  const seen = new Set();
  let lines = 0;
  for (const suffix of ["", ".1", ".2", ".3"]) {
    const name = file + suffix;
    assert.ok((await fs.stat(name)).size <= 512);
    for (const entry of await entries(name)) { assert.equal(entry.type, "check-end"); assert.ok(!seen.has(entry.account)); seen.add(entry.account); lines++; }
  }
  assert.ok(lines > 4 && lines < 80);
  await assert.rejects(fs.stat(`${file}.4`), { code: "ENOENT" });
});

test("separate processes serialize rotation and writes", async (t) => {
  const { file } = await fixture(t);
  const moduleUrl = new URL("./codex-auto-log.mjs", import.meta.url).href;
  const source = `import { createCodexAutoLogger } from ${JSON.stringify(moduleUrl)};\nconst l = createCodexAutoLogger({path: process.argv[1], maxBytes: 2048, backups: 3});\nconst p = Number(process.argv[2]); const r = await Promise.all(Array.from({length: 15}, (_, i) => l.log({type: 'quota', account: (p * 100 + i).toString(16).padStart(12, '0')}))); if (!r.every(Boolean)) process.exitCode = 1;`;
  const child = (i) => new Promise((done, reject) => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", source, file, String(i)], { stdio: "ignore" });
    proc.on("error", reject); proc.on("exit", (code) => code === 0 ? done() : reject(new Error(`child exit ${code}`)));
  });
  await Promise.all([child(1), child(2), child(3)]);
  const all = [];
  for (const suffix of ["", ".1", ".2", ".3"]) {
    try { const stat = await fs.stat(file + suffix); assert.ok(stat.size <= 2048); all.push(...await entries(file + suffix)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  assert.equal(all.length, 45);
  assert.equal(new Set(all.map((e) => e.account)).size, 45);
});

test("unsafe storage, held locks and invalid configuration fail closed without throwing", async (t) => {
  const { dir, file } = await fixture(t);
  const target = path.join(dir, "target");
  await fs.writeFile(target, "do not modify", { mode: 0o600 });
  await fs.symlink(target, file);
  assert.equal(await createCodexAutoLogger({ path: file }).log({ type: "check-start" }), false);
  assert.equal(await fs.readFile(target, "utf8"), "do not modify");
  await fs.unlink(file);
  await fs.writeFile(file, "existing", { mode: 0o644 });
  await fs.chmod(file, 0o644);
  assert.equal(await createCodexAutoLogger({ path: file }).log({ type: "check-start" }), false);
  assert.equal(await fs.readFile(file, "utf8"), "existing");
  await fs.unlink(file);
  await fs.writeFile(`${file}.lock`, "", { mode: 0o600 });
  assert.equal(await createCodexAutoLogger({ path: file }).log({ type: "check-start" }), false);
  assert.equal(await createCodexAutoLogger({ path: file, maxBytes: 1 }).log({ type: "check-start" }), false);
  assert.equal(await createCodexAutoLogger(null).log({ type: "check-start" }), false);
});

test("oversized existing files fail closed rather than entering rotation", async (t) => {
  const { file } = await fixture(t);
  await fs.writeFile(file, "x".repeat(513), { mode: 0o600 });
  const logger = createCodexAutoLogger({ path: file, maxBytes: 512 });
  assert.equal(await logger.log({ type: "check-start" }), false);
  assert.equal((await fs.stat(file)).size, 513);
  await assert.rejects(fs.stat(`${file}.1`), { code: "ENOENT" });
});

test("unsafe backup causes rotation to fail without modifying existing file", async (t) => {
  const { dir, file } = await fixture(t);
  const target = path.join(dir, "target");
  await fs.writeFile(target, "safe", { mode: 0o600 });
  await fs.writeFile(file, "x".repeat(500), { mode: 0o600 });
  await fs.symlink(target, `${file}.1`);
  const logger = createCodexAutoLogger({ path: file, maxBytes: 512 });
  assert.equal(await logger.log({ type: "check-start" }), false);
  assert.equal(await fs.readFile(file, "utf8"), "x".repeat(500));
  assert.equal(await fs.readFile(target, "utf8"), "safe");
});
