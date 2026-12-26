// ── dsh-usage-lite · Host half ──────────────────────────────────────────────
// 跨全部会话聚合 provider 上报的 token 用量，并以 HTTP 路由供给 Web 设置页：
//
//   GET /usage-lite/stats   全量聚合快照（含按天、按模型、按工作区、会话数）
//   GET /usage-lite/health  探活
//
// 数据源：live 会话优先，持久化只读句柄兜底，旧服务兼容 sessionQuery。
// 只折叠 assistant/message 事件上 source.kind === "model" 的 usage 样本；
// inheritedEventCount 之前的事件属于父会话（fork/resume 继承），跳过以免重复计数。
//
// 增量索引：保留 v1 日聚合，滚动窗口仅按需补充近 30 天时间点；
// 快照持久化到 ~/.dsh/usage-lite/index.json。
// 请求路径非阻塞：/stats 立即返回内存快照，变更检测在后台进行（stale-while-revalidate）。
// 本文件是纯 Node ESM，无构建步骤，不依赖第三方包。
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { join } from "node:path";
import { lstat, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { AccountSwitchError, codexRecord, renewBackup, switchCodexAccount } from "./account-switch.mjs";
import { codexModelsForHost, createCodexAuto } from "./codex-auto.mjs";
import { registerCodexRecovery } from "./codex-recovery.mjs";
import { createCodexEgress } from "./codex-egress.mjs";
import { registerTimelineBudget } from "./timeline-budget.mjs";
import { MAX_ROSTER } from "./codex-auto-state.mjs";
import { registerCodexAutoTool } from "./codex-auto-tool.mjs";
import { createCodexAutoLogger } from "./codex-auto-log.mjs";
import { accessExpired, accountTag, canModifyCodex, CodexRenewalError, createRenewalJournal, jwtClaims, renewActiveCodex, sameGrant, tokenAccountId } from "./codex-renewal.mjs";
import { codexProxy, createQuotaTransport, createTokenRefresher } from "./quota-transport.mjs";

export const name = "dsh-usage-lite";

export const inject = ["webServer", "sessionQuery", "tools"]; // Other optional host services are fetched at the point of use.

const ROUTE_PREFIX = "/usage-lite";
const INDEX_VERSION = 1;
const SCAN_TTL_MS = 4000;           // 两次元数据比对之间的最小间隔
const PERSIST_MIN_INTERVAL = 10000; // 索引落盘节流
const DAY_MS = 86_400_000;
const WINDOWS = new Map([
  ["5h", { stepMs: 600_000, count: 30 }],
  ["24h", { stepMs: 1_800_000, count: 48 }],
  ["7d", { stepMs: 14_400_000, count: 42 }],
  ["30d", { stepMs: DAY_MS, count: 30 }],
]);

function rollingWindow(range, to) {
  const today = range === "today";
  const spec = WINDOWS.get(today ? "24h" : range);
  if (!spec) return null;
  const { stepMs } = spec;
  const from = today ? new Date(to).setHours(0, 0, 0, 0) : to - stepMs * spec.count;
  const count = today ? Math.max(1, Math.ceil((to - from) / stepMs)) : spec.count;
  // Include both endpoints of the requested range; only the last bucket includes its upper bound.
  const bucket = (time) => time < from || time > to ? -1 : Math.min(count - 1, Math.floor((time - from) / stepMs));
  return { from, to, stepMs, count, bucket };
}

// A v1 session wholly within one bucket needs no timestamp backfill. Never
// guess how calls in a cell crossing a boundary should be distributed.
function needsPoints(entry, window) {
  if (!window || entry.points || !entry.cells.size) return false;
  if (entry.firstAt === null || entry.lastAt === null) return true;
  if (entry.lastAt < window.from || entry.firstAt > window.to) return false;
  return entry.firstAt < window.from || entry.lastAt > window.to
    || window.bucket(entry.firstAt) !== window.bucket(entry.lastAt);
}

const emptyTotals = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0 });

function addUsage(target, usage) {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
  target.cacheWrite += usage.cacheWriteTokens ?? 0;
  target.reasoning += usage.reasoningTokens ?? 0;
  target.calls += 1;
}

function sumInto(target, source) {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.reasoning += source.reasoning;
  target.calls += source.calls;
}

function totalOf(t) {
  return t.input + t.output + t.cacheRead + t.cacheWrite;
}

// Feed rows in session order, so a workspace counts each contributing session
// once regardless of how many of its models or buckets matched the window.
function rollup() {
  const totals = emptyTotals();
  const models = new Map();
  const workspaces = new Map();
  let current, workspace;
  const sorted = (rows) => [...rows.values()].map((row) => ({ ...row, total: totalOf(row) }))
    .sort((a, b) => b.total - a.total);
  return {
    add(entry, key, usage, bucket) {
      if (entry !== current) {
        current = entry;
        const cwd = entry.cwd;
        workspace = workspaces.get(cwd);
        if (!workspace) {
          const label = cwd == null ? "(未知工作区)" : cwd.split("/").filter(Boolean).pop() ?? cwd;
          workspace = { cwd, label, sessions: 0, ...emptyTotals() };
          workspaces.set(cwd, workspace);
        }
        workspace.sessions++;
      }
      let model = models.get(key);
      if (!model) {
        const sep = key.indexOf("\u0000");
        model = { provider: key.slice(0, sep), model: key.slice(sep + 1), ...emptyTotals() };
        models.set(key, model);
      }
      sumInto(totals, usage);
      sumInto(model, usage);
      sumInto(workspace, usage);
      sumInto(bucket, usage);
    },
    result() {
      return { totals: { ...totals, total: totalOf(totals) }, models: sorted(models), workspaces: sorted(workspaces) };
    },
  };
}

/** 本地时区日键 YYYY-MM-DD（与浏览器 dayKey 一致）。 */
function dayKeyOf(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 抽取一个会话事件数组里的用量样本（跳过继承区间）。 */
function samplesOf(events, skipCount) {
  const samples = [];
  for (let i = skipCount; i < events.length; i++) {
    const event = events[i];
    if (event?.type !== "assistant/message") continue;
    const data = event.data;
    if (data === void 0 || data.usage === void 0) continue;
    const source = data.message?.source;
    if (source === void 0 || source.kind !== "model") continue;
    if (typeof source.provider !== "string" || typeof source.model !== "string") continue;
    samples.push({ time: event.time, provider: source.provider, model: source.model, usage: data.usage });
  }
  return samples;
}

/** 把一个会话的样本折叠成索引条目。 */
function foldSession(header, events, inheritedCount, stamp) {
  const cells = new Map();
  const cutoff = Date.now() - 30 * DAY_MS;
  const points = [];
  let firstAt;
  let lastAt;
  for (const sample of samplesOf(events, inheritedCount ?? 0)) {
    const date = dayKeyOf(sample.time);
    const key = `${sample.provider}\u0000${sample.model}`;
    let byModel = cells.get(date);
    if (byModel === void 0) {
      byModel = new Map();
      cells.set(date, byModel);
    }
    let cell = byModel.get(key);
    if (cell === void 0) {
      cell = emptyTotals();
      byModel.set(key, cell);
    }
    addUsage(cell, sample.usage);
    if (sample.time >= cutoff) {
      const u = sample.usage;
      points.push([sample.time, key, u.inputTokens ?? 0, u.outputTokens ?? 0,
        u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0, u.reasoningTokens ?? 0]);
    }
    if (firstAt === void 0 || sample.time < firstAt) firstAt = sample.time;
    if (lastAt === void 0 || sample.time > lastAt) lastAt = sample.time;
  }
  return {
    ...stamp,
    points: points.length ? points : undefined,
    createdAt: header.createdAt ?? null,
    cwd: header.cwd ?? null,
    depth: header.delegationDepth ?? 0,
    firstAt: firstAt ?? null,
    lastAt: lastAt ?? null,
    cells,
  };
}

// ── 索引快照持久化（版本化，缺文件/坏文件都从空开始，绝不抛出） ────────────────

function serializeEntries(entries, writtenAt, legacyWrittenAt) {
  const sessions = Object.create(null);
  let hasLegacy = false;
  for (const [id, entry] of entries) {
    const cells = {};
    for (const [date, byModel] of entry.cells) {
      const models = {};
      for (const [key, cell] of byModel) models[key] = cell;
      cells[date] = models;
    }
    if (!entry.extent && entry.mtimeMs == null) hasLegacy = true;
    sessions[id] = {
      mtimeMs: entry.mtimeMs ?? null,
      extent: entry.extent,
      points: entry.points,
      createdAt: entry.createdAt,
      cwd: entry.cwd,
      depth: entry.depth,
      firstAt: entry.firstAt,
      lastAt: entry.lastAt,
      cells,
    };
  }
  // A snapshot written halfway through migration must not move the freshness
  // baseline of v1 rows that we have not yet checked (or could not read).
  return { version: INDEX_VERSION, writtenAt, legacyWrittenAt: hasLegacy ? legacyWrittenAt : undefined, sessions };
}

function parseIndexFile(text) {
  const raw = JSON.parse(text);
  if (raw?.version !== INDEX_VERSION) throw new Error(`index version mismatch: ${raw?.version}`);
  const entries = new Map();
  for (const [id, s] of Object.entries(raw.sessions ?? {})) {
    const cells = new Map();
    for (const [date, models] of Object.entries(s.cells ?? {})) {
      cells.set(date, new Map(Object.entries(models ?? {})));
    }
    entries.set(id, {
      mtimeMs: s.mtimeMs ?? null,
      extent: s.extent,
      points: Array.isArray(s.points) && s.points.length ? s.points : undefined,
      createdAt: s.createdAt ?? null,
      cwd: s.cwd ?? null,
      depth: s.depth ?? 0,
      firstAt: s.firstAt ?? null,
      lastAt: s.lastAt ?? null,
      cells,
    });
  }
  return { entries, writtenAt: raw.legacyWrittenAt ?? raw.writtenAt };
}

/** records.<id> payload 下的标量字段（只支持一层 payload，够本文件用）。 */
function recordPayload(text, id) {
  if (!text) return null;
  const header = `  ${id}:`;
  let inRecord = false;
  let inPayload = false;
  const out = {};
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) { inRecord = false; inPayload = false; continue; }
    if (line === header) { inRecord = true; inPayload = false; continue; }
    if (!inRecord) continue;
    if (/^ {2}\S/.test(line)) { inRecord = false; continue; }
    if (line.trimStart().startsWith("#")) continue;
    if (/^ {4}\S/.test(line)) { inPayload = line.startsWith("    payload:"); continue; }
    const m = inPayload === true ? line.match(/^ {6}([^:]+): *(.*)$/) : null;
    if (m !== null) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return Object.keys(out).length > 0 ? out : null;
}


const identityEmail = (payload, meta = {}) => {
  const claims = jwtClaims(payload?.access ?? "");
  const email = claims.email || claims["https://api.openai.com/profile"]?.email || meta.email;
  return typeof email === "string" ? email : null;
};

// Display names are identity-bound presentation only; they never become snapshot IDs.
// Read with a bounded no-follow descriptor, just like the auto-switch state store.
async function displayNameFor(dshHome, accountId) {
  if (typeof accountId !== "string" || !accountId) return null;
  const tag = createHash("sha256").update(accountId, "utf8").digest("hex");
  const directory = join(dshHome, "codex-account-aliases");
  const path = join(directory, `${tag}.json`);
  const owned = (info) => typeof process.getuid !== "function" || info.uid === process.getuid();
  const safeDir = (info) => info.isDirectory() && !info.isSymbolicLink() && owned(info) && (info.mode & 0o022) === 0;
  const safeFile = (info) => info.isFile() && info.nlink === 1 && owned(info)
    && (info.mode & 0o7777) === 0o600 && info.size <= 4096;
  let fd;
  try {
    const dir = await lstat(directory);
    if (!safeDir(dir)) return null;
    const before = await lstat(path);
    if (!safeFile(before)) return null;
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await fd.stat();
    if (!safeFile(opened) || before.dev !== opened.dev || before.ino !== opened.ino) return null;
    const buffer = Buffer.alloc(4097);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await fd.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const afterDir = await lstat(directory);
    if (length > 4096 || !safeDir(afterDir) || dir.dev !== afterDir.dev || dir.ino !== afterDir.ino) return null;
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3
        || !["version", "accountTag", "displayName"].every((key) => Object.hasOwn(value, key))
        || value.version !== 1 || value.accountTag !== tag) return null;
    const name = value.displayName;
    if (typeof name !== "string" || !name || name !== name.trim() || !name.trim()
        || [...name].length > 80 || Buffer.byteLength(name, "utf8") > 256
        || /[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/u.test(name)) return null;
    return name;
  } catch { return null; }
  finally { await fd?.close().catch(() => {}); }
}

/** Read-only: the live payload always wins over the matching account snapshot. */
export async function discoverCodexAccounts(dshHome) {
  let current = null;
  try { current = recordPayload(await readFile(join(dshHome, ".credentials.yaml"), "utf8"), "llm-pi-ai/openai-codex"); } catch {}
  let dirs = [];
  try {
    const root = join(dshHome, "accounts");
    const info = await lstat(root);
    if (info.isDirectory() && !info.isSymbolicLink()) dirs = await readdir(root, { withFileTypes: true });
  } catch {}
  const accounts = [];
  const seen = new Set();
  for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dir.isDirectory() || dir.name.startsWith(".") || dir.name === "_previous") continue;
    const folder = join(dshHome, "accounts", dir.name);
    let payload;
    let credentialAccountId = null;
    let regularSnapshot = false;
    try {
      const info = await lstat(join(folder, "credential.yaml"));
      regularSnapshot = info.isFile() && !info.isSymbolicLink();
      if (!regularSnapshot) continue;
      const text = await readFile(join(folder, "credential.yaml"), "utf8");
      payload = recordPayload(text, "llm-pi-ai/openai-codex");
      // A metadata-only or ambiguous identity is never sufficient to select a display name.
      try { credentialAccountId = codexRecord(text).fields.accountId; } catch {}
    } catch { continue; }
    let meta = {};
    try { meta = JSON.parse(await readFile(join(folder, "meta.json"), "utf8")) ?? {}; } catch {}
    const accountId = payload?.accountId || (typeof meta.accountId === "string" ? meta.accountId : null);
    if (!accountId || seen.has(accountId)) continue;
    seen.add(accountId);
    const active = !!current?.accountId && accountId === current.accountId;
    const displayName = credentialAccountId === accountId ? await displayNameFor(dshHome, credentialAccountId) : null;
    payload = active ? current : { ...payload, accountId };
    accounts.push({ id: `openai-codex:${dir.name}`, providerId: "openai-codex",
      account: { label: dir.name, ...(displayName ? { displayName } : {}), email: identityEmail(payload, meta), active,
        switchable: regularSnapshot && !!payload?.accountId && !!(payload.access || payload.refresh) }, payload });
  }
  if (current?.accountId && !seen.has(current.accountId)) {
    accounts.unshift({ id: `openai-codex:${current.accountId}`, providerId: "openai-codex",
      account: { label: "当前账号", email: identityEmail(current), active: true, switchable: false }, payload: current });
  }
  if (accounts.length === 0) accounts.push({ id: "openai-codex:current", providerId: "openai-codex",
    account: { label: "当前账号", email: identityEmail(current), active: !!current?.accountId, switchable: false }, payload: current });
  return accounts;
}

// ── 插件本体 ────────────────────────────────────────────────────────────────

const CODEX_CLIENT_VERSION = "0.163.0";
// The models endpoint filters its catalog by client version; old versions omit newer models.
const CODEX_CATALOG_CLIENT_VERSION = "0.210.0";

function codexAuthHeaders({ access, accountId }, clientVersion = CODEX_CLIENT_VERSION) {
  return [`User-Agent: codex_cli_rs/${clientVersion}`, `Authorization: Bearer ${access}`, `chatgpt-account-id: ${accountId}`, "originator: pi"];
}

function scheduleCodexAuto(callback) {
  const timer = setInterval(() => { void callback(); }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function apply(ctx, { quotaRequest = createQuotaTransport(), refreshTokens = createTokenRefresher(quotaRequest),
  renewalEnabled, diagnosticLogger, recoverySleep, scheduleCodexAutoTick = scheduleCodexAuto } = {}) {
  const log = (level, message, error) => {
    const line = `[dsh-usage-lite] ${message}${error === void 0 ? "" : `: ${String(error?.stack ?? error)}`}`;
    try {
      if (level === "error") ctx.logger?.error?.(line);
      else ctx.logger?.warn?.(line);
    } catch {
      (level === "error" ? console.error : console.warn)(line);
    }
  };

  const sessionQuery = ctx.sessionQuery;
  const dshHomePath = ctx.get?.("dshHomePath");
  const indexDir = typeof dshHomePath === "function"
    ? dshHomePath("usage-lite")
    : join(homedir(), ".dsh", "usage-lite");
  const indexFile = join(indexDir, "index.json");

  /** sessionId → 折叠条目。 */
  const entries = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  const requested = new Set();
  const failures = new Map(); // id → latest possible activity, Infinity if unknown
  let listingFailed = false;
  let catalog = new Map();
  let loading, writtenAt;
  let scanning = null;
  let lastScanAt = -Infinity;
  let dirty = false;
  let lastPersistAt = 0;
  let persistTimer = null;
  let writing;

  function loadIndex() {
    return loading ??= readFile(indexFile, "utf8").then((text) => {
      const index = parseIndexFile(text);
      writtenAt = index.writtenAt;
      for (const [id, entry] of index.entries) entries.set(id, entry);
    }).catch((error) => {
      if (error?.code !== "ENOENT") log("warn", "index snapshot unreadable, starting empty", error);
    });
  }

  async function persistNow() {
    dirty = false;
    lastPersistAt = Date.now();
    const payload = JSON.stringify(serializeEntries(entries, lastPersistAt, writtenAt));
    await mkdir(indexDir, { recursive: true });
    const tmp = `${indexFile}.tmp`;
    await writeFile(tmp, payload);
    await rename(tmp, indexFile);
  }

  function schedulePersist() {
    dirty = true;
    if (persistTimer !== null) return;
    const wait = Math.max(0, PERSIST_MIN_INTERVAL - (Date.now() - lastPersistAt));
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (!dirty) return;
      writing = persistNow().catch((error) => log("warn", "index persist failed", error));
    }, wait);
    if (typeof persistTimer.unref === "function") persistTimer.unref();
  }

  // One metadata listing, not stat(id) or query.readSession(id) per cold log:
  // historical JSONL revisions can change when *another* session changes.
  async function listRecords() {
    const persistence = ctx.get?.("sessionPersistence");
    const sessions = ctx.get?.("sessions");
    const records = new Map();
    if (persistence?.list && sessions?.list) {
      for (const row of await persistence.list({ signal })) records.set(row.header.id, row);
      for (const { header } of sessions.list()) records.set(header.id, { header, live: true });
    } else {
      for (const row of await sessionQuery.listSessions(signal)) records.set(row.header.id, row);
      // A temporarily detached backend makes sessionQuery list live rows only.
      // That is not evidence that the entire cold history has been deleted.
      if (!persistence && sessions?.list && ![...records.values()].some((row) => row.persisted)
          && [...entries.keys()].some((id) => !records.has(id))) {
        throw new Error("persistent session catalog unavailable");
      }
    }
    return records;
  }

  async function stampOf(record, prev) {
    if (record.live) return { extent: "live" };
    // Committed rows are append-only. Unlike opaque revisions, these lengths
    // are comparable across restarts and independent of unrelated migrations.
    const extent = record.eventCount != null ? `events:${record.eventCount}`
      : record.sizeBytes != null ? `bytes:${record.sizeBytes}` : undefined;
    if (extent && (!prev || prev.extent)) return { extent };
    // Bootstrap legacy v1 entries without replaying their bodies. The former
    // locate() API is absent on current DSH, so old mtimeMs can be null.
    const location = record.location ?? ctx.get?.("sessionPersistence")?.locate?.(record.header);
    const mtimeMs = location?.path ? (await stat(location.path)).mtimeMs : undefined;
    return { extent, mtimeMs };
  }

  function changed(prev, stamp, record) {
    if (!prev || record.live || prev.extent === "live") return true;
    if (stamp.extent && prev.extent) return stamp.extent !== prev.extent;
    if (stamp.mtimeMs != null) {
      return prev.mtimeMs != null ? prev.mtimeMs !== stamp.mtimeMs : stamp.mtimeMs > writtenAt;
    }
    // No portable lengths: revisions are valid only within this provider's lifetime.
    return prev.revision != null && record.revision !== prev.revision;
  }

  async function readEntry(record, stamp) {
    const { header } = record;
    const live = ctx.get?.("sessions")?.get?.(header.id);
    if (live?.ownEvents) {
      return foldSession(live.header, live.ownEvents(), 0, { extent: "live", liveSeq: live.seq });
    }
    const persistence = ctx.get?.("sessionPersistence");
    if (!record.live && persistence?.open) {
      const handle = await persistence.open(header.id, "read", { signal });
      try {
        const { events } = await handle.read(0, undefined, { signal });
        return foldSession(handle.header, events, handle.inheritedEventCount, stamp);
      } finally {
        await handle.close();
      }
    }
    const { events, inheritedEventCount } = await sessionQuery.readSession(header.id);
    return foldSession(header, events, inheritedEventCount, stamp);
  }

  async function updateEntry(record, force) {
    const id = record.header.id;
    const prev = entries.get(id);
    try {
      if (!force && record.live && prev?.liveSeq != null && ctx.get?.("sessions")?.get?.(id)?.seq === prev.liveSeq) return;
      const stamp = await stampOf(record, prev);
      if (signal.aborted) return;
      if (!force && !changed(prev, stamp, record)) {
        if (stamp.extent && !prev.extent) {
          Object.assign(prev, stamp);
          schedulePersist();
        }
        const cutoff = Date.now() - 30 * DAY_MS;
        if (prev.points && prev.firstAt < cutoff && prev.points.some(([time]) => time < cutoff)) {
          const recent = prev.points.filter(([time]) => time >= cutoff);
          prev.points = recent.length ? recent : undefined;
          schedulePersist();
        }
        prev.revision = record.revision;
        return;
      }
      const next = await readEntry(record, stamp);
      if (signal.aborted) return;
      next.revision = record.revision;
      entries.set(id, next);
      failures.delete(id);
      requested.delete(id);
      schedulePersist();
    } catch (error) {
      if (signal.aborted) return;
      // An unreadable archived log must not taint every recent view. Only
      // exclude it with a current file timestamp, never the old index alone.
      let until = Infinity;
      if (!record.live && record.location?.path) {
        const file = await stat(record.location.path).catch(() => null);
        if (file?.isFile() && file.mtimeMs > 0) {
          until = Math.max(Math.ceil(file.mtimeMs / 1000) * 1000, prev?.lastAt ?? 0, record.header.createdAt ?? 0);
        }
      }
      failures.set(id, until);
      requested.delete(id);
      log("warn", `fold failed for session ${id}`, error);
    }
  }

  // Keep one read handle at most. A first install starts with the newest
  // sessions; requests join this scan and enqueue only ambiguous old cells.
  function refresh() {
    if (signal.aborted || scanning) return scanning;
    const list = Date.now() - lastScanAt >= SCAN_TTL_MS;
    if (!list && !requested.size) return null;
    scanning = (async () => {
      if (list) {
        catalog = await listRecords();
        if (signal.aborted) return;
        listingFailed = false;
        failures.clear();
        for (const id of entries.keys()) {
          if (!catalog.has(id)) {
            entries.delete(id);
            schedulePersist();
          }
        }
        const ordered = [...catalog.values()].sort((a, b) => Number(!!b.live) - Number(!!a.live)
          || Number(requested.has(b.header.id)) - Number(requested.has(a.header.id))
          || (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0));
        for (const record of ordered) {
          if (signal.aborted) return;
          await updateEntry(record, requested.has(record.header.id));
        }
      }
      for (const id of requested) {
        if (signal.aborted) return;
        if (catalog.has(id)) await updateEntry(catalog.get(id), true);
        requested.delete(id);
      }
    })().catch((error) => {
      if (signal.aborted) return;
      listingFailed = true;
      requested.clear();
      log("error", "index refresh failed", error);
    }).finally(() => {
      if (list) lastScanAt = Date.now();
      scanning = null;
    });
    return scanning;
  }

  /** Full v1 snapshot; keep the route's original shape without a range. */
  function statsSnapshot(viewOnly) {
    const all = rollup();
    const byDay = new Map();
    const mergedCells = viewOnly ? null : new Map();
    let sessionsWithUsage = 0;
    let firstAt, lastAt;
    for (const entry of entries.values()) {
      if (entry.cells.size === 0) continue;
      sessionsWithUsage++;
      if (entry.firstAt !== null && (firstAt === undefined || entry.firstAt < firstAt)) firstAt = entry.firstAt;
      if (entry.lastAt !== null && (lastAt === undefined || entry.lastAt > lastAt)) lastAt = entry.lastAt;
      for (const [date, byModel] of entry.cells) {
        if (!byDay.has(date)) byDay.set(date, emptyTotals());
        for (const [key, cell] of byModel) {
          all.add(entry, key, cell, byDay.get(date));
          if (!mergedCells) continue;
          const cellKey = `${date}\u0000${key}`;
          if (!mergedCells.has(cellKey)) mergedCells.set(cellKey, emptyTotals());
          sumInto(mergedCells.get(cellKey), cell);
        }
      }
    }
    return {
      ok: true,
      generatedAt: Date.now(),
      ...all.result(),
      sessions: entries.size,
      sessionsWithUsage,
      firstAt: firstAt ?? null,
      lastAt: lastAt ?? null,
      days: [...byDay.keys()].sort().map((date) => ({ date, ...byDay.get(date), total: totalOf(byDay.get(date)) })),
      cells: mergedCells && [...mergedCells.entries()].map(([cellKey, cell]) => {
        const [date, provider, model] = cellKey.split("\u0000");
        return { date, provider, model, ...cell };
      }),
    };
  }

  function calendarView(range, snapshot) {
    const { generatedAt: to, totals, models, workspaces } = snapshot;
    const days = snapshot.days.map((day) => {
      const midnight = new Date(`${day.date}T00:00:00`);
      const from = midnight.getTime();
      const next = midnight.setDate(midnight.getDate() + 1); // local days may be 23 or 25 hours
      return { ...day, from, to: Math.min(next, to) };
    });
    return { range, from: days[0]?.from ?? to, to, stepMs: DAY_MS, totals, models, workspaces, days };
  }

  function rollingView(range, window) {
    const { from, to, stepMs, count, bucket } = window;
    const days = Array.from({ length: count }, (_, i) => ({
      from: from + i * stepMs, to: Math.min(to, from + (i + 1) * stepMs), ...emptyTotals(),
    }));
    const selected = rollup();
    for (const [id, entry] of entries) {
      if (!entry.cells.size || entry.lastAt < from || entry.firstAt > to) continue;
      if (entry.points) {
        for (const [time, key, input, output, cacheRead, cacheWrite, reasoning] of entry.points) {
          const day = days[bucket(time)];
          if (day) selected.add(entry, key, { input, output, cacheRead, cacheWrite, reasoning, calls: 1 }, day);
        }
      } else if (needsPoints(entry, window)) {
        if (!failures.has(id) && !listingFailed) requested.add(id);
      } else {
        const day = days[bucket(entry.firstAt)];
        for (const models of entry.cells.values()) {
          for (const [key, cell] of models) selected.add(entry, key, cell, day);
        }
      }
    }
    for (const day of days) day.total = totalOf(day);
    const view = { range, from, to, stepMs, ...selected.result(), days };
    // Leave the rest of the local day blank, including on 23/25-hour days.
    if (range === "today") view.dayEnd = new Date(to).setHours(24, 0, 0, 0);
    return view;
  }

  const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

  async function statsHandler(url, res) {
    await loadIndex();
    const range = url.searchParams.get("range");
    const hasView = WINDOWS.has(range) || range === "today" || range === "all";
    const window = rollingWindow(range, Date.now());
    if (window && !listingFailed) {
      for (const [id, entry] of entries) {
        if (needsPoints(entry, window) && !failures.has(id)) requested.add(id);
      }
    }
    const scan = refresh();
    // Preserve cold-start behavior for old clients. Range callers can render
    // partial data after a short budget and retry while the single scan runs.
    if (scan && !hasView && !entries.size) await scan;
    else if (scan && hasView && (lastScanAt === -Infinity || requested.size)) {
      let timer;
      await Promise.race([scan, new Promise((resolve) => { timer = setTimeout(resolve, 150); })]);
      clearTimeout(timer);
    }
    // Only legacy clients and the all-time view need a whole-history rollup.
    const viewOnly = hasView && url.searchParams.get("viewOnly") === "1";
    const snapshot = viewOnly && window ? null : statsSnapshot(viewOnly);
    const response = viewOnly ? { ok: true, generatedAt: snapshot?.generatedAt ?? Date.now() } : snapshot;
    if (hasView) {
      const view = window ? rollingView(range, rollingWindow(range, response.generatedAt)) : calendarView(range, snapshot);
      response.view = view;
      if (requested.size) void refresh();
      if (requested.size || lastScanAt === -Infinity || catalog.size > entries.size + failures.size) view.indexing = true;
      const affected = [...failures.values()].filter(until => range === "all" || until >= view.from).length;
      if (affected) view.unreadableSessions = affected;
      if (listingFailed || affected) view.incomplete = true;
    }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify(response));
  }

  // ── 订阅额度（手动查询，快照缓存到 quotas.json） ────────────────────────────
  // 只覆盖订阅型 provider（deepseek 系按量计费，没有窗口额度，不查）：
  //   * openai-codex  → GET chatgpt.com/backend-api/wham/usage
  //     （credentials 记录 llm-pi-ai/openai-codex 的 access/accountId；必须走代理 + codex UA）
  //   * zai-coding-cn → GET open.bigmodel.cn/api/monitor/usage/quota/limit
  //     （credentials refs.ZAI_CODING_CN_API_KEY 的静态 key，国内直连）
  //   * minimax-cn → GET www.minimax.cn/v1/token_plan/remains（M Plan 官方额度接口）
  //     （credentials refs.MINIMAX_CN_API_KEY 的订阅 key，国内直连；只返回百分比，不返回次数）
  // 打开面板只读缓存。手动按卡查询；只有显式续期操作才允许刷新登录凭据。
  const QUOTA_VERSION = 3;
  const quotaFile = join(indexDir, "quotas.json");
  let quotaSnapshot = null;
  let quotaLoaded = false;
  const refreshFlights = new Map();
  const observations = new Map();
  // Network requests can start in the same millisecond or span a clock change.
  let sequence = 0;
  const nextObservation = () => ++sequence;

  const quotaInt = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");

  function credentialsPath() {
    return typeof dshHomePath === "function"
      ? dshHomePath(".credentials.yaml")
      : join(homedir(), ".dsh", ".credentials.yaml");
  }

  async function readCredentials() {
    try {
      return await readFile(credentialsPath(), "utf8");
    } catch {
      return null;
    }
  }

  /** refs.<name> 的值（本机 credentials 的 refs 段直接存 key 本值）。 */
  function refValue(text, name) {
    if (!text) return null;
    let inRefs = false;
    for (const line of text.split("\n")) {
      if (/^\S/.test(line)) { inRefs = line.startsWith("refs:"); continue; }
      if (!inRefs || /^\s*#/.test(line)) continue;
      const m = line.match(/^ {2}([^:]+): *(.*)$/);
      if (m !== null && m[1] === name) {
        const v = m[2].trim().replace(/^["']|["']$/g, "");
        return v === "" ? null : v;
      }
    }
    return null;
  }

  const networkError = (timedOut) => timedOut ? "网络不通：请求超时（12s）" : "网络请求失败，请稍后重试";

  function windowLabelFromSeconds(sec) {
    if (typeof sec !== "number" || !(sec > 0)) return "窗口";
    if (sec >= 6 * 86400 && sec <= 8 * 86400) return "周窗口（7 天）";
    if (sec < 2 * 86400) return `${Math.round(sec / 3600)} 小时窗口`;
    return `${Math.round(sec / 86400)} 天窗口`;
  }

  async function queryCodexQuota(payload, account, { strictIdentity = false } = {}) {
    const base = { plan: null, windows: [], note: null, error: null };
    const access = typeof payload?.access === "string" ? payload.access : null;
    const accountId = typeof payload?.accountId === "string" ? payload.accountId : null;
    const relogin = account.active
      ? "当前账号登录凭据已过期或失效：可点「续期当前账号」，或到设置 → 模型重新登录"
      : `账号「${account.displayName || account.label}」登录凭据已过期或失效，请检查登录状态（额度查询不会刷新令牌）`;
    if (accountId && accessExpired(payload)) return { ...base, status: "error", expired: true, errorKind: "auth", error: relogin };
    if (!access || !accountId) {
      return { ...base, status: "unconfigured", error: "未找到 Codex 登录凭据，请到设置 → 模型登录" };
    }
    const claimed = tokenAccountId(access);
    if (strictIdentity && claimed !== undefined && claimed !== accountId) return { ...base, status: "error", error: "登录凭据与账号不一致，请重新登录" };
    const { status, text, timedOut, errorKind, retryAfterMs } = await quotaRequest("https://chatgpt.com/backend-api/wham/usage", {
      proxy: codexProxy(), headers: codexAuthHeaders({ access, accountId }), ...(strictIdentity ? { responseMetadata: true } : {}),
    });
    const failure = { errorKind: status === 403 ? "blocked" : ["rate_limit", "auth", "server", "http", "timeout", "network"].includes(errorKind)
      ? errorKind : status === 429 ? "rate_limit" : status === 401 ? "auth"
        : status >= 500 ? "server" : status ? "http" : timedOut ? "timeout" : "network",
      ...(status === 429 && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}) };
    if (!status) return { ...base, ...failure, status: "error", error: networkError(timedOut) };
    if (status === 401 || status === 403) {
      return {
        ...base,
        ...failure,
        status: "error",
        ...(status === 401 ? { unauthorized: true } : {}),
        error: status === 401
          ? relogin
          : "被 Cloudflare/代理节点拦截（403）：跑一次 ~/.dsh/bin/ai-egress-guard.sh 换可用节点",
      };
    }
    let json;
    try { json = JSON.parse(text); } catch {
      return { ...base, ...failure, status: "error", error: `HTTP ${status}，响应不是 JSON（多半被代理/Cloudflare 拦截）` };
    }
    if (status !== 200 || !json?.rate_limit || typeof json.rate_limit !== "object" || Array.isArray(json.rate_limit)) {
      return { ...base, ...failure, status: "error", error: `HTTP ${status}：额度接口查询失败` };
    }
    const rl = json.rate_limit;
    const windows = [];
    // Additional model-specific limits are not mapped to DSH selections. If
    // present, their applicability is unknown and the automation must abstain.
    const additional = json.additional_rate_limits;
    let complete = rl.primary_window != null && (additional == null || (Array.isArray(additional) && additional.length === 0));
    for (const w of [rl.primary_window, rl.secondary_window]) {
      if (w == null) continue;
      if (typeof w !== "object" || Array.isArray(w) || !Number.isFinite(w.used_percent)
        || w.used_percent < 0 || w.used_percent > 100 || !Number.isSafeInteger(w.limit_window_seconds) || w.limit_window_seconds <= 0) {
        complete = false;
      }
      if (!Number.isFinite(w.used_percent)) continue;
      windows.push({
        label: windowLabelFromSeconds(w.limit_window_seconds),
        windowSeconds: Number.isSafeInteger(w.limit_window_seconds) ? w.limit_window_seconds : null,
        usedPercent: w.used_percent,
        detail: null,
        resetAfterSeconds: typeof w.reset_after_seconds === "number" ? w.reset_after_seconds : null,
        resetAt: typeof w.reset_at === "number" ? w.reset_at * 1000 : null,
      });
    }
    const notes = [];
    if (rl.limit_reached === true) notes.push("已达窗口上限");
    const creditsLeft = json.rate_limit_reset_credits?.available_count;
    if (typeof creditsLeft === "number" && creditsLeft > 0) notes.push(`储存的重置 ×${creditsLeft}`);
    return {
      ...base,
      status: "ok",
      plan: typeof json.plan_type === "string" ? json.plan_type : null,
      windows,
      complete,
      allowed: typeof rl.allowed === "boolean" ? rl.allowed : null,
      limitReached: typeof rl.limit_reached === "boolean" ? rl.limit_reached : null,
      note: notes.length > 0 ? notes.join(" · ") : null,
    };
  }

  // Account-scoped Codex catalog, never the configured or bundled model list.
  // No inference, usage replay or permissive fallback when admission is unknown.
  async function queryCodexCatalog(payload) {
    if (!payload?.access || !payload?.accountId || accessExpired(payload)) return null;
    const claimed = tokenAccountId(payload.access);
    if (claimed !== undefined && claimed !== payload.accountId) return null;
    const url = `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CATALOG_CLIENT_VERSION}`;
    const { status, text, timedOut, retryAfterMs } = await quotaRequest(url, { proxy: codexProxy(),
      headers: codexAuthHeaders(payload, CODEX_CATALOG_CLIENT_VERSION), responseMetadata: true });
    if (!status) return { errorKind: timedOut ? "timeout" : "network" };
    if (status === 429) return { errorKind: "rate_limit", retryAfterMs };
    if (status >= 500 && status < 600) return { errorKind: "server" };
    if (status !== 200) return null;
    try {
      const json = JSON.parse(text);
      if (!Array.isArray(json?.models)) return null;
      return json.models.filter((model) => model?.visibility === "list" && typeof model.slug === "string").map(({ slug }) => slug);
    } catch { return null; }
  }

  // Only the top-level active_until from this account-scoped endpoint is used;
  // quota reset times, JWT claims and billing fields are not subscription expiry.
  async function queryCodexSubscription(payload) {
    const base = { activeUntil: null, lastSuccessAt: null };
    const access = typeof payload?.access === "string" ? payload.access : null;
    const accountId = typeof payload?.accountId === "string" ? payload.accountId : null;
    if (!access || !accountId || accessExpired(payload)) return { ...base, status: "error" };
    const claimed = tokenAccountId(access);
    if (claimed !== undefined && claimed !== accountId) return { ...base, status: "error" };
    const url = new URL("https://chatgpt.com/backend-api/subscriptions");
    url.searchParams.set("account_id", accountId);
    try {
      const { status, text } = await quotaRequest(url.href, {
        proxy: codexProxy(), headers: ["User-Agent: codex_cli_rs/0.163.0", `Authorization: Bearer ${access}`, `chatgpt-account-id: ${accountId}`, "originator: pi"],
      });
      if (status !== 200) return { ...base, status: "error" };
      const json = JSON.parse(text);
      if (!json || typeof json !== "object" || Array.isArray(json) || !Object.hasOwn(json, "active_until")) return { ...base, status: "error" };
      if (json.active_until === null) return { ...base, status: "unavailable" };
      const value = json.active_until;
      // Accept only timestamp strings with an explicit time zone. Never forward arbitrary upstream text.
      const match = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(value);
      if (!match) return { ...base, status: "error" };
      const [, y, m, d, hour, minute, second, offsetHour, offsetMinute] = match;
      if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(offsetHour ?? 0) > 23 || Number(offsetMinute ?? 0) > 59) return { ...base, status: "error" };
      const year = Number(y), month = Number(m), day = Number(d);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
      if (!maxDay || day < 1 || day > maxDay) return { ...base, status: "error" };
      const time = Date.parse(value);
      if (!Number.isFinite(time)) return { ...base, status: "error" };
      return { status: "ok", activeUntil: new Date(time).toISOString(), lastSuccessAt: Date.now() };
    } catch { return { ...base, status: "error" }; }
  }

  async function queryGlmQuota() {
    const base = { plan: null, windows: [], note: null, error: null };
    const key = refValue(await readCredentials(), "ZAI_CODING_CN_API_KEY");
    if (!key) return { ...base, status: "unconfigured", error: "credentials refs 里没有 ZAI_CODING_CN_API_KEY" };
    const { status, text, timedOut } = await quotaRequest("https://open.bigmodel.cn/api/monitor/usage/quota/limit", {
      headers: [`Authorization: Bearer ${key}`],
    });
    if (!status) return { ...base, status: "error", error: networkError(timedOut) };
    let json;
    try { json = JSON.parse(text); } catch {
      return { ...base, status: "error", error: `HTTP ${status}，响应不是 JSON` };
    }
    if (json?.success !== true) {
      return {
        ...base,
        status: "error",
        error: `HTTP ${status}：智谱额度查询失败`,
      };
    }
    // 智谱 2026-07 改版后是积分制：usage=窗口积分上限，currentValue=已用，remaining=剩余；
    // unit=3 → 5 小时窗口、unit=6 → 周窗口；旧套餐 type 为 TOKENS_LIMIT，新版为 CREDIT_LIMIT。
    const UNIT_LABEL = { 3: "5 小时窗口", 6: "周窗口" };
    const windows = (Array.isArray(json.data?.limits) ? json.data.limits : [])
      .filter((l) => l?.type === "TOKENS_LIMIT" || l?.type === "CREDIT_LIMIT")
      .sort((a, b) => (a.unit ?? 0) - (b.unit ?? 0))
      .map((l) => ({
        label: UNIT_LABEL[l.unit] ?? `窗口（unit=${l.unit}）`,
        usedPercent: typeof l.percentage === "number" ? l.percentage : null,
        // Displayed used and remaining points can differ from the total by one.
        // Show the reported balance; the progress bar already reports usage.
        detail: l.usage > 0 ? `剩 ${quotaInt(l.remaining)} / ${quotaInt(l.usage)} 积分` : null,
        resetAfterSeconds: null,
        resetAt: typeof l.nextResetTime === "number" ? l.nextResetTime : null,
      }));
    return {
      ...base,
      status: "ok",
      plan: typeof json.data?.level === "string" ? json.data.level : null,
      windows,
      note: null,
    };
  }

  const glmIdentity = { id: "zai-coding-cn", label: "智谱 GLM Coding Pro", accountTag: null };
  const miniMaxIdentity = { id: "minimax-cn", label: "MiniMax M Plan", accountTag: null };
  const readMiniMaxKey = async () => refValue(await readCredentials(), "MINIMAX_CN_API_KEY");

  async function queryMiniMaxQuota(key) {
    const base = { plan: null, windows: [], note: null, error: null };
    const { status, text, timedOut } = await quotaRequest("https://www.minimax.cn/v1/token_plan/remains", {
      headers: [`Authorization: Bearer ${key}`, "Content-Type: application/json"],
    });
    if (status === 0) return { ...base, status: "error", error: networkError(timedOut) };
    let json;
    try { json = JSON.parse(text); } catch {
      return { ...base, status: "error", error: `HTTP ${status}，响应不是 JSON` };
    }
    if (json?.base_resp?.status_code !== 0) {
      const msg = typeof json?.base_resp?.status_msg === "string" ? json.base_resp.status_msg : "";
      return { ...base, status: "error", error: msg !== "" ? `MiniMax 接口：${msg}` : `HTTP ${status}` };
    }
    // M Plan 为固定窗口：interval=5 小时窗口、weekly=周窗口，两者都只给剩余百分比；
    // 次数字段在订阅 key 下恒为 0，不展示。status 字段：1=正常，其他值多为已达上限/受限。
    const entries = Array.isArray(json.model_remains) ? json.model_remains : [];
    const general = entries.find((m) => m?.model_name === "general") ?? entries[0];
    if (!general || typeof general !== "object") {
      return { ...base, status: "error", error: "接口没有返回额度窗口" };
    }
    const windows = [];
    // 5 小时窗口的起止是顶层 start_time/end_time；周窗口带 weekly_ 前缀。
    const pushWindow = (label, percentKey, endTime, remainsMs) => {
      const percent = general[percentKey];
      if (typeof percent !== "number") return;
      windows.push({
        label,
        usedPercent: Math.max(0, Math.min(100, Math.round(100 - percent))),
        detail: null,
        resetAfterSeconds: null,
        resetAt: typeof endTime === "number" ? endTime
          : typeof remainsMs === "number" ? Date.now() + remainsMs : null,
      });
    };
    pushWindow("5 小时窗口", "current_interval_remaining_percent", general.end_time,
      typeof general.remains_time === "number" ? general.remains_time * 1000 : null);
    pushWindow("周窗口（7 天）", "current_weekly_remaining_percent", general.weekly_end_time,
      typeof general.weekly_remains_time === "number" ? general.weekly_remains_time * 1000 : null);
    const notes = [];
    if (general.current_interval_status != null && general.current_interval_status !== 1) notes.push("5 小时窗口受限");
    if (general.current_weekly_status != null && general.current_weekly_status !== 1) notes.push("周窗口受限");
    return {
      ...base,
      status: "ok",
      plan: "M Plan",
      windows,
      note: notes.length > 0 ? notes.join(" · ") : null,
    };
  }

  const dshHome = typeof dshHomePath === "function" ? dshHomePath("") : join(homedir(), ".dsh");
  const quotaBase = () => ({ status: "pending", plan: null, windows: [], note: null, error: null });
  const subscriptionBase = () => ({ status: "pending", activeUntil: null, lastSuccessAt: null });
  const credentials = () => ctx.get?.("credentials");
  const canSwitch = () => canModifyCodex(credentials());
  // Local opt-in only, after every legacy writer has been migrated or disabled.
  const canRenew = async () => {
    if (!canSwitch()) return false;
    if (renewalEnabled !== undefined) return renewalEnabled === true;
    const path = join(indexDir, "codex-renewal-enabled");
    try {
      const info = await lstat(path);
      return info.isFile() && (info.mode & 0o077) === 0 && info.size === 8 && await readFile(path, "utf8") === "enabled\n";
    } catch { return false; }
  };
  const journal = createRenewalJournal(join(indexDir, "codex-renewal-attempts"));
  const activeOf = (accounts) => accounts.find((entry) => entry.account.active);
  const activeTagOf = (active) => accountTag(active?.payload?.accountId);
  const sameActive = (active, expected) => active?.id === expected.expectedActiveId && activeTagOf(active) === expected.expectedActiveAccountTag;
  let manualFlight = null;
  let renewing = false;

  function publicAccount({ id, providerId, account: { label, displayName, active, switchable } }) {
    return { id, providerId, label: "OpenAI Codex (ChatGPT)", account: { label, ...(displayName ? { displayName } : {}), active, switchable } };
  }

  function emptyQuotaSnapshot() {
    return { version: QUOTA_VERSION, queriedAt: null, providers: [] };
  }

  // Never attach an old card's result to a different account reusing its label.
  function cachedQuota(snapshot, id, tag) {
    return snapshot?.providers?.find((p) => p.id === id && p.accountTag === tag);
  }

  const codexIdentity = (entry) => ({ ...publicAccount(entry), accountTag: accountTag(entry.payload?.accountId) });

  // Use the host clock and the card's own successful quota read, not a batch or subscription timestamp.
  const OPEN_QUOTA_TTL = 10 * 60_000;
  function dueOnOpen(identity, cached) {
    if (identity.id !== glmIdentity.id && !(identity.account?.active && identity.accountTag)) return false;
    const last = cached?.lastSuccessAt;
    return !Number.isFinite(last) || last <= 0 || Date.now() - last >= OPEN_QUOTA_TTL;
  }

  // Discovery is local-only on every GET, including cached responses after a switch.
  async function currentQuotaSnapshot() {
    const accounts = await discoverCodexAccounts(dshHome);
    const identities = [...accounts.map(codexIdentity), glmIdentity];
    const renewable = await canRenew();
    if (await readMiniMaxKey()) identities.push(miniMaxIdentity);
    else if (!quotasClosed && quotaSnapshot?.providers.some((p) => p.id === miniMaxIdentity.id)) {
      quotaSnapshot = { ...quotaSnapshot, providers: quotaSnapshot.providers.filter((p) => p.id !== miniMaxIdentity.id) };
      await persistQuotas();
    }
    const snapshot = quotaSnapshot ?? emptyQuotaSnapshot();
    let eligible;
    if (renewable && snapshot.providers.some(p => p.authBlocked)) {
      try { eligible = auto.renewalGuard(accounts)?.backups; } catch { /* invalid roster: no automatic work */ }
    }
    const providers = identities.map((source) => {
      const { accountTag: tag, ...identity } = source;
      const { accountTag: _, ...cached } = cachedQuota(snapshot, identity.id, tag) ?? {};
      if (cached.authBlocked && !identity.account?.active && !terminalRepair(cached)) {
        if (!eligible?.some(e => e.id === identity.id)) cached.authRecovery = 'paused';
        else if (repairing?.id === identity.id && repairing.tag === tag) cached.authRecovery = repairing.phase;
        else cached.authRecovery ??= 'queued';
      }
      return { ...quotaBase(), ...cached, ...identity,
        ...(dueOnOpen(source, cached) ? { refreshOnOpen: true } : {}),
        ...(identity.providerId === "openai-codex" ? { accountTag: tag, subscription: cached.subscription ?? subscriptionBase() } : {}) };
    });
    const autoSwitch = auto.view(accounts, providers);
    if (autoSwitch.mode === 'on') {
      const warnings = accounts.filter(e => !e.account.active && autoSwitch.accountIds.includes(e.id)
        && !cardFor(e)?.authBlocked && renewalFailures.get(e.id)?.key === grantKey(e)).map(e => e.account.displayName || e.account.label);
      if (warnings.length) autoSwitch.status += ` · 备用账号续期未完成，请检查登录：${warnings.join('、')}`;
    }
    return { version: QUOTA_VERSION, networkUnavailable: snapshot.networkUnavailable === true, queriedAt: snapshot.queriedAt, canSwitch: canSwitch(), canRenew: renewable,
      autoSwitch, activeAccountTag: activeTagOf(activeOf(accounts)), providers };
  }

  // Coalesce overlapping writes; a slow rename must never overwrite a newer snapshot.
  let quotaWrite = null;
  let quotasClosed = false;
  function persistQuotas() {
    if (quotasClosed) return quotaWrite;
    return quotaWrite ??= (async () => {
      try {
        let snapshot;
        do {
          snapshot = quotaSnapshot;
          await writeQuotas(snapshot);
        } while (snapshot !== quotaSnapshot);
      } finally { quotaWrite = null; }
    })();
  }

  async function writeQuotas(snapshot) {
    const tmp = `${quotaFile}.${randomUUID()}.tmp`;
    try {
      await mkdir(indexDir, { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
      await rename(tmp, quotaFile);
    } catch {
      log("warn", "quota snapshot persist failed");
    } finally { await unlink(tmp).catch(() => {}); }
  }

  // Ranking hints only. Never reconstruct an authorization from a failed read.
  function rankingSnapshot({ plan, allowed, limitReached, complete, windows, lastSuccessAt }) {
    return { status: "ok", plan, allowed, limitReached, complete, windows, lastSuccessAt };
  }

  function upgradeQuota(card) {
    if (!card.id.startsWith("openai-codex:") || card.failureKind || card.status !== "stale") return card;
    if (typeof card.error === "string" && card.error.includes("登录凭据已过期")) {
      return { ...card, failureKind: "auth", authBlocked: true };
    }
    const failureKind = card.error === networkError(false) ? "network" : card.error === networkError(true) ? "timeout" : null;
    if (!failureKind) return card;
    // Old stale cards dropped flags. Infer only an ordering hint for unambiguous
    // Plus windows; the outer card remains stale and cannot authorize a switch.
    const migrated = { ...card, failureKind };
    if (card.plan === "plus" && card.accountTag && Number.isSafeInteger(card.lastSuccessAt)
        && card.lastSuccessAt > 0 && card.lastSuccessAt <= Date.now()
        && Array.isArray(card.windows) && card.windows.length === 2
        && [18000, 604800].every((seconds) => card.windows.some((w) => w?.windowSeconds === seconds
          && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent < 100))
        && !String(card.note).includes("已达窗口上限")) {
      migrated.lastGood = rankingSnapshot({ ...card, complete: true, allowed: true, limitReached: false });
    }
    return migrated;
  }

  async function loadQuotas() {
    try {
      const raw = JSON.parse(await readFile(quotaFile, "utf8"));
      if (raw?.version === QUOTA_VERSION && Array.isArray(raw.providers) && raw.providers.every((p) => typeof p?.id === "string")) {
        quotaSnapshot = { ...raw, providers: raw.providers.map(upgradeQuota) };
      }
    } catch (error) {
      if (error?.code !== "ENOENT") log("warn", "quota snapshot unreadable, ignoring");
    }
    quotaLoaded = true;
  }

  let quotaLoad = null;
  const ensureQuotas = () => quotaLoaded ? undefined : (quotaLoad ??= loadQuotas());

  const failedQuota = (error) => ({ ...quotaBase(), status: "error", error });
  const genericQuotaError = "额度查询失败，请稍后重试";
  async function queryActiveQuota(entry) {
    const { payload, account } = entry;
    const initial = await queryCodexQuota(payload, account, { strictIdentity: true }).catch(() => failedQuota(genericQuotaError));
    if (!initial.expired && !initial.unauthorized) return initial;
    let refreshed;
    try {
      if (!await canRenew()) throw new CodexRenewalError("unavailable");
      refreshed = await renewActiveCodex({ credentials: credentials(), expected: payload, refreshTokens, journal,
        onRenewing: (value) => { renewing = value; } });
    } catch (error) {
      if (error instanceof CodexRenewalError && error.kind === "conflict") throw new AccountSwitchError(error.message, 409);
      return failedQuota(error instanceof CodexRenewalError ? error.message : genericQuotaError);
    }
    const result = await queryCodexQuota(refreshed.payload, account, { strictIdentity: true }).catch(() => failedQuota(genericQuotaError));
    if (result.status === "ok") return result;
    if (refreshed.renewed) return failedQuota("登录已续期，额度暂未更新");
    return failedQuota(result.unauthorized || result.expired ? "额度补查失败，请稍后再查或到设置 → 模型重新登录" : result.error);
  }

  // Use request order, not completion order: a slow failed batch must not
  // reinstate an outage after a newer successful read (or vice versa).
  let networkOrder = 0;
  function networkStatus(order, unavailable) {
    if (quotasClosed || !Number.isSafeInteger(order) || order <= networkOrder) return;
    networkOrder = order;
    quotaSnapshot = { ...(quotaSnapshot ?? emptyQuotaSnapshot()), networkUnavailable: unavailable };
  }

  // Quota and subscription are independent observations. Always merge into the
  // latest card for this identity, not the snapshot from before the network call.
  function updateCard(identity, { quota, subscription, order = nextObservation(), manual = false }) {
    if (quotasClosed) return;
    const { id, accountTag: tag } = identity;
    const previous = observations.get(id);
    const scope = subscription ? "subscription" : "quota";
    if (previous && (previous.tag === tag ? previous[scope] : previous.latest) > order) return;
    const now = Date.now();
    const codex = id.startsWith("openai-codex:");
    const offline = quota?.errorKind === "network" || quota?.errorKind === "timeout";
    const responded = quota?.status === "ok" || (!offline && quota?.errorKind && !quota.expired);
    if (codex && responded) networkStatus(order, false);
    const snapshot = quotaSnapshot ?? emptyQuotaSnapshot();
    const cached = cachedQuota(snapshot, id, tag);
    let card;
    if (subscription) {
      const prior = cached?.subscription;
      const value = subscription.status !== "ok" && prior?.activeUntil && prior?.lastSuccessAt
        ? { status: "stale", activeUntil: prior.activeUntil, lastSuccessAt: prior.lastSuccessAt, reason: subscription.status }
        : subscription;
      card = { ...quotaBase(), ...cached, ...identity, subscription: value };
    } else {
      const { expired, unauthorized, errorKind, retryAfterMs, ...safe } = quota;
      card = { ...identity, ...safe };
      if (safe.status === "ok") card.lastSuccessAt = now;
      else if (cached?.lastSuccessAt) Object.assign(card, { status: "stale", plan: cached.plan,
        windows: cached.windows, note: cached.note, lastSuccessAt: cached.lastSuccessAt, staleAt: cached.lastSuccessAt,
        ...(cached.autoCooldownRetryAt != null ? { autoCooldownRetryAt: cached.autoCooldownRetryAt } : {}) });
      if (codex) {
        card.subscription = cached?.subscription ?? subscriptionBase();
        if (cached?.authRecoveredAt && !card.authRecoveredAt) {
          card.authRecoveredAt = cached.authRecoveredAt;
          card.authRecoveredVia = cached.authRecoveredVia;
        }
        if (safe.status !== "ok") {
          if (cached?.authAttemptAt) card.authAttemptAt ??= cached.authAttemptAt;
          if (cached?.authReviewAt) card.authReviewAt ??= cached.authReviewAt;
          card.lastFailureAt = now;
          card.failureKind = errorKind ?? "unknown";
          if (unauthorized || errorKind === "auth" || cached?.authBlocked) card.authBlocked = true;
          if (cached?.authRecovery && !card.authRecovery) card.authRecovery = cached.authRecovery;
          if (cached?.status === "ok") card.lastGood = rankingSnapshot(cached);
          else if (cached?.lastGood) card.lastGood = cached.lastGood;
        }
      }
    }
    const times = previous?.tag === tag ? previous : { tag };
    times[scope] = order;
    times.latest = Math.max(times.latest ?? 0, order);
    observations.set(id, times);
    quotaSnapshot = { ...snapshot, ...(manual && quota ? { queriedAt: now } : {}),
      providers: [...snapshot.providers.filter((p) => p.id !== id), card] };
    if (manual && quota && tag) auto.observeManualQuota?.(tag, quota);
    if (codex && quota && tag && (offline || responded)) return { order, tag, offline };
  }

  // Coalesce only equivalent requests: a slow all-Codex refresh must not lock
  // another provider, the subscription endpoint, or a credential transaction.
  function refreshCard(identity, scope, query) {
    const key = JSON.stringify([identity.id, identity.accountTag, scope]);
    if (refreshFlights.has(key)) return refreshFlights.get(key);
    const order = nextObservation();
    const flight = query().catch(() => scope === "subscription"
      ? { ...subscriptionBase(), status: "error" } : failedQuota(genericQuotaError))
      .then((result) => updateCard(identity, { [scope]: result, order, manual: true }))
      .finally(() => refreshFlights.delete(key));
    refreshFlights.set(key, flight);
    return flight;
  }

  async function refreshSelection(selection) {
    const jobs = [];
    // The legacy, bodyless owner POST explicitly refreshes quotas only, never
    // subscription dates or tokens. No GET (including ?refresh=1) uses this path.
    const { id, scope = "quota" } = selection ?? {};
    // Another window may already have refreshed, or the active account may have changed since GET.
    const skipFresh = (identity) => selection?.onOpen && !dueOnOpen(identity,
      cachedQuota(quotaSnapshot, identity.id, identity.accountTag));
    if (!selection || id === "codex-all" || validId(id)) {
      const accounts = await discoverCodexAccounts(dshHome);
      const entries = validId(id) ? accounts.filter((entry) => entry.id === id && activeTagOf(entry) === selection.accountTag) : accounts;
      if (!entries.length) throw new AccountSwitchError("Codex 账号已变化，请刷新后重试", 409);
      for (const entry of entries) {
        const identity = codexIdentity(entry);
        if (skipFresh(identity)) return;
        if (scope === 'quota' && repairing?.id === entry.id && repairing.tag === identity.accountTag) continue;
        jobs.push(refreshCard(identity, scope, () => scope === "subscription"
          ? queryCodexSubscription(entry.payload)
          : queryCodexQuota(entry.payload, entry.account, { strictIdentity: true })));
      }
    }
    if (!selection || id === glmIdentity.id) {
      if (skipFresh(glmIdentity)) return;
      jobs.push(refreshCard(glmIdentity, scope, queryGlmQuota));
    }
    if (!selection || id === miniMaxIdentity.id) {
      const key = await readMiniMaxKey();
      if (key) jobs.push(refreshCard(miniMaxIdentity, scope, () => queryMiniMaxQuota(key)));
      else if (selection) throw new AccountSwitchError("未配置 MiniMax 订阅", 409);
    }
    const results = (await Promise.all(jobs)).filter(Boolean);
    // Parallel reads have no meaningful completion sequence. A response from
    // any Codex account in this batch rules out a shared outage for the batch.
    if (results.every((r) => r.offline) && new Set(results.map((r) => r.tag)).size >= 2) {
      networkStatus(Math.max(...results.map((r) => r.order)), true);
    }
    await persistQuotas();
  }

  function jsonRoute(res, status, payload) {
    res.writeHead(status, JSON_HEADERS);
    res.end(JSON.stringify(payload));
  }

  async function quotasRoute(req, res) {
    await ensureQuotas();
    if (req.method === "POST") {
      const legacy = !Object.hasOwn(req.headers, "x-usage-lite-action");
      if (!legacy) authorizeAction(req, "refresh-quota");
      const selection = await actionRequestBody(req, validRefreshBody, legacy);
      if (legacy && selection) throw new AccountSwitchError("缺少明确操作确认请求头", 403);
      await refreshSelection(selection);
    }
    return jsonRoute(res, 200, { ok: true, ...await currentQuotaSnapshot() });
  }

  let switchingAccount = false;

  const runSwitch = (body, queryQuota = queryCodexQuota) => switchCodexAccount({ dshHome, ...body, discover: discoverCodexAccounts,
    queryQuota, credentials: credentials(), refreshTokens, journal });

  const autoLogger = diagnosticLogger ?? createCodexAutoLogger({ path: join(indexDir, "diagnostics", "codex-auto.log.jsonl") });
  let lastDiagnosticWarning = 0;
  const auto = createCodexAuto({
    onDiagnostic: async (event) => {
      if (!await autoLogger.log(event) && Date.now() - lastDiagnosticWarning >= 300_000) {
        lastDiagnosticWarning = Date.now();
        log("warn", "Codex auto diagnostics unavailable; account switching continues");
      }
    },
    statePath: join(indexDir, "codex-auto-switch.json"),
    accounts: () => discoverCodexAccounts(dshHome),
    credentials,
    supported: () => canSwitch() && typeof credentials()?.readRecord === "function"
      && typeof ctx.get?.("agentDefaultModel")?.currentSelection === "function" && typeof ctx.get?.("agents")?.list === "function",
    models: () => codexModelsForHost(ctx),
    queryQuota: (payload, account) => queryCodexQuota(payload, account, { strictIdentity: true }),
    queryCatalog: queryCodexCatalog,
    cachedProviders: () => quotaSnapshot?.providers ?? [],
    nextObservation,
    isOffline: () => quotaSnapshot?.networkUnavailable === true,
    onNetworkUnavailable(order) {
      networkStatus(order, true);
      void persistQuotas();
    },
    observeQuota: (entry, quota, order) => {
      updateCard(codexIdentity(entry), { quota, order });
      void persistQuotas();
    },
    onAuthSwitched(entry) {
      // Quarantine synchronously before the replacement standby is elected.
      // A committed handoff is direct evidence. Historical and quota-only
      // failures must first be confirmed against the current saved grant.
      const departed = { ...entry, account: { ...entry.account, active: false } };
      updateCard(codexIdentity(departed), { quota: authError() });
      void persistQuotas();
      repairs.set(entry.id, grantKey(entry));
      setImmediate(() => { void maintainBackups(); });
    },
    trySwitch: async (body) => {
      if (switchingAccount || manualFlight) return null;
      switchingAccount = true;
      try {
        const order = nextObservation();
        const result = await runSwitch(body, async (payload, account) => {
          const quota = await queryCodexQuota(payload, account, { strictIdentity: true });
          auto.recordSwitchQuota(payload, quota);
          return quota;
        });
        // A prepared quota was observed earlier; do not advance its freshness
        // or overwrite a newer manual observation merely because we used it.
        if (!body.preparedQuota) {
          updateCard({ id: result.id, accountTag: accountTag(result.accountId) }, { quota: result.quota, order });
          void persistQuotas();
        }
        return result;
      } finally { switchingAccount = false; }
    },
  });

  // Keep maintenance out of the switch fast path. One backup per pass; the
  // durable rotation journal also prevents replay after a crash or reload.
  const renewalFailures = new Map();
  const grantKey = ({ payload }) => createHash('sha256').update(JSON.stringify([
    payload.accountId, payload.access, payload.refresh, payload.expires,
  ])).digest('hex');
  const repairs = new Map();
  const cardFor = entry => cachedQuota(quotaSnapshot, entry.id, activeTagOf(entry));
  const authError = authRecovery => ({ ...failedQuota('登录已失效，已暂停参与调度'), errorKind: 'auth', authRecovery });
  let nextRenewal = 0, maintaining = false, repairing = null;

  const reviewDelay = 5 * 60_000;
  const terminalRepair = card => ['reauthorize', 'invalid', 'unavailable'].includes(card?.authRecovery);
  const reviewOnly = card => ['verify', 'uncertain'].includes(card?.authRecovery);
  function reviewDue(card, now) {
    if (!card?.authBlocked || terminalRepair(card)) return false;
    const at = card.authReviewAt ?? (reviewOnly(card) ? card.lastFailureAt + reviewDelay : 0);
    return !Number.isFinite(at) || at <= now;
  }

  // A cached failure is never permission to rotate a possibly replaced grant.
  // After an attempt, this same probe may clear quarantine, but cannot rotate again.
  async function checkBackup(target, phase) {
    const order = nextObservation();
    const quota = await queryCodexQuota(target.payload, target.account, { strictIdentity: true })
      .catch(() => ({ ...failedQuota(genericQuotaError), errorKind: 'network' }));
    const fresh = auto.renewalGuard(await discoverCodexAccounts(dshHome))?.backups.find(e => e.id === target.id);
    const card = cardFor(target);
    if (quotasClosed || !sameGrant(target.payload, fresh?.payload) || !card?.authBlocked
        || terminalRepair(card) || observations.get(target.id)?.quota > order) return false;
    const invalid = quota.unauthorized === true || quota.expired === true;
    if (invalid && !phase && !reviewOnly(card)) return true;
    let result;
    if (quota.status === 'ok') {
      result = { ...quota, authRecoveredAt: Date.now(), authRecoveredVia: phase === 'verify' ? 'renewal' : 'check' };
    } else {
      const retry = ['network', 'timeout', 'server', 'rate_limit', 'blocked', 'http'].includes(quota.errorKind);
      const authRecovery = invalid ? 'invalid' : !retry ? 'unavailable' : phase || 'queued';
      result = { ...quota, authRecovery, authReviewAt: Date.now() + Math.max(reviewDelay, quota.retryAfterMs || 0) };
    }
    if (updateCard(codexIdentity(target), { quota: result, order })) auto.observeManualQuota(activeTagOf(target), quota);
    await persistQuotas();
    return false;
  }

  async function maintainBackups() {
    const now = Date.now();
    if (maintaining || quotasClosed || switchingAccount || manualFlight) return;
    const scheduled = !(nextRenewal > now && nextRenewal - now <= reviewDelay);
    if (!repairs.size && !scheduled && !quotaSnapshot?.providers.some(p => reviewDue(p, now))) return;
    maintaining = true;
    try {
      if (!await canRenew()) { repairs.clear(); return; }
      const entries = await discoverCodexAccounts(dshHome);
      const guard = auto.renewalGuard(entries);
      if (!guard) { repairs.clear(); return; }
      if (switchingAccount || manualFlight || quotasClosed) return;
      for (const [id, key] of repairs) {
        if (!guard.backups.some(e => e.id === id && grantKey(e) === key && cardFor(e)?.authBlocked
            && !terminalRepair(cardFor(e)) && !reviewOnly(cardFor(e)))) repairs.delete(id);
      }
      const urgent = guard.backups.find(e => repairs.has(e.id));
      const pending = guard.backups.filter(e => reviewDue(cardFor(e), now))
        .sort((a, b) => (cardFor(a).authReviewAt || 0) - (cardFor(b).authReviewAt || 0))[0];
      if (quotaSnapshot?.networkUnavailable) return;
      if (!urgent && !pending && !scheduled) return;
      if (scheduled) nextRenewal = now + reviewDelay;
      const target = urgent ?? pending ?? guard.backups.filter(e => accessExpired(e.payload, now + 86_400_000)
        && !cardFor(e)?.authBlocked && renewalFailures.get(e.id)?.key !== grantKey(e))
        .sort((a, b) => Number(a.payload.expires) - Number(b.payload.expires))[0];
      if (!target) return;
      const active = activeOf(entries);
      const tag = activeTagOf(target);
      const card = cardFor(target);
      const blocked = !!card?.authBlocked;
      if (blocked) {
        const phase = reviewOnly(card) ? card.authRecovery : null;
        repairing = { id: target.id, tag, phase: phase || 'checking' };
        if (!urgent && !await checkBackup(target, phase)) return;
        if (phase || !await canRenew() || quotasClosed) return;
        repairing.phase = 'renewing';
      }
      let attemptedAt;
      try {
        await renewBackup({ dshHome, id: target.id, expectedTargetAccountTag: tag, authFailure: blocked,
          expectedActiveId: active.id, expectedActiveAccountTag: activeTagOf(active),
          discover: discoverCodexAccounts, credentials: credentials(), journal,
          refreshTokens: async token => {
            attemptedAt = Date.now();
            return refreshTokens(token);
          },
          beforeRefresh() {
            if (quotaSnapshot?.networkUnavailable) throw new AccountSwitchError("等待网络恢复", 409);
            guard.beforeRefresh();
            if (switchingAccount || manualFlight || quotasClosed || (blocked && (!cardFor(target)?.authBlocked
                || terminalRepair(cardFor(target)) || reviewOnly(cardFor(target))))) throw new AccountSwitchError('账号状态已变化', 409);
          },
        }, target.payload);
      } catch (error) {
        if (error?.status === 409) return;
        repairs.delete(target.id);
        if (blocked) {
          const phase = !target.payload.refresh ? 'unavailable'
            : error instanceof CodexRenewalError && error.kind === 'rejected' ? 'reauthorize'
            : attemptedAt || error instanceof CodexRenewalError && error.kind === 'unknown' ? 'uncertain' : 'unavailable';
          updateCard(codexIdentity(target), { quota: { ...authError(phase), authAttemptAt: attemptedAt,
            authReviewAt: Date.now() + reviewDelay } });
          await persistQuotas();
        } else renewalFailures.set(target.id, { key: grantKey(target) });
        log('warn', `Codex backup renewal requires attention: ${tag.slice(0, 8)}`);
        return;
      }
      repairs.delete(target.id);
      renewalFailures.delete(target.id);
      log('info', `Codex backup renewed: ${tag.slice(0, 8)}`);
      if (blocked) {
        repairing.phase = 'verify';
        updateCard(codexIdentity(target), { quota: { ...authError('verify'), authAttemptAt: attemptedAt,
          authReviewAt: Date.now() + reviewDelay } });
        await persistQuotas();
        const fresh = auto.renewalGuard(await discoverCodexAccounts(dshHome))?.backups
          .find(e => e.id === target.id && activeTagOf(e) === tag);
        if (fresh && !quotasClosed) await checkBackup(fresh, 'verify');
      }
    } catch { log('warn', 'Codex backup maintenance unavailable'); }
    finally { maintaining = false; repairing = null; }
  }

  const egress = createCodexEgress({ home: dshHome, sleep: recoverySleep });
  ctx.effect(() => registerTimelineBudget(ctx), "dsh-usage-lite: Timeline input budget");
  ctx.effect(() => registerCodexRecovery(ctx, auto, { egress, sleep: recoverySleep }),
    "dsh-usage-lite: Codex recovery");
  ctx.effect(() => registerCodexAutoTool(ctx, {
    getView: async () => { await ensureQuotas(); return currentQuotaSnapshot(); },
    configure: async (body) => { await ensureQuotas(); await auto.configure(body); return currentQuotaSnapshot(); },
  }), "dsh-usage-lite: Codex auto agent tool");

  function authorizeOwner(req, peer) {
    const headers = req.headers ?? {};
    const site = headers["sec-fetch-site"];
    if (site === "cross-site" || (req.method === "POST" && site !== undefined && site !== "same-origin")) {
      throw new AccountSwitchError("拒绝跨来源请求", 403);
    }
    if (headers.origin !== undefined) {
      try {
        const origin = new URL(headers.origin);
        if (headers.origin !== origin.origin || !["http:", "https:"].includes(origin.protocol)) throw new Error();
      } catch { throw new AccountSwitchError("拒绝跨来源请求", 403); }
    }
    // Older WebServer versions omit the Peer: use the Host's own admission
    // checks in that case. Never replace a Peer supplied by the carrier.
    if (peer == null) {
      const admission = ctx.get?.("connection")?.admit?.(req);
      if (admission?.rejection === 403) throw new AccountSwitchError("拒绝跨来源请求", 403);
      peer = admission?.peer;
    }
    if (peer == null) throw new AccountSwitchError("请先登录 DSH", 401);
    if (peer.principal?.kind !== "owner") throw new AccountSwitchError("仅 DSH 所有者可访问账号额度", 403);
  }

  function authorizeAction(req, action) {
    const headers = req.headers ?? {};
    if (headers["x-usage-lite-action"] !== action) throw new AccountSwitchError("缺少明确操作确认请求头", 403);
    if (typeof headers["content-type"] !== "string" || !/^application\/json(?:\s*;|\s*$)/i.test(headers["content-type"])) throw new AccountSwitchError("请求必须使用 application/json", 415);
  }

  const validId = (value) => typeof value === "string" && value.startsWith("openai-codex:") && value.length <= 512;
  const validTag = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const matchesKeys = (body, keys) => body && typeof body === "object" && !Array.isArray(body)
    && Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key));
  const validRefreshBody = (body) => (matchesKeys(body, ["id", "scope"]) && body.scope === "quota"
    && ["codex-all", glmIdentity.id, miniMaxIdentity.id].includes(body.id))
    || (matchesKeys(body, ["id", "scope", "accountTag"]) && validId(body.id) && validTag(body.accountTag)
      && ["quota", "subscription"].includes(body.scope))
    || (body?.onOpen === true && body.scope === "quota" && (
      (matchesKeys(body, ["id", "scope", "onOpen"]) && body.id === glmIdentity.id)
      || (matchesKeys(body, ["id", "scope", "accountTag", "onOpen"]) && validId(body.id) && validTag(body.accountTag))));
  const validManualBody = (body) => matchesKeys(body, ["expectedActiveId", "expectedActiveAccountTag"])
    && validId(body.expectedActiveId) && validTag(body.expectedActiveAccountTag);
  const validSwitchBody = (body) => matchesKeys(body, ["id", "expectedActiveId", "expectedActiveAccountTag", "confirmed"])
    && body.confirmed === true && validId(body.id) && ((body.expectedActiveId === null && body.expectedActiveAccountTag === null)
      || (validId(body.expectedActiveId) && validTag(body.expectedActiveAccountTag)));
  const validAutoBody = (body) => (matchesKeys(body, ["operation"]) && ["disable", "resume"].includes(body.operation))
    || (matchesKeys(body, ["operation", "accountIds", "rosterTag"]) && body.operation === "enable" && validTag(body.rosterTag)
      && Array.isArray(body.accountIds) && body.accountIds.length >= 2 && body.accountIds.length <= MAX_ROSTER
      && body.accountIds.every(validId) && new Set(body.accountIds).size === body.accountIds.length)
    || (matchesKeys(body, ["operation", "accountId", "expectedRevision"]) && body.operation === "remove"
      && validId(body.accountId) && (body.expectedRevision === null || typeof body.expectedRevision === "string"))
    || (matchesKeys(body, ["operation", "accountId", "rosterTag", "expectedRevision"]) && body.operation === "enroll"
      && validId(body.accountId) && validTag(body.rosterTag) && (body.expectedRevision === null || typeof body.expectedRevision === "string"));

  function actionRequestBody(req, validate, allowEmpty = false, maxBytes = 4096) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      let done = false;
      const chunks = [];
      const finish = (error, body) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req.removeListener("data", data);
        req.removeListener("end", end);
        req.removeListener("error", aborted);
        req.removeListener("aborted", aborted);
        if (error) { req.resume?.(); reject(error); } else resolve(body);
      };
      const data = (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) return finish(new AccountSwitchError("请求体过大", 413));
        chunks.push(Buffer.from(chunk));
      };
      const aborted = () => finish(new AccountSwitchError("请求体读取失败", 400));
      const end = () => {
        if (allowEmpty && bytes === 0) return finish(null, null);
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!validate(body)) throw new Error();
          finish(null, body);
        } catch { finish(new AccountSwitchError("无效的账号操作参数，请刷新后重试", 400)); }
      };
      const timer = setTimeout(() => finish(new AccountSwitchError("请求体读取超时", 408)), 5000);
      req.on("data", data);
      req.on("end", end);
      req.on("error", aborted);
      req.on("aborted", aborted);
    });
  }

  async function manualQuotaRoute(req, res) {
    authorizeAction(req, "renew-codex");
    const expected = await actionRequestBody(req, validManualBody);
    if (!await canRenew()) throw new AccountSwitchError("当前环境未启用 Codex 自动续期，请到设置 → 模型重新登录", 503);
    if (switchingAccount) throw new AccountSwitchError("正在切换 Codex 账号，请稍后再查询", 409);
    if (manualFlight && (manualFlight.expected.expectedActiveId !== expected.expectedActiveId
      || manualFlight.expected.expectedActiveAccountTag !== expected.expectedActiveAccountTag)) {
      throw new AccountSwitchError("当前 Codex 账号已变化，请刷新后重试", 409);
    }
    if (!manualFlight) {
      const promise = (async () => {
        await ensureQuotas();
        const active = activeOf(await discoverCodexAccounts(dshHome));
        if (!sameActive(active, expected)) throw new AccountSwitchError("当前 Codex 账号已变化，请刷新后重试", 409);
        const order = nextObservation();
        const quota = await queryActiveQuota(active);
        if (!sameActive(activeOf(await discoverCodexAccounts(dshHome)), expected)) {
          throw new AccountSwitchError("当前 Codex 账号已变化，请刷新后重试", 409);
        }
        updateCard(codexIdentity(active), { quota, order, manual: true });
        await persistQuotas();
      })().finally(() => { manualFlight = null; });
      manualFlight = { expected, promise };
    }
    await manualFlight.promise;
    const snapshot = await currentQuotaSnapshot();
    if (snapshot.activeAccountTag !== expected.expectedActiveAccountTag
      || snapshot.providers.find((provider) => provider.account?.active)?.id !== expected.expectedActiveId) {
      throw new AccountSwitchError("当前 Codex 账号已变化，请刷新后重试", 409);
    }
    return jsonRoute(res, 200, { ok: true, ...snapshot });
  }

  async function accountSwitchRoute(req, res) {
    authorizeAction(req, "switch-account");
    const body = await actionRequestBody(req, validSwitchBody);
    if (!canSwitch()) throw new AccountSwitchError("当前环境不支持安全切换 Codex 账号", 503);
    if (switchingAccount || manualFlight) throw new AccountSwitchError("已有 Codex 账号操作正在进行，请稍候", 409);
    switchingAccount = true;
    try {
      await ensureQuotas();
      const order = nextObservation();
      const guard = auto.prepareManual();
      const { strict, ...callbacks } = guard;
      const result = await runSwitch({ ...body, ...callbacks }, strict
        ? (payload, account) => queryCodexQuota(payload, account, { strictIdentity: true }).catch(() => ({ status: "error" }))
        : queryCodexQuota);
      // Credentials are already committed. Cache writes remain best-effort.
      const identity = { id: result.id, accountTag: accountTag(result.accountId) };
      updateCard(identity, { quota: result.quota, order, manual: true });
      void auto.tick();
      await persistQuotas();
      const view = await currentQuotaSnapshot();
      if (view.activeAccountTag !== identity.accountTag || view.providers.find((p) => p.account?.active)?.id !== result.id) {
        throw new AccountSwitchError("切换后当前账号再次发生变化，请刷新核对", 409);
      }
      return jsonRoute(res, 200, { ok: true, message: result.message, ...view });
    } finally { switchingAccount = false; }
  }

  async function codexAutoRoute(req, res) {
    authorizeAction(req, "auto-switch");
    // Allow a full roster of 64-character snapshot aliases plus IDs and JSON framing.
    const body = await actionRequestBody(req, validAutoBody, false, 512 + MAX_ROSTER * 80);
    await ensureQuotas();
    await auto.configure(body);
    return jsonRoute(res, 200, { ok: true, ...await currentQuotaSnapshot() });
  }

  ctx.effect(() => {
    const tick = async () => {
      await ensureQuotas();
      if (await egress.blocked() || quotasClosed) return;
      await auto.tick();
      await maintainBackups();
    };
    const unschedule = scheduleCodexAutoTick(tick);
    void tick();
    return () => {
      quotasClosed = true;
      auto.stop();
      unschedule();
      // Drain writes already queued, but never hold teardown on a slow remote call.
      return quotaWrite ?? undefined;
    };
  }, "dsh-usage-lite: Codex auto switch lifecycle");

  ctx.effect(() => {
    // 装载：读快照并预热一次扫描，让首次打开页面就有数据。
    void loadIndex().then(() => refresh());
    return async () => {
      controller.abort();
      if (persistTimer !== null) { clearTimeout(persistTimer); persistTimer = null; }
      await scanning;
      await writing;
      if (dirty) await persistNow().catch(() => {});
    };
  }, "dsh-usage-lite: index lifecycle");

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: ROUTE_PREFIX,
    auth: "required",
    handler: async (req, res, peer) => {
      const url = new URL(req.url ?? "/", "http://local");
      if (req.method === "GET" && url.pathname === `${ROUTE_PREFIX}/stats`) return statsHandler(url, res);
      if (req.method === "GET" && url.pathname === `${ROUTE_PREFIX}/health`) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, at: Date.now() }));
        return;
      }
      const path = url.pathname.slice(ROUTE_PREFIX.length);
      const key = `${req.method} ${path}`;
      if (["GET /quotas", "GET /quotas/renewal-status", "POST /quotas/refresh", "POST /quotas/renew", "POST /accounts/auto-switch", "POST /accounts/switch"].includes(key)) {
        try {
          authorizeOwner(req, peer);
          if (key === "GET /quotas" || key === "POST /quotas/refresh") return await quotasRoute(req, res);
          if (key === "GET /quotas/renewal-status") return jsonRoute(res, 200, { ok: true, renewing });
          if (key === "POST /quotas/renew") return await manualQuotaRoute(req, res);
          if (key === "POST /accounts/auto-switch") return await codexAutoRoute(req, res);
          return await accountSwitchRoute(req, res);
        } catch (error) {
          return jsonRoute(res, error instanceof AccountSwitchError ? error.status : 500, {
            ok: false, error: error instanceof AccountSwitchError ? error.message : "账号额度操作失败，请刷新后核对",
            ...(error instanceof AccountSwitchError && error.code ? { code: error.code } : {}),
          });
        }
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    },
  }), "dsh-usage-lite: stats route");

  log("info", "host half loaded");
}
