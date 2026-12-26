import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { createCodexEgress } from "./codex-egress.mjs";

const start = 1_800_000_000_000;
function record(status, ms = start) {
  return { version: 4, node: status === "healthy" ? "fixture" : "REJECT", status,
    checked_at: ms / 1000, success_at: status === "healthy" ? ms / 1000 : 0 };
}

function simulate(snapshot) {
  let elapsed = 0;
  const gate = createCodexEgress({
    now: () => start + elapsed,
    readState: () => snapshot(elapsed),
    sleep: async ms => { elapsed += ms; },
  });
  return { ...gate, elapsed: () => elapsed };
}

test("ten minutes offline with renewed heartbeats, then scanning, blocked, and healthy", async () => {
  const gate = simulate(ms => {
    if (ms < 600_000) return record("local_offline", start + ms - ms % 5000);
    if (ms < 622_000) return record("scanning", start + 600_000);
    if (ms < 635_000) return { ...record("blocked", start + 622_000), retry_at: start / 1000 + 742 };
    return record("healthy", start + ms);
  });
  assert.equal(await gate.wait(), "ready");
  assert.equal(gate.elapsed(), 636_000); // Never wait out retry_at after recovery.
});

test("deadline is absolute, caps the last sleep, and defaults to fifteen minutes", async () => {
  const gate = simulate(ms => record("blocked", start + ms));
  assert.equal(await gate.wait({ deadline: start + 3456 }), "timeout");
  assert.equal(gate.elapsed(), 3456);
  assert.equal(await gate.wait({ deadline: start + 3456 }), "timeout");
  assert.equal(await gate.wait({ deadline: Infinity }), "timeout");
  assert.equal(await gate.wait(), "timeout");
  assert.equal(gate.elapsed(), 3456 + 900_000);
});

test("a stopped guard eventually releases the gate even with a future retry_at", async () => {
  const gate = simulate(() => ({ ...record("blocked"), retry_at: start / 1000 + 3600 }));
  assert.equal(await gate.wait(), "ready");
  assert.equal(gate.elapsed(), 182_000);
});

test("unknown, invalid, future and stale samples defer to ordinary transport immediately", async () => {
  const good = record("local_offline");
  for (const state of [null, {}, record("healthy"), record("control_error"), record("selection_changed"),
    record("interrupted"), record("probe_failed"), { ...good, version: 3 }, { ...good, node: "" },
    { ...good, checked_at: start }, { ...good, checked_at: String(start / 1000) }, { ...good, success_at: NaN },
    { ...good, success_at: start / 1000 + 1 }, { ...record("blocked"), node: "fixture" },
    record("scanning", start - 181_000), record("local_offline", start + 1)]) {
    const gate = simulate(() => state);
    assert.equal(await gate.wait(), "ready");
    assert.equal(gate.elapsed(), 0);
  }
  const gate = simulate(ms => {
    if (!ms) return { ...good, node: "fixture" }; // --check-only can detect a local outage.
    throw new Error("guard went away");
  });
  assert.equal(await gate.wait(), "ready");
  assert.equal(gate.elapsed(), 2000);
});

test("one cancellation leaves other waits intact; dispose interrupts all remaining timers", async () => {
  let reads = 0;
  const gate = createCodexEgress({ now: () => start, readState() { reads++; return record("scanning"); } });
  const one = new AbortController();
  const first = gate.wait({ signal: one.signal });
  const second = gate.wait({ signal: new AbortController().signal });
  const third = gate.wait();
  await nextTick();
  one.abort();
  assert.equal(await first, "aborted");
  assert.equal(await gate.wait({ signal: one.signal }), "aborted");
  assert.equal(await Promise.race([second, third, nextTick("waiting")]), "waiting");
  gate.dispose();
  gate.dispose();
  assert.deepEqual(await Promise.all([second, third, gate.wait()]), ["aborted", "aborted", "aborted"]);
  assert.equal(reads, 3);
});

test("deadline or abort during a read takes precedence over a healthy snapshot", async () => {
  let time = start;
  const gate = createCodexEgress({ now: () => time, readState() { time += 99; return record("healthy"); } });
  assert.equal(await gate.wait({ deadline: start + 99 }), "timeout");
  const controller = new AbortController();
  const attempt = gate.wait({ signal: controller.signal });
  controller.abort();
  assert.equal(await attempt, "aborted");
});

test("reads only the local guard file, tolerates missing or broken JSON and refuses a symlink", async t => {
  const root = resolve(tmpdir());
  const home = await mkdtemp(join(root, "egress-test-"));
  t.after(async () => {
    assert.equal(dirname(resolve(home)), root);
    assert.ok(home.startsWith(join(root, "egress-test-")));
    await rm(home, { recursive: true });
  });
  const path = join(home, "state", "ai-egress.json");
  const data = JSON.stringify(record("blocked"));
  const gate = createCodexEgress({ home, now: () => start });
  async function probe() {
    let time = start;
    const simulated = createCodexEgress({ home, now: () => time, sleep(ms) { time += ms; } });
    return simulated.wait({ deadline: start + 1 });
  }
  assert.equal(await gate.wait(), "ready");
  await mkdir(dirname(path));
  await writeFile(path, "{", { mode: 0o600 });
  assert.equal(await probe(), "ready");
  await writeFile(path, data);
  assert.equal(await probe(), "timeout");
  assert.equal(await readFile(path, "utf8"), data);
  await writeFile(path, data.padEnd(9000));
  assert.equal(await probe(), "ready");
  await writeFile(path, data);
  const linked = join(home, "other", "state");
  await mkdir(linked, { recursive: true });
  await symlink(path, join(linked, "ai-egress.json"));
  const skipped = createCodexEgress({ home: dirname(linked), now: () => start, sleep: assert.fail });
  assert.equal(await skipped.wait(), "ready");
});
