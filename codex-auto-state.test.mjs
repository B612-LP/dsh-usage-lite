import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createCodexAutoStore } from "./codex-auto-state.mjs";

const alpha = { id: "openai-codex:fixture-alpha", tag: "a".repeat(64), plan: "plus" };
const beta = { id: "openai-codex:fixture-beta", tag: "b".repeat(64), plan: "prolite" };
const off = { version: 1, revision: null, mode: "off", roster: [], lastSwitch: null };
const on = { mode: "on", roster: [alpha, beta], lastSwitch: null };
const conflict = { code: "CODEX_AUTO_STATE_CONFLICT" };
const invalid = { code: "CODEX_AUTO_STATE_INVALID" };
const unsafe = { code: "CODEX_AUTO_STATE_UNSAFE" };

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-auto-test-"));
  // This verified, exclusively created fixture directory is the only recursive cleanup target.
  assert.equal(dirname(root), tmpdir().replace(/\/$/, ""));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  if (options.createDir) mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, "codex-auto.json");
  return { root, dir, path, store: createCodexAutoStore(path) };
}

function replace(path, contents) {
  writeFileSync(path, contents, { mode: 0o600 });
}

test("missing file starts off without creating it; writes persist only state at 0600", (t) => {
  const { path, dir, store } = fixture(t);
  const old = store.read();
  assert.deepEqual(old, off);
  old.roster.push(alpha);
  assert.deepEqual(store.read(), off);
  assert.throws(() => lstatSync(dir), { code: "ENOENT" });

  const stored = store.write(old, on);
  assert.equal(stored.version, 1);
  assert.match(stored.revision, /^[0-9a-f-]{36}$/);
  assert.deepEqual(stored, { ...on, version: 1, revision: stored.revision });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), stored);
  assert.deepEqual(createCodexAutoStore(path).read(), stored);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.equal(lstatSync(dir).mode & 0o077, 0);
  assert.deepEqual(readdirSync(dir), ["codex-auto.json"]);
});

test("stale revisions cannot overwrite state; each successful write rotates the revision", (t) => {
  const { path, store } = fixture(t);
  const secondStore = createCodexAutoStore(path);
  const initial = secondStore.read();
  const onSnapshot = store.write(initial, on);
  assert.throws(() => secondStore.write(initial, off), conflict);
  assert.equal(secondStore.read().mode, "on");

  const lastSwitch = { from: "测试甲", to: "fixture-beta", at: 1_700_000_000_000 };
  const paused = secondStore.write({ revision: onSnapshot.revision }, { ...onSnapshot, mode: "paused", lastSwitch });
  assert.notEqual(paused.revision, onSnapshot.revision);
  assert.deepEqual(paused.lastSwitch, lastSwitch);
  assert.throws(() => store.write(onSnapshot, on), conflict);

  const disabled = store.write(paused, { ...paused, mode: "off" });
  assert.equal(disabled.mode, "off");
  assert.deepEqual(disabled.roster, [alpha, beta]);
  assert.deepEqual(disabled.lastSwitch, lastSwitch);
  disabled.lastSwitch.from = "changed in memory";
  disabled.roster.pop();
  assert.deepEqual(store.read().lastSwitch, lastSwitch);
  assert.equal(store.read().roster.length, 2);
  const repeated = store.write(disabled, store.read());
  assert.notEqual(repeated.revision, disabled.revision);
});

test("replacement leaves readers of the old file descriptor with a complete prior snapshot", (t) => {
  const { path, store } = fixture(t);
  const first = store.write(off, on);
  const fd = openSync(path, "r");
  try {
    const second = store.write(first, { ...first, mode: "paused" });
    assert.deepEqual(store.read(), second);
    assert.deepEqual(JSON.parse(readFileSync(fd, "utf8")), first);
  } finally { closeSync(fd); }
});

test("rejects invalid modes, schemas, identity bindings and switch receipts without writing", (t) => {
  const { dir, store } = fixture(t);
  const rosterOverCap = Array.from({ length: 21 }, (_, i) => ({ id: `openai-codex:fixture-${i}`, tag: i.toString(16).padStart(64, "0"), plan: "plus" }));
  for (const draft of [
    { ...on, mode: "automatic" }, { ...on, lastSwitch: undefined }, { ...on, credentials: "fixture-secret" },
    { ...on, version: 2, revision: null }, { ...on, version: 1, revision: "invalid-revision" },
    { ...on, roster: [alpha] }, { ...on, mode: "paused", roster: [] },
    { ...on, roster: [{ ...alpha, plan: "prolite" }, beta] }, { ...on, roster: [{ ...alpha, plan: "Plus" }, beta] },
    { ...on, roster: [{ ...alpha, plan: "pro" }, beta] }, { ...on, roster: rosterOverCap },
    { ...on, roster: [alpha, { ...beta, id: alpha.id }] }, { ...on, roster: [alpha, { ...beta, tag: alpha.tag }] },
    { ...on, roster: [{ ...alpha, accountId: "fixture-secret" }, beta] },
    { ...on, roster: [{ ...alpha, access: "fixture-secret" }, beta] },
    { ...on, roster: [{ ...alpha, tier: "fixture-tier" }, beta] },
    { ...on, roster: [{ ...alpha, tag: "raw-account-id" }, beta] },
    { ...on, roster: [{ ...alpha, tag: alpha.tag.toUpperCase() }, beta] },
    { ...on, roster: [{ ...alpha, id: "other:fixture-alpha" }, beta] },
    { ...on, roster: [{ ...alpha, id: "openai-codex:" }, beta] },
    { ...on, roster: [{ ...alpha, id: `openai-codex:${"a".repeat(500)}` }, beta] },
    { ...on, roster: [{ ...alpha, id: "openai-codex:../fixture" }, beta] },
    { ...on, roster: [{ ...alpha, id: "openai-codex:00000000-0000-0000-0000-000000000000" }, beta] },
    ...[
      { from: "", to: "fixture-beta", at: 0 }, { from: "fixture-alpha\n", to: "fixture-beta", at: 0 },
      { from: "a".repeat(513), to: "fixture-beta", at: 0 }, { from: "fixture-alpha", to: "fixture-beta", at: -1 },
      { from: "fixture-alpha", to: "fixture-beta", at: 1.5 }, { from: "fixture-alpha", to: "fixture-beta", at: NaN },
      { from: "fixture-alpha", to: "fixture-beta", at: 1, refreshToken: "fixture-secret" },
    ].map((lastSwitch) => ({ ...on, lastSwitch })),
  ]) {
    assert.throws(() => store.write(off, draft), (error) => error.code === invalid.code && !error.message.includes("fixture-secret"));
  }
  assert.throws(() => store.write({}, on), invalid);
  assert.deepEqual(store.read(), off);
  assert.throws(() => lstatSync(dir), { code: "ENOENT" });

  const maxId = `openai-codex:${"a".repeat(499)}`;
  const saved = store.write(off, { ...off, roster: [{ ...alpha, id: maxId }], lastSwitch: { from: "汉".repeat(512), to: "fixture-beta", at: 0 } });
  assert.equal(saved.roster[0].id.length, 512);
  assert.deepEqual(store.read(), saved);
});

test("existing malformed and unsupported files fail closed instead of reverting to off", (t) => {
  const { path, dir, store } = fixture(t, { createDir: true });
  const saved = store.write(off, on);
  for (const contents of [
    "secret-fixture-not-json", Buffer.from([0xff, 0xfe]), JSON.stringify(off),
    JSON.stringify({ ...saved, version: 2 }), JSON.stringify({ ...saved, mode: "unknown" }),
    JSON.stringify({ ...saved, roster: [alpha, alpha] }), JSON.stringify({ ...saved, accountId: "secret-fixture" }),
  ]) {
    replace(path, contents);
    assert.throws(store.read, (error) => error.code === invalid.code && !error.message.includes("secret-fixture"));
    assert.throws(() => store.write(saved, off), invalid);
    assert.deepEqual(readFileSync(path), Buffer.from(contents));
    assert.deepEqual(readdirSync(dir), ["codex-auto.json"]);
  }
});

test("rejects oversized, broadly accessible, non-regular and multiply linked state files", (t) => {
  const { root, dir, path, store } = fixture(t, { createDir: true });
  replace(path, Buffer.alloc(128 * 1024 + 1, 32));
  assert.throws(store.read, unsafe);
  assert.throws(() => store.write(off, on), unsafe);
  unlinkSync(path);

  const saved = store.write(off, on);
  chmodSync(path, 0o644);
  assert.throws(store.read, unsafe);
  assert.throws(() => store.write(saved, off), unsafe);
  chmodSync(path, 0o600);
  const otherPath = join(root, "another-name.json");
  linkSync(path, otherPath);
  assert.throws(store.read, unsafe);
  unlinkSync(path);
  symlinkSync(otherPath, path);
  assert.throws(store.read, unsafe);
  assert.throws(() => store.write(off, on), unsafe);
  assert.deepEqual(JSON.parse(readFileSync(otherPath, "utf8")), saved);
  unlinkSync(path);
  symlinkSync(join(root, "absent.json"), path);
  assert.throws(store.read, unsafe);
  unlinkSync(path);
  mkdirSync(path);
  assert.throws(store.read, unsafe);
  assert.deepEqual(readdirSync(dir), ["codex-auto.json"]);
});

test("rejects a FIFO without blocking and refuses a symlinked state directory", (t) => {
  const { root, dir, path, store } = fixture(t);
  const real = join(root, "real");
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, dir);
  assert.throws(store.read, unsafe);
  assert.throws(() => store.write(off, on), unsafe);
  assert.deepEqual(readdirSync(real), []);
  unlinkSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  const result = spawnSync("mkfifo", [path]);
  if (result.error?.code === "ENOENT") return;
  assert.equal(result.status, 0);
  assert.throws(store.read, unsafe);
  assert.throws(() => store.write(off, on), unsafe);
});
