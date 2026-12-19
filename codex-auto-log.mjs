// Local, best-effort diagnostics. Never serialize arbitrary caller data or errors.
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, resolve } from "node:path";

const TYPES = new Set(["check-start", "check-end", "check-skipped", "quota", "candidate-excluded", "switch-attempt", "switch-result", "handoff-retry", "error", "schedule"]);
const ENUMS = {
  reason: new Set(["busy", "disposed", "configuring", "unsupported", "state-unreadable", "mode-off", "mode-paused", "not-enrolled", "hold", "current-unavailable", "no-models", "active-account", "recovery-requires-plus", "weekly-requires-plus", "weekly-threshold", "no-target-wait", "identity-mismatch", "missing-access", "access-expired", "quota-unavailable", "quota-unauthorized", "plan-mismatch", "incomplete", "blocked", "invalid-windows", "missing-window", "exhausted", "threshold", "catalog-unavailable", "model-unavailable", "source-changed", "state-changed", "commit-precondition", "no-target", "usage", "candidate-wait", "prolite", "auth", "rate_limit", "rate-limit-server", "network", "clock-rollback", "clock-invalid"]),
  phase: new Set(["active", "candidate", "revalidation", "validate-target", "catalog", "commit", "check"]),
  status: new Set(["ok", "error", "unavailable", "unauthorized", "other"]),
  plan: new Set(["plus", "prolite", "other", "unknown"]),
  intent: new Set(["threshold", "recovery", "weekly", "exhausted", "auth"]),
  outcome: new Set(["ready", "switched", "deferred", "rejected", "failed", "no-target", "hold", "current-unavailable", "not-enrolled", "no-models"]),
  category: new Set(["quota-query", "account-switch", "unexpected", "state-read", "state-write", "catalog-query"]),
};

function safeEvent(event) {
  if (!event || typeof event !== "object" || !TYPES.has(event.type)) return null;
  const record = { at: new Date().toISOString(), type: event.type };
  if (typeof event.account === "string" && /^[a-f0-9]{12}$/.test(event.account)) record.account = event.account;
  if (event.type === "schedule" && Number.isSafeInteger(event.nextAt) && event.nextAt >= 0 && event.nextAt <= 8640000000000000) record.nextAt = event.nextAt;
  if (event.type === "handoff-retry" && Number.isSafeInteger(event.waitMs) && event.waitMs >= 0 && event.waitMs <= 10_000) record.waitMs = event.waitMs;
  if (event.type === "switch-attempt") {
    for (const [key, max] of [["weeklyRemaining", 100], ["resetInSeconds", 605100], ["score", 100]]) {
      const value = event[key];
      if (value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max)) record[key] = value;
    }
    if (event.fallbackReason === null || new Set(["ineligible", "plan-not-ranked", "invalid-now", "missing-reset", "invalid-reset", "reset-not-future", "reset-too-far"]).has(event.fallbackReason)) {
      record.fallbackReason = event.fallbackReason;
    }
  }
  for (const [key, values] of Object.entries(ENUMS)) if (values.has(event[key])) record[key] = event[key];
  for (const key of ["complete", "allowed", "limitReached"]) {
    if (typeof event[key] === "boolean" || event[key] === null) record[key] = event[key];
  }
  if (Array.isArray(event.windows)) {
    const windows = [];
    for (const item of event.windows.slice(0, 4)) {
      const seconds = item?.windowSeconds;
      const used = item?.usedPercent;
      if (Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 31_536_000
          && typeof used === "number" && Number.isFinite(used) && used >= 0 && used <= 100) {
        windows.push({ windowSeconds: seconds, usedPercent: used });
      }
    }
    record.windows = windows;
  }
  return record;
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const uid = () => typeof process.getuid === "function" ? process.getuid() : null;
function secureFile(stat) {
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600 && (uid() === null || stat.uid === uid());
}
async function inspectFile(file) {
  try {
    const stat = await fs.lstat(file);
    if (!secureFile(stat)) throw new Error("unsafe file");
    return stat;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
async function secureDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid() !== null && stat.uid !== uid())) throw new Error("unsafe directory");
}

/**
 * createCodexAutoLogger({ path, maxBytes = 262144, backups = 3 })
 * log(event) resolves false on rejection/IO failure, never throws; flush waits for
 * this instance's queued writes. A private 0600 lock serializes cooperating
 * processes, including rotation. An abandoned lock disables logging until it is
 * manually removed, rather than risking concurrent writes to credentials data.
 */
export function createCodexAutoLogger(options = {}) {
  let file, maxBytes, backups;
  try {
    if (typeof options.path !== "string" || !options.path) throw new Error("invalid path");
    file = resolve(options.path);
    maxBytes = options.maxBytes ?? 256 * 1024;
    backups = options.backups ?? 3;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > 16 * 1024 * 1024
        || !Number.isSafeInteger(backups) || backups < 1 || backups > 10) throw new Error("invalid limits");
  } catch { return { log: async () => false, flush: async () => {} }; }
  const directory = dirname(file);
  const lockPath = `${file}.lock`;
  let pending = 0;
  let queue = Promise.resolve();

  async function append(line) {
    await secureDirectory(directory);
    let lock;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        lock = await fs.open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        await delay(10);
      }
    }
    if (!lock) return false;
    try {
      if (!secureFile(await lock.stat())) throw new Error("unsafe lock");
      const existing = await inspectFile(file);
      const bytes = Buffer.byteLength(line);
      if (bytes > maxBytes || (existing && existing.size > maxBytes)) return false;
      if (existing && existing.size + bytes > maxBytes) {
        // Validate all destinations before moving anything; never follow links.
        for (let i = 1; i <= backups; i++) {
          const backup = await inspectFile(`${file}.${i}`);
          if (backup && backup.size > maxBytes) return false;
        }
        for (let i = backups - 1; i >= 1; i--) {
          try { await fs.rename(`${file}.${i}`, `${file}.${i + 1}`); }
          catch (error) { if (error?.code !== "ENOENT") throw error; }
        }
        await fs.rename(file, `${file}.1`);
      }
      const handle = await fs.open(file, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        if (!secureFile(await handle.stat())) throw new Error("unsafe file");
        await handle.writeFile(line, "utf8");
      } finally { await handle.close(); }
      return true;
    } finally {
      await lock.close();
      await fs.unlink(lockPath);
    }
  }

  return {
    log(event) {
      try {
        const record = safeEvent(event);
        if (!record || pending >= 1024) return Promise.resolve(false);
        const line = `${JSON.stringify(record)}\n`;
        pending++;
        const operation = queue.then(() => append(line)).catch(() => false);
        queue = operation.then(() => { pending--; });
        return operation;
      } catch { return Promise.resolve(false); }
    },
    flush() { return queue.then(() => {}); },
  };
}
