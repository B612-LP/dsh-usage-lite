// Pure policy: callers must provide fresh, account-bound quota from the current
// check, and restrict candidate identities to the user's approved allowlist.
const FIVE_HOURS = 18_000;
const SEVEN_DAYS = 604_800;
export const CODEX_AUTO_PLUS_SWITCH_AT = 80;
// Preserve the existing optional 5-hour gate for Pro Lite targets.
export const CODEX_AUTO_PRO_LITE_FIVE_HOUR_LIMIT = 90;
const PLUS = "plus";
const PRO_LITE = "prolite";

// Read raw durations, never formatted labels or estimated reset times. `complete`
// is the parser's assertion that no malformed provider windows were omitted.
function openWindows(quota, plan, { exhaustedPlusSource = false } = {}) {
  if ((plan !== PLUS && plan !== PRO_LITE) || quota?.plan !== plan
      || quota.status !== "ok" || quota.complete !== true || !Array.isArray(quota.windows)) return null;
  // Only the active Plus may be exhausted; flags must still be a coherent pair.
  // An open pair at 100 is accepted because provider percentages may be rounded.
  const open = quota.allowed === true && quota.limitReached === false;
  const exhausted = exhaustedPlusSource && plan === PLUS
    && quota.allowed === false && quota.limitReached === true;
  if (!open && !exhausted) return null;
  const windows = new Map();
  for (const window of quota.windows) {
    const { windowSeconds: seconds, usedPercent: percent } = window ?? {};
    const permittedExhaustion = exhaustedPlusSource && plan === PLUS && seconds === FIVE_HOURS && percent === 100;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || windows.has(seconds)
        || !Number.isFinite(percent) || percent < 0 || (percent >= 100 && !permittedExhaustion)) return null;
    windows.set(seconds, percent);
  }
  if (!windows.has(SEVEN_DAYS) || (plan === PLUS && !windows.has(FIVE_HOURS))) return null;
  if (exhausted && windows.get(FIVE_HOURS) !== 100) return null;
  return windows;
}

export function codexAutoTargetEligible(quota, plan) {
  const windows = openWindows(quota, plan);
  const limit = plan === PLUS ? CODEX_AUTO_PLUS_SWITCH_AT : CODEX_AUTO_PRO_LITE_FIVE_HOUR_LIMIT;
  return windows !== null && (!windows.has(FIVE_HOURS) || windows.get(FIVE_HOURS) < limit);
}

function activeDecision(quota) {
  const plan = quota?.plan;
  const windows = openWindows(quota, plan, { exhaustedPlusSource: true });
  if (!windows) return "active-unavailable";
  if (plan === PRO_LITE) return "recovery";
  return windows.get(FIVE_HOURS) >= CODEX_AUTO_PLUS_SWITCH_AT ? "threshold" : "unchanged";
}

export function codexAutoIntent(activeQuota) {
  const decision = activeDecision(activeQuota);
  return decision === "threshold" || decision === "recovery" ? decision : null;
}

const validId = (id) => typeof id === "string" && id.trim().length > 0;

export function pickCodexAutoTarget({ active, activeQuota, candidates } = {}) {
  if (!validId(active?.id)) return { target: null, reason: "active-unavailable" };
  const reason = activeDecision(activeQuota);
  if (reason === "active-unavailable" || reason === "unchanged") return { target: null, reason };

  let fallback = null;
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const { id, quota } = candidate ?? {};
    if (!validId(id) || id === active.id) continue;
    if (codexAutoTargetEligible(quota, PLUS)) return { target: { id, quota }, reason };
    if (reason === "threshold" && !fallback && codexAutoTargetEligible(quota, PRO_LITE)) {
      fallback = { id, quota };
    }
  }
  return fallback ? { target: fallback, reason } : { target: null, reason: "no-target" };
}
