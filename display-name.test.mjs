import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverCodexAccounts } from "./index.mjs";
import { accountTag } from "./codex-renewal.mjs";
import { fixture, grant, host, quotaReply } from "./host-fixture.test-helpers.mjs";

const tag = (id) => createHash("sha256").update(id, "utf8").digest("hex");
async function put(f, id, name, updates = {}) {
  const dir = join(f.home, "codex-account-aliases");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${tag(id)}.json`);
  await writeFile(path, JSON.stringify({ version: 1, accountTag: tag(id), displayName: name, ...updates }), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
const card = (result, label) => result.providers.find((entry) => entry.account?.label === label);

test("identity-bound aliases update cached views without changing IDs or switching targets", async (t) => {
  const f = await fixture(t);
  await f.current(grant("secret-account-a"));
  await f.snapshot("alpha", grant("secret-account-a"));
  await f.snapshot("beta", grant("secret-account-b"));
  await put(f, "secret-account-a", "共享名字");
  await put(f, "secret-account-b", "共享名字");
  const h = host(t, f, { quotaRequest: async () => quotaReply() });
  let result = await h.get(true);
  assert.equal(card(result, "alpha").account.displayName, "共享名字");
  assert.equal(card(result, "beta").account.displayName, "共享名字");
  assert.equal(card(result, "beta").id, "openai-codex:beta");
  assert.doesNotMatch(JSON.stringify(result), /secret-account-[ab]|FAKE-REFRESH/);
  await put(f, "secret-account-b", "新名字");
  result = await h.get();
  assert.equal(card(result, "beta").account.displayName, "新名字");
  const switched = await h.request("/usage-lite/accounts/switch", { method: "POST", headers: { "x-usage-lite-action": "switch-account" }, body: {
    id: "openai-codex:beta", expectedActiveId: "openai-codex:alpha", expectedActiveAccountTag: accountTag("secret-account-a"), confirmed: true,
  } });
  assert.equal(switched.status, 200);
  assert.equal((await f.store.read()).payload.accountId, "secret-account-b");
  assert.equal(card(switched, "beta").account.label, "beta");
  assert.equal(card(switched, "beta").account.displayName, "新名字");
  await put(f, "secret-account-b", null);
  assert.equal(card(await h.get(), "beta").account.displayName, undefined);
  await put(f, "secret-account-b", "旧账号名称");
  await f.snapshot("beta", grant("secret-account-c"));
  assert.equal(card(await h.get(), "beta").account.displayName, undefined, "reusing a snapshot name must not reuse its old identity's alias");
  await put(f, "secret-account-c", "新账号名称");
  assert.equal(card(await h.get(), "beta").account.displayName, "新账号名称");
});

test("display name validation is Unicode-aware and rejects unsafe data", async (t) => {
  const f = await fixture(t);
  await f.snapshot("alpha", grant("a"));
  const accepted = ["中 文", "😀".repeat(64), "x".repeat(80), "é".repeat(80)];
  const rejected = ["", " ", " name", "name\u00a0", "a\n", "a\u007f", "a\u0085", "a\u061c", "a\u200e", "a\u200f", "a\u202a", "a\u202e", "a\u2066", "a\u2069", "x".repeat(81), "😀".repeat(65), null, 5];
  for (const name of [...accepted, ...rejected]) {
    await put(f, "a", name);
    const account = (await discoverCodexAccounts(f.home))[0].account;
    assert.equal(account.displayName, accepted.includes(name) ? name : undefined, `validation: ${JSON.stringify(name)}`);
    assert.equal(account.label, "alpha");
  }
  for (const updates of [{ version: 2 }, { accountTag: tag("b") }, { extra: 1 }, { accountTag: tag("a").toUpperCase() }]) {
    await put(f, "a", "ok", updates);
    assert.equal((await discoverCodexAccounts(f.home))[0].account.displayName, undefined);
  }
});

test("unsafe aliases, malformed JSON, symlinks and metadata-only identity fall back", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.snapshot("alpha", grant("a"));
  const path = await put(f, "a", "ok");
  const read = async () => (await discoverCodexAccounts(f.home))[0].account.displayName;
  await chmod(path, 0o644); assert.equal(await read(), undefined);
  await chmod(path, 0o600);
  const other = `${path}.link`;
  await link(path, other); assert.equal(await read(), undefined); await unlink(other);
  await unlink(path); await symlink(other, path); assert.equal(await read(), undefined); await unlink(path);
  await put(f, "a", "ok");
  await chmod(join(f.home, "codex-account-aliases"), 0o777); assert.equal(await read(), undefined);
  await chmod(join(f.home, "codex-account-aliases"), 0o700);
  await writeFile(path, "{broken"); assert.equal(await read(), undefined);
  await writeFile(path, "x".repeat(4097)); assert.equal(await read(), undefined);
  await put(f, "a", "ok");
  await writeFile(join(snapshot, "credential.yaml"), "records:\n  llm-pi-ai/openai-codex:\n    payload:\n      access: opaque\n");
  assert.equal(await read(), undefined, "meta.json alone cannot bind a display name");
});
