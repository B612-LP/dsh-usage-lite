import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const POLL_MS = 2_000;
const MAX_WAIT_MS = 15 * 60_000;
const MAX_STATE_BYTES = 8192;

// Read a single atomic snapshot, never follow a link or wait on a FIFO.
async function readSnapshot(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_STATE_BYTES || (info.mode & 0o022)
        || (process.getuid && info.uid !== process.getuid())) return null;
    const bytes = Buffer.alloc(MAX_STATE_BYTES + 1);
    const { bytesRead } = await file.read(bytes);
    return bytesRead === info.size ? JSON.parse(bytes.toString("utf8", 0, bytesRead)) : null;
  } finally {
    await file.close();
  }
}

function waiting(state, now) {
  // Guard v4 uses Unix seconds. Match its panel's 180 s freshness window;
  // polling normally takes 5 s offline / 30 s otherwise, plus probe time.
  if (state?.version !== 4 || typeof state.node !== "string" || !state.node.trim()
      || !Number.isFinite(state.checked_at) || state.checked_at <= 0
      || !Number.isFinite(state.success_at) || state.success_at < 0 || state.success_at > now / 1000) return false;
  const age = now / 1000 - state.checked_at;
  if (age < 0 || age > 180) return false;
  // A read-only offline check need not have changed the live selector.
  return state.status === "local_offline"
    || (state.node === "REJECT" && (state.status === "blocked" || state.status === "scanning"));
}

// home is the DSH data root. "ready" only releases the advisory wait; it is
// never an authorization to change the route or bypass the production proxy.
export function createCodexEgress({ home = join(homedir(), ".dsh"), now = () => Date.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }), readState = readSnapshot } = {}) {
  const path = join(home, "state", "ai-egress.json");
  const stopped = new AbortController();

  async function wait({ signal, deadline = now() + MAX_WAIT_MS, onWait } = {}) {
    const cancel = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
    while (!cancel.aborted) {
      if (!Number.isFinite(deadline) || now() >= deadline) return "timeout";
      let state;
      try { state = await readState(path); } catch { /* Missing or corrupt guard: use normal transport policy. */ }
      if (cancel.aborted) return "aborted";
      const time = now();
      if (time >= deadline) return "timeout";
      if (!waiting(state, time)) return "ready";
      onWait?.();
      onWait = undefined;
      try { await sleep(Math.min(POLL_MS, deadline - time), cancel); }
      catch (error) { if (!cancel.aborted) throw error; }
    }
    return "aborted";
  }
  // Scheduled maintenance skips this tick rather than stacking timers.
  async function blocked() {
    if (stopped.signal.aborted) return true;
    try { return waiting(await readState(path), now()); }
    catch { return false; }
  }
  return { wait, blocked, dispose: () => stopped.abort() };
}
