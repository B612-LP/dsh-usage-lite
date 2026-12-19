import timers from "node:timers/promises";
import { CODEX_KEY, accountTag, oauthPayload } from "./codex-renewal.mjs";

const MAX_WAIT = 2_000, MAX_RETRIES = 4;

// pi-ai's bare message plus a short Retry-After is different from proof
// of a full account. Never derive a delay from free-form provider text.
function shortLimit(failure) {
  return failure.status === 429 && failure.code === "RATE_LIMIT"
    && failure.message === "You have hit your ChatGPT usage limit."
    && failure.providerRetryAfterMs !== undefined;
}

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

export function registerCodexRecovery(ctx, auto) {
  if (typeof ctx.on !== "function") return;
  // DSH snapshots each chunk before dispatching its failure. The turn signal
  // survives that copy; match the session and failure as well. Never infer the
  // source account from the active grant *after* a slow failure.
  const failed = new WeakMap(), attempts = new WeakMap();
  const lifetime = new AbortController();
  let disposed = false, gate;
  const readGrant = async () => oauthPayload(await ctx.get("credentials").readRecord(CODEX_KEY));

  // Share server deadlines across sessions using the newly activated grant.
  // A successful handoff itself has no delay. Only a real 429 opens the gate.
  async function settle(request, window, delay, state, policy, signal) {
    const now = Date.now();
    if (!policy || !Number.isFinite(policy.maxDelayMs) || state.retries >= MAX_RETRIES
        || !Number.isSafeInteger(delay) || delay <= 0 || delay > Math.min(MAX_WAIT, policy.maxDelayMs)
        || now + delay >= window.until) return false;
    if (policy.mode !== "always" && !(policy.mode === "normal" && policy.retryableCodes.includes("RATE_LIMIT")
        && state.retries < policy.maxRetries)) return false;
    state.retries++;
    if (gate?.window !== window) gate = { window, until: 0 };
    const current = gate;
    current.until = Math.max(current.until, now + delay);
    const cancel = AbortSignal.any([signal, lifetime.signal]);
    while (!cancel.aborted && current === gate && current.until < window.until) {
      const remaining = current.until - Date.now();
      if (remaining > MAX_WAIT) return false;
      if (remaining > 0) {
        await timers.setTimeout(remaining, undefined, { signal: cancel });
        continue;
      }
      const grant = await readGrant();
      if (cancel.aborted || current !== gate || auto.fingerprint(grant) !== request.sourceFingerprint
          || auto.handoffWindow(request) !== window) return false;
      // Another worker can extend the deadline even during the credential read.
      if (current.until > Date.now()) continue;
      current.until = Date.now() + 150;
      auto.recordHandoffRetry?.(request.sourceTag, Date.now() - now);
      return true;
    }
    return false;
  }

  const stream = ctx.on("llm/stream", (options, next) => {
    if (options.provider !== "openai-codex" || !options.sessionId || !options.signal) return next();
    const { signal, sessionId, model } = options;
    const request = { sessionId, model };
    failed.set(signal, request);
    const iterable = next();
    return (async function* () {
      let sourceTag;
      try {
        const grant = await readGrant();
        request.sourceFingerprint = auto.fingerprint(grant);
        sourceTag = accountTag(grant?.accountId);
      } catch { /* Never obstruct a model request for an unavailable observer. */ }
      for await (const chunk of iterable) {
        // Only the failing model request may be retried. Never replay a
        // partially emitted tool call or duplicate already-visible output.
        if (chunk.type === "tool-call-delta" || chunk.blockType === "tool-call" || chunk.block?.type === "tool-call"
            || (chunk.type === "text-delta" && chunk.text) || (chunk.block?.type === "text" && chunk.block.text)) sourceTag = null;
        if (sourceTag && chunk.type === "finish" && chunk.reason?.kind === "error" && chunk.reason.failure) {
          const { code, status, requestId } = chunk.reason.failure;
          const delay = shortLimit(chunk.reason.failure) ? chunk.reason.failure.providerRetryAfterMs : undefined;
          Object.assign(request, { sourceTag, code, status, requestId, delay, evidence: classify(chunk.reason.failure) });
        }
        yield chunk;
      }
    })();
  }, { prepend: true });
  const error = ctx.on("agent/request-error", async ({ agent, signal, turn, step, provider, failure, retryPolicy }, next) => {
    const request = failed.get(signal);
    if (!request?.sourceTag || disposed || provider !== "openai-codex" || signal.aborted
        || (agent?.session?.id ?? agent?.id) !== request.sessionId || request.code !== failure?.code
        || request.status !== failure?.status || request.requestId !== failure?.requestId) return next();
    failed.delete(signal);
    const evidence = classify(failure);
    const previous = attempts.get(agent);
    if (!evidence || request.evidence?.reason !== evidence.reason || request.evidence.confirmed !== evidence.confirmed
        || (previous?.turn === turn && previous.step > step)) return next();
    const state = previous?.turn === turn && previous.step === step ? previous : { turn, step, retries: 0 };
    attempts.set(agent, state);
    try {
      const { sourceTag, sourceFingerprint, model, delay } = request;
      const window = shortLimit(failure) && auto.handoffWindow?.(request);
      // The first failure may belong to a different session that started
      // *after* the commit. It must not probe or rotate the new account.
      if (window) {
        state.attempted = true;
        if (delay === failure.providerRetryAfterMs && await settle(request, window, delay, state, retryPolicy, signal)
            && attempts.get(agent) === state) return { kind: "retry" };
      } else if (!state.attempted) {
        state.attempted = true;
        const ok = await auto.recover({ sourceTag, sourceFingerprint, model, ...evidence, signal });
        if (ok && !disposed && !signal.aborted) return { kind: "retry" };
      }
    } catch { /* Preserve the original error and normal retry policy. */ }
    return next();
  }, { prepend: true });
  return () => { disposed = true; lifetime.abort(); error?.(); stream?.(); };
}
