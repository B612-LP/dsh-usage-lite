import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { apply } from "./index.mjs";
import { deferred, fixture } from "./host-fixture.test-helpers.mjs";

const hour = 3_600_000;
const now = new Date(2026, 5, 15, 1, 13, 27, 345).getTime();
const metrics = ["calls", "input", "output", "cacheRead", "cacheWrite", "reasoning", "total"];
const sample = (time, inputTokens = 1, model = "m") => ({
  type: "assistant/message", time,
  data: {
    message: { source: { kind: "model", provider: "p", model } },
    usage: { inputTokens, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5 },
  },
});
const record = (id, events, cwd = "/one/code", inheritedEventCount = 0) => ({
  header: { id, cwd, createdAt: now - 10 * hour }, events, inheritedEventCount,
});

// Exercise the actual registered route, but only start the two usage effects.
// The fixture has no account data and no network, subprocesses or real DSH store.
async function setup(t, { logs = [], live = [], index, writtenAt = now, beforeRead, query, listing, sandbox } = {}) {
  sandbox ??= await fixture(t);
  const { home } = sandbox;
  const file = join(home, "usage-lite", "index.json");
  if (index) {
    await mkdir(join(home, "usage-lite"), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, writtenAt, sessions: index }));
  }
  const opened = [], closed = [], disposers = [];
  let handler, lists = 0, concurrent = 0;
  const sessions = { list: () => live, get: (id) => live.find((row) => row.header.id === id) };
  const sessionPersistence = {
    async list({ signal }) {
      lists++;
      signal.throwIfAborted();
      if (listing) return listing();
      return logs.map(({ header, events, location }) => ({ header, revision: `r${lists}`, sizeBytes: events.length, location }));
    },
    async stat() { assert.fail("must not stat a cold session through the persistence service"); },
    async open(id, mode, { signal }) {
      assert.equal(mode, "read");
      assert.equal(++concurrent, 1);
      const row = logs.find((log) => log.header.id === id);
      opened.push(id);
      return {
        header: row.header, inheritedEventCount: row.inheritedEventCount,
        async read(offset, length, options) {
          assert.deepEqual([offset, length, options.signal], [0, undefined, signal]);
          await beforeRead?.(id, signal);
          return { events: row.events };
        },
        async close() { concurrent--; closed.push(id); },
      };
    },
  };
  apply({
    get: (key) => ({
      dshHomePath: (...parts) => join(home, ...parts),
      ...(!query && { sessions, sessionPersistence }),
    })[key],
    sessionQuery: query ?? { listSessions: () => assert.fail("no duplicate corpus listing"), readSession: () => assert.fail("no cold clones") },
    logger: { warn() {}, error() {} },
    effect(fn, name) {
      if (name !== "dsh-usage-lite: index lifecycle" && name !== "dsh-usage-lite: stats route") return;
      const cleanup = fn();
      if (cleanup) disposers.push(cleanup);
    },
    webServer: { register(entry) { handler = entry.handler; } },
  });
  const dispose = async () => { for (const fn of disposers.splice(0)) await fn(); };
  sandbox.disposers.push(dispose);
  return {
    sandbox, file, opened, closed, dispose, get lists() { return lists; },
    async get(range, viewOnly = false) {
      const params = new URLSearchParams();
      if (range !== undefined) params.set("range", range);
      if (viewOnly) params.set("viewOnly", "1");
      const url = "/usage-lite/stats" + (params.size ? `?${params}` : "");
      let body, status;
      await handler({ method: "GET", url }, {
        writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); },
      });
      assert.equal(status, 200);
      return body;
    },
  };
}

function reconcile(view) {
  for (const rows of [view.days, view.models, view.workspaces]) {
    for (const key of metrics) assert.equal(rows.reduce((sum, row) => sum + row[key], 0), view.totals[key], key);
  }
  for (const rows of [view.models, view.workspaces]) {
    assert.deepEqual(rows, [...rows].sort((a, b) => b.total - a.total));
  }
}

for (const [range, count, stepMs] of [["5h", 30, 600_000], ["24h", 48, 1_800_000], ["7d", 42, 4 * hour], ["30d", 30, 24 * hour]]) {
  test(`${range}: exact moving cut, both endpoints, cross-midnight, zero-filled and reconciled`, async (t) => {
    t.mock.method(Date, "now", () => now);
    const from = now - count * stepMs;
    const h = await setup(t, { logs: [
      record("a", [sample(from - 1, 99), sample(from), sample(from + stepMs - 1), sample(from + stepMs, 100, "other")]),
      record("b", [sample(now - 1, 20), sample(now, 10), sample(now + 1, 900)], "/two/code"),
      record("c", [sample(from, 1000), sample(now, 2)], "/one/code", 1),
      record("d", [{ type: "assistant/attempt" }, { type: "assistant/message", data: {} }]),
    ] });
    const { view, ...snapshot } = await h.get(range);
    assert.deepEqual([view.from, view.to, view.stepMs, view.days.length], [from, now, stepMs, count]);
    assert.deepEqual(view.totals, { input: 134, output: 12, cacheRead: 18, cacheWrite: 24, reasoning: 30, calls: 6, total: 188 });
    assert.deepEqual(view.days.map((day) => day.calls), [2, 1, ...Array(count - 3).fill(0), 3]);
    for (const [i, day] of view.days.entries()) {
      assert.equal(day.from, from + i * stepMs);
      assert.equal(day.to, from + (i + 1) * stepMs);
    }
    assert.equal(view.indexing, undefined);
    assert.equal(view.incomplete, undefined);
    assert.deepEqual(view.workspaces.map((row) => [row.cwd, row.label, row.sessions]), [["/one/code", "code", 2], ["/two/code", "code", 1]]);
    assert.deepEqual(view.models.map((row) => row.model), ["other", "m"]);
    assert.equal(snapshot.sessions, 4);
    assert.equal(snapshot.sessionsWithUsage, 3);
    assert.equal(snapshot.totals.calls, 8);
    assert.deepEqual(snapshot, await h.get());
    assert.deepEqual(snapshot, await h.get("garbage"));
    assert.ok(!JSON.stringify(snapshot).includes('"points"'));
    assert.deepEqual(h.opened, ["a", "b", "c", "d"]);
    assert.deepEqual(h.closed, h.opened);
    assert.equal(h.lists, 1);
    reconcile(view);
  });
}

test("today and all use local dates, preserve workspace counts and support empty ranges", async (t) => {
  t.mock.method(Date, "now", () => now);
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const h = await setup(t, { logs: [record("old", [sample(midnight - 1)]), record("current", [sample(midnight), sample(now)])] });
  const { view: today } = await h.get("today");
  const { view: all, ...snapshot } = await h.get("all");
  assert.deepEqual([today.from, today.to, today.days.length, today.totals.calls, today.workspaces[0].sessions], [midnight, now, 3, 2, 1]);
  assert.equal(today.stepMs, hour / 2);
  assert.equal(today.dayEnd, new Date(now).setHours(24, 0, 0, 0));
  assert.deepEqual(today.days.map(d => [d.from, d.to, d.calls]), [
    [midnight, midnight + hour / 2, 1], [midnight + hour / 2, midnight + hour, 0], [midnight + hour, now, 1],
  ]);
  assert.deepEqual([all.days[0].to, all.days[1].from, all.days[1].to], [midnight, midnight, now]);
  assert.deepEqual(all.totals, snapshot.totals);
  assert.deepEqual(all.models, snapshot.models);
  assert.deepEqual(all.workspaces, snapshot.workspaces);
  reconcile(today);
  reconcile(all);
  const empty = await setup(t);
  for (const range of ["today", "all", "24h"]) {
    const { view } = await empty.get(range);
    assert.equal(view.totals.calls, 0);
    assert.equal(view.days.length, range === "today" ? 3 : range === "24h" ? 48 : 0);
    reconcile(view);
  }
});

test("today clips at now, respects midnight and never adds a future bucket at the half hour", async (t) => {
  const start = new Date(now).setHours(0, 0, 0, 0);
  let time = start;
  t.mock.method(Date, "now", () => time);
  const h = await setup(t, { logs: [record("a", [start - 1, start, start + hour / 2, now, now + 1].map(ms => sample(ms)))] });
  for (const [at, calls] of [[start, [1]], [start + hour / 2, [2]], [now, [1, 1, 1]]]) {
    time = at;
    const { view } = await h.get("today");
    assert.equal(view.days.at(-1).to, time);
    assert.deepEqual(view.days.map(day => day.calls), calls);
    reconcile(view);
  }
});

test("viewOnly returns exactly the same view without legacy fields for all six ranges", async (t) => {
  t.mock.method(Date, "now", () => now);
  const h = await setup(t, { logs: [
    record("archive", [sample(now - 45 * 24 * hour, 100, "archive-model")], "/archive"),
    record("recent", [sample(now - 6 * hour), sample(now)]),
  ] });
  for (const range of ["24h", "5h", "today", "7d", "30d", "all"]) {
    const compact = await h.get(range, true);
    const full = await h.get(range);
    assert.ok(full.cells.length && full.totals.calls === 3);
    assert.deepEqual(compact, { ok: true, generatedAt: now, view: full.view });
    if (range !== "all") assert.doesNotMatch(JSON.stringify(compact), /archive/);
    reconcile(compact.view);
  }
  assert.deepEqual(await h.get(undefined, true), await h.get());
  assert.deepEqual(await h.get("unknown", true), await h.get());
});

function legacy(date, firstAt, lastAt, calls = 1) {
  return {
    firstAt, lastAt, mtimeMs: null, cwd: "/one/code", createdAt: firstAt,
    cells: { [date]: { "p\0m": { input: calls, output: 2 * calls, cacheRead: 3 * calls, cacheWrite: 4 * calls, reasoning: 5 * calls, calls } } },
  };
}

test("10,000 old v1 sessions: only backfill a boundary-spanning log and reuse its points on restart", async (t) => {
  t.mock.method(Date, "now", () => now);
  const historical = now - 45 * 24 * hour;
  const old = legacy("2026-05-01", historical, historical);
  const index = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`old${i}`, old]));
  index.same = legacy("2026-06-15", now - 5000, now, 2);
  index.split = legacy("2026-06-14", now - 26 * hour, now - 23 * hour, 2);
  const logs = Object.keys(index).map((id) => record(id, id === "split" ? [sample(now - 26 * hour), sample(now - 23 * hour)] : []));
  const h = await setup(t, { logs, index });
  await h.get("24h");
  await h.dispose();
  assert.deepEqual(h.opened, ["split"]);
  assert.deepEqual(h.closed, h.opened);
  const saved = JSON.parse(await readFile(h.file, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.sessions.split.points.length, 2);
  assert.equal(saved.sessions.old1.points, undefined);
  const h2 = await setup(t, { logs, sandbox: h.sandbox });
  const { view, totals } = await h2.get("24h");
  assert.equal(view.totals.calls, 3);
  assert.equal(totals.calls, 10_004);
  assert.deepEqual(h2.opened, []);
  reconcile(view);
});

test("live ownEvents wins over its stored copy; append-only size detects changes but unrelated revisions do not", async (t) => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const logs = [record("cold", [sample(now)]), record("live", [sample(now, 999)])];
  const live = [{ header: logs[1].header, seq: 5, ownEvents: () => [sample(now, 4)] }];
  const h = await setup(t, { logs, live });
  assert.equal((await h.get("24h")).view.totals.input, 5);
  for (const changed of [false, true]) {
    clock += 5000;
    if (changed) logs[0].events.push(sample(clock, 9));
    await h.get("24h");
    await setImmediate();
    const { view } = await h.get("24h");
    assert.equal(view.indexing, undefined);
    assert.equal(view.totals.input, changed ? 14 : 5);
    assert.deepEqual(h.opened, changed ? ["cold", "cold"] : ["cold"]);
  }
});

test("slow cold start is bounded and shared; failure closes handle, marks incomplete and ends indexing", async (t) => {
  t.mock.method(Date, "now", () => now);
  const gate = deferred();
  const logs = [record("one", [sample(now)]), record("error", [sample(now)])];
  const h = await setup(t, { logs, beforeRead: async (id) => {
    if (id === "error") throw new Error("synthetic failure");
    await gate.promise;
  } });
  try {
    const batches = await Promise.all([h.get("24h"), h.get("7d", true)]);
    for (const { view } of batches) assert.equal(view.indexing, true);
  } finally {
    gate.resolve();
  }
  const { view } = await h.get("24h");
  assert.equal(view.totals.calls, 1);
  assert.equal(view.indexing, undefined);
  assert.equal(view.incomplete, true);
  assert.deepEqual((await h.get("24h", true)).view, view);
  assert.deepEqual(h.opened, ["one", "error"]);
  assert.deepEqual(h.closed, h.opened);
  assert.equal(h.lists, 1);
});

test("v1 file timestamps survive interrupted migration; only the modified row needs retry on restart", async (t) => {
  t.mock.method(Date, "now", () => now);
  const sandbox = await fixture(t);
  const writtenAt = now - 2 * hour;
  const logs = [record("unchanged", [sample(now - 4 * hour)]), record("changed", [sample(now - 4 * hour), sample(now - hour)])];
  const index = {};
  for (const row of logs) {
    const id = row.header.id;
    index[id] = legacy("2026-06-14", now - 4 * hour, now - 4 * hour);
    const path = join(sandbox.home, id);
    await writeFile(path, "synthetic metadata fixture");
    const time = new Date(id === "changed" ? now - hour : now - 4 * hour);
    await utimes(path, time, time);
    row.location = { kind: "jsonl", path };
  }
  const first = await setup(t, { sandbox, logs, index, writtenAt, beforeRead() { throw new Error("temporary failure"); } });
  const failed = await first.get("all");
  assert.equal(failed.view.incomplete, true);
  assert.equal(failed.view.indexing, undefined);
  assert.equal(failed.view.totals.calls, 2);
  await first.dispose();
  assert.deepEqual(first.opened, ["changed"]);
  const second = await setup(t, { sandbox, logs });
  const recovered = await second.get("all");
  assert.equal(recovered.view.incomplete, undefined);
  assert.equal(recovered.view.totals.calls, 3);
  assert.deepEqual(second.opened, ["changed"]);
});

test("unreadable archives only warn for affected ranges; unknown timestamps fail closed", async (t) => {
  t.mock.method(Date, "now", () => now);
  const sandbox = await fixture(t);
  const path = join(sandbox.home, "archive");
  const time = new Date(now - 8 * hour);
  await writeFile(path, "old session");
  await utimes(path, time, time);
  const log = { ...record("archive", []), location: { path } };
  const beforeRead = () => { throw new Error("unreadable"); };
  const h = await setup(t, { sandbox, logs: [log], beforeRead });
  for (const range of ["5h", "today"]) assert.equal((await h.get(range)).view.incomplete, undefined);
  for (const range of ["24h", "all"]) assert.equal((await h.get(range)).view.unreadableSessions, 1);
  await h.dispose();
  const unknown = await setup(t, { sandbox, logs: [record("missing", [])], beforeRead });
  assert.equal((await unknown.get("5h")).view.incomplete, true);
});

test("unavailable listing keeps cached usage without endless indexing or body reads", async (t) => {
  t.mock.method(Date, "now", () => now);
  const index = { old: legacy("2026-06-15", now - 500, now) };
  const h = await setup(t, { index, listing() { throw new Error("unavailable"); } });
  const { view } = await h.get("5h");
  assert.equal(view.totals.calls, 1);
  assert.equal(view.incomplete, true);
  assert.equal(view.indexing, undefined);
  assert.deepEqual(h.opened, []);
});

test("unloading cancels ongoing cold work and closes the only handle", async (t) => {
  const started = deferred();
  const h = await setup(t, { logs: [record("pending", []), record("next", [])], beforeRead(id, signal) {
    started.resolve();
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  await started.promise;
  await h.dispose();
  assert.deepEqual(h.opened, ["pending"]);
  assert.deepEqual(h.closed, h.opened);
});

test("older query service: exact inherited cut, no duplicated parent calls", async (t) => {
  t.mock.method(Date, "now", () => now);
  const row = record("fork", [sample(now, 9), sample(now, 3)], null, 1);
  const h = await setup(t, { query: {
    async listSessions() { return [{ header: row.header, live: false }]; },
    async readSession() { return row; },
  } });
  const { view } = await h.get("24h");
  assert.equal(view.totals.calls, 1);
  assert.equal(view.totals.input, 3);
  assert.equal(view.workspaces[0].label, "(未知工作区)");
  reconcile(view);
});
