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
        const record = await ctx.get("credentials").readRecord(CODEX_KEY);
        sourceTag = accountTag(oauthPayload(record)?.accountId);
      } catch { /* Never obstruct a model request for an unavailable observer. */ }
      for await (const chunk of iterable) {
        if (sourceTag && chunk.type === "finish" && chunk.reason?.kind === "error" && chunk.reason.failure) {
          const { code, status, requestId } = chunk.reason.failure;
          Object.assign(request, { sourceTag, code, status, requestId, confirmed: exhaustion(chunk.reason.failure) });
        }
        yield chunk;
      }
    })();
  }, { prepend: true });
  const error = ctx.on("agent/request-error", async ({ agent, signal, turn, step, provider, failure }, next) => {
    const request = failed.get(signal);
    if (!request?.sourceTag || disposed || provider !== "openai-codex" || signal.aborted
        || agent?.session?.id !== request.sessionId || request.code !== failure?.code
        || request.status !== failure?.status || request.requestId !== failure?.requestId) return next();
    failed.delete(signal);
    const confirmed = request.confirmed;
    const previous = attempts.get(agent);
    if (confirmed == null || confirmed !== exhaustion(failure) || (previous?.turn === turn && previous?.step === step)) return next();
    attempts.set(agent, { turn, step });
    try {
      const ok = await auto.recover({ sourceTag: request.sourceTag, model: request.model, confirmed, signal });
      if (ok && !disposed && !signal.aborted) return { kind: "retry" };
    } catch { /* Preserve the original error and normal retry policy. */ }
    return next();
  }, { prepend: true });
  return () => { disposed = true; error?.(); stream?.(); };
}
