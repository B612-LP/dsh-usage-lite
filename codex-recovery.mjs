import { setTimeout as delay } from "node:timers/promises";
import { CODEX_KEY, accountTag, oauthPayload } from "./codex-renewal.mjs";

const MAX_WAIT = 15 * 60_000;
const timeoutCode = "CODEX_EGRESS_TIMEOUT";

// pi-ai turns *all* HTTP 429s into the same friendly text. That text
// warrants checking the source window, but is not proof of exhaustion.
function exhaustion(failure) {
  if (failure.status != null && ![402, 429].includes(failure.status)) return null;
  const message = typeof failure.message === "string" ? failure.message.trim() : "";
  if (/^Codex error: You have reached your usage limit\.$/i.test(message)) return false;
  if (/^usage_limit_reached$/i.test(failure.code) || /^(?:Codex error: |(?:HTTP )?429[: ]+)?usage_limit_reached\b/i.test(message)
      || /"(?:code|type)"\s*:\s*"usage_limit_reached"/.test(message)) return true;
  if (/^You have hit your ChatGPT usage limit(?: \([^()\n]+ plan\))?\.(?: Try again in ~?\d+ min\.)?$/i.test(message)) return false;
  return null;
}

// Only unambiguous token failures can bypass a fresh source check. In
// particular, a generic AUTH or "invalid API key" label is not proof.
function classify(failure) {
  const confirmed = exhaustion(failure);
  if (confirmed != null) return { reason: "exhausted", confirmed };
  if (failure.status != null && failure.status !== 401) return null;
  if (["RATE_LIMIT", "QUOTA", "NETWORK", "TIMEOUT", "ABORTED"].includes(failure.code)) return null;
  const message = typeof failure.message === "string" ? failure.message : "";
  const invalidated = /\b(?:(?:invalidated|revoked|expired) (?:oauth |access )token|(?:oauth |access )?token (?:has been |was |is )?(?:invalidated|revoked|expired))\b/i;
  const tokenCode = /\b(?:access_|oauth_)?token_(?:invalidated|revoked|expired)\b/i;
  if (invalidated.test(message) || tokenCode.test(message) || tokenCode.test(failure.code)) {
    return { reason: "auth", confirmed: true };
  }
  return failure.status === 401 ? { reason: "auth", confirmed: false } : null;
}

export function registerCodexRecovery(ctx, auto, { egress, now = () => Date.now(), maxWait = MAX_WAIT,
  sleep = (ms, signal) => delay(ms, undefined, { signal }) } = {}) {
  if (typeof ctx.on !== "function") return;
  // DSH snapshots each chunk before dispatching its failure. The turn signal
  // survives that copy; match the session and failure as well. Never infer the
  // source account from the active grant *after* a slow failure.
  const failed = new WeakMap(), attempts = new WeakMap(), deadlines = new WeakMap();
  const lifetime = new AbortController();
  // DSH keeps its turn signal across retries. Only start the clock when we
  // actually wait, and release it on a completed step, not on each retry.
  async function gate(signal) {
    if (!egress) return "ready";
    const deadline = deadlines.get(signal) ?? now() + maxWait;
    let waited = false;
    const result = await egress.wait({ signal, deadline, onWait() {
      waited = true;
      deadlines.set(signal, deadline);
    } });
    return result === "ready" && waited ? "resumed" : result;
  }
  // This callback is owned by a shared recovery. No individual session's
  // signal/deadline may abort other sessions that are still waiting.
  async function pause(ms, signal) {
    let waited = false;
    if (egress && await egress.wait({ signal, onWait() { waited = true; } }) !== "ready") return false;
    if (waited) return true;
    await sleep(ms, signal);
    return !signal.aborted && (!egress || await egress.wait({ signal }) === "ready");
  }
  const stream = ctx.on("llm/stream", (options, next) => {
    if (options.provider !== "openai-codex" || options.purpose != null || !options.sessionId || !options.signal) return next();
    const { signal, sessionId, model } = options;
    const request = { sessionId, model };
    failed.set(signal, request);
    return (async function* () {
      const state = await gate(signal);
      if (state === "timeout" || state === "aborted") {
        const aborted = state === "aborted";
        const failure = aborted ? { code: "ABORTED", message: "Codex 请求已取消" }
          : { code: timeoutCode, message: "等待 Codex 出口恢复超时，未发送请求" };
        yield { type: "finish", reason: { kind: aborted ? "aborted" : "error", failure } };
        return;
      }
      let sourceTag;
      try {
        const grant = oauthPayload(await ctx.get("credentials").readRecord(CODEX_KEY));
        request.sourceFingerprint = auto.fingerprint(grant);
        sourceTag = accountTag(grant?.accountId);
      } catch { /* Never obstruct a model request for an unavailable observer. */ }
      if (egress && (signal.aborted || lifetime.signal.aborted)) {
        yield { type: "finish", reason: { kind: "aborted", failure: { code: "ABORTED", message: "Codex 请求已取消" } } };
        return;
      }
      for await (const chunk of next()) {
        if (chunk.type === "finish" && chunk.reason?.kind !== "error") deadlines.delete(signal);
        // Only the failing model request may be retried. Never replay a
        // partially emitted tool call or duplicate already-visible output.
        if (chunk.type === "tool-call-delta" || chunk.blockType === "tool-call" || chunk.block?.type === "tool-call"
            || (chunk.type === "text-delta" && chunk.text) || (chunk.block?.type === "text" && chunk.block.text)) sourceTag = null;
        if (sourceTag && chunk.type === "finish" && chunk.reason?.kind === "error" && chunk.reason.failure) {
          const { code, status, requestId } = chunk.reason.failure;
          Object.assign(request, { sourceTag, code, status, requestId, evidence: classify(chunk.reason.failure) });
        }
        yield chunk;
      }
    })();
  }, { prepend: true });
  async function recover({ agent, signal, turn, step }, provider, failure, next) {
    const request = failed.get(signal);
    if (provider === "openai-codex" && failure?.code === timeoutCode) return;
    if (!request?.sourceTag || lifetime.signal.aborted || provider !== "openai-codex" || signal.aborted
        || (agent?.session?.id ?? agent?.id) !== request.sessionId || request.code !== failure?.code
        || request.status !== failure?.status || request.requestId !== failure?.requestId) return next();
    failed.delete(signal);
    const evidence = classify(failure);
    if (!evidence) {
      if (!["TRANSPORT", "NETWORK", "TIMEOUT"].includes(failure.code)) return next();
      const state = await gate(signal);
      if (state === "ready") return next();
      if (state === "resumed" && !signal.aborted && !lifetime.signal.aborted) return { kind: "retry" };
      return;
    }
    const previous = attempts.get(agent);
    if (request.evidence?.reason !== evidence.reason || request.evidence.confirmed !== evidence.confirmed
        || (previous?.turn === turn && previous.step >= step)) return next();
    attempts.set(agent, { turn, step });
    const state = await gate(signal);
    if (state === "timeout" || state === "aborted") return;
    const deadline = deadlines.get(signal) ?? now() + maxWait;
    const timeout = new AbortController();
    const cancel = AbortSignal.any([signal, lifetime.signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), Math.max(0, deadline - now()));
    try {
      const { sourceTag, sourceFingerprint, model } = request;
      const result = await auto.recoverRequest({ sourceTag, sourceFingerprint, model, ...evidence, signal: cancel, deadline }, pause);
      if (cancel.aborted || result === "stop" || now() >= deadline) return;
      if (result === "retry") {
        deadlines.set(signal, deadline);
        return { kind: "retry" };
      }
    } catch { if (cancel.aborted) return; }
    finally { clearTimeout(timer); }
    return next();
  }
  // request-finish also runs on success. Never discard a completion or retry a cancellation.
  const finish = ctx.on("agent/request-finish", (event, next) => {
    if (event.reason?.kind !== "error" || !event.reason.failure) return next();
    return recover(event, event.config?.provider, event.reason.failure, next);
  }, { prepend: true });
  // Older DSH releases only emit request-error. Both paths consume the same attempt.
  const legacy = ctx.on("agent/request-error", (event, next) =>
    recover(event, event.provider, event.failure, next), { prepend: true });
  return () => { lifetime.abort(); egress?.dispose(); legacy?.(); finish?.(); stream?.(); };
}
