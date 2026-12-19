import { CODEX_KEY, accountTag, oauthPayload } from "./codex-renewal.mjs";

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
  let disposed = false;
  const stream = ctx.on("llm/stream", (options, next) => {
    if (options.provider !== "openai-codex" || !options.sessionId || !options.signal) return next();
    const { signal, sessionId, model } = options;
    const request = { sessionId, model };
    failed.set(signal, request);
    const iterable = next();
    return (async function* () {
      let sourceTag;
      try {
        const grant = oauthPayload(await ctx.get("credentials").readRecord(CODEX_KEY));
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
          Object.assign(request, { sourceTag, code, status, requestId, evidence: classify(chunk.reason.failure) });
        }
        yield chunk;
      }
    })();
  }, { prepend: true });
  const error = ctx.on("agent/request-error", async ({ agent, signal, turn, step, provider, failure }, next) => {
    const request = failed.get(signal);
    if (!request?.sourceTag || disposed || provider !== "openai-codex" || signal.aborted
        || (agent?.session?.id ?? agent?.id) !== request.sessionId || request.code !== failure?.code
        || request.status !== failure?.status || request.requestId !== failure?.requestId) return next();
    failed.delete(signal);
    const evidence = classify(failure);
    const previous = attempts.get(agent);
    if (!evidence || request.evidence?.reason !== evidence.reason || request.evidence.confirmed !== evidence.confirmed
        || (previous?.turn === turn && previous.step >= step)) return next();
    attempts.set(agent, { turn, step });
    try {
      const { sourceTag, sourceFingerprint, model } = request;
      const ok = await auto.recover({ sourceTag, sourceFingerprint, model, ...evidence, signal });
      if (ok && !disposed && !signal.aborted) return { kind: "retry" };
    } catch { /* Preserve the original error and normal retry policy. */ }
    return next();
  }, { prepend: true });
  return () => { disposed = true; error?.(); stream?.(); };
}
