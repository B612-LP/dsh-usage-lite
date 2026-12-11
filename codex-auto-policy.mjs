// Pure policy: callers must provide fresh, account-bound quota from the current
// check, and restrict candidate identities to the user's approved allowlist.
const FIVE_HOURS = 18_000;
const SEVEN_DAYS = 604_800;
export const CODEX_AUTO_PLUS_SWITCH_AT = 80;
export const CODEX_AUTO_PLUS_WEEKLY_RESERVE = 5;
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
    const permittedExhaustion = exhaustedPlusSource && plan === PLUS && percent === 100
      && (seconds === FIVE_HOURS || seconds === SEVEN_DAYS);
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || windows.has(seconds)
        || !Number.isFinite(percent) || percent < 0 || (percent >= 100 && !permittedExhaustion)) return null;
    windows.set(seconds, percent);
  }
  if (!windows.has(SEVEN_DAYS) || (plan === PLUS && !windows.has(FIVE_HOURS))) return null;
  if (exhausted && windows.get(FIVE_HOURS) !== 100 && windows.get(SEVEN_DAYS) !== 100) return null;
  return windows;
}

// Manual switching while automation is on requires both Plus reserves, regardless
// of the automatic switch reason. Never infer a missing window or provider flag.
export function codexManualPlusQuotaReason(quota) {
  if (quota?.status !== "ok" || quota.plan !== PLUS || quota.complete !== true || !Array.isArray(quota.windows)) return "unavailable";
  const windows = new Map();
  for (const w of quota.windows) {
    const seconds = w?.windowSeconds, percent = w?.usedPercent;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || windows.has(seconds)
        || !Number.isFinite(percent) || percent < 0 || percent > 100) return "unavailable";
    windows.set(seconds, percent);
  }
  if (!windows.has(FIVE_HOURS) || !windows.has(SEVEN_DAYS)) return "unavailable";
  const flagsValid = (quota.allowed === true && quota.limitReached === false)
    || (quota.allowed === false && quota.limitReached === true);
  if (!flagsValid) return "unavailable";
  if (windows.get(FIVE_HOURS) >= CODEX_AUTO_PLUS_SWITCH_AT) return "five-hour";
  if (100 - windows.get(SEVEN_DAYS) <= CODEX_AUTO_PLUS_WEEKLY_RESERVE) return "weekly";
  if (quota.allowed !== true || quota.limitReached !== false
      || [...windows.values()].some((percent) => percent >= 100)) return "unavailable";
  return null;
}

export function codexAutoTargetEligible(quota, plan) {
  const windows = openWindows(quota, plan);
  const limit = plan === PLUS ? CODEX_AUTO_PLUS_SWITCH_AT : CODEX_AUTO_PRO_LITE_FIVE_HOUR_LIMIT;
  return windows !== null && (!windows.has(FIVE_HOURS) || windows.get(FIVE_HOURS) < limit);
}

// Revalidate against a freshly calculated reason immediately before switching.
export function codexAutoTargetEligibleForReason(quota, reason) {
  if (codexAutoTargetEligible(quota, PLUS)) {
    if (reason === "weekly") {
      const week = quota.windows.find((window) => window.windowSeconds === SEVEN_DAYS);
      return 100 - week.usedPercent > CODEX_AUTO_PLUS_WEEKLY_RESERVE;
    }
    return reason === "threshold" || reason === "exhausted" || reason === "recovery";
  }
  return (reason === "threshold" || reason === "exhausted")
    && codexAutoTargetEligible(quota, PRO_LITE);
}

function activeDecision(quota) {
  const plan = quota?.plan;
  const windows = openWindows(quota, plan, { exhaustedPlusSource: true });
  if (!windows) return "active-unavailable";
  if (plan === PRO_LITE) return "recovery";
  if (quota.allowed === false && windows.get(SEVEN_DAYS) === 100) return "exhausted";
  if (windows.get(FIVE_HOURS) >= CODEX_AUTO_PLUS_SWITCH_AT) return "threshold";
  return 100 - windows.get(SEVEN_DAYS) <= CODEX_AUTO_PLUS_WEEKLY_RESERVE ? "weekly" : "unchanged";
}

export function codexAutoIntent(activeQuota) {
  const decision = activeDecision(activeQuota);
  return decision === "active-unavailable" || decision === "unchanged" ? null : decision;
}

const validId = (id) => typeof id === "string" && id.trim().length > 0;
const MAX_TIME = 8_640_000_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WEEK_RESET_MS = SEVEN_DAYS * 1000 + 5 * 60 * 1000;
const validTime = (time) => Number.isSafeInteger(time) && time >= 0 && time <= MAX_TIME;

// Scoring is advisory and never grants eligibility. All times are epoch milliseconds.
// Unknown timing remains eligible, but ranks after every candidate with a score.
export function codexAutoWeeklyRanking(quota, now = Date.now()) {
  const result = (weeklyRemaining, fallbackReason, resetInSeconds = null, score = null) =>
    ({ weeklyRemaining, resetInSeconds, score, fallbackReason });
  if (!codexAutoTargetEligible(quota, quota?.plan)) return result(null, "ineligible");
  const week = quota.windows.find((window) => window.windowSeconds === SEVEN_DAYS);
  const weeklyRemaining = 100 - week.usedPercent;
  if (quota.plan !== PLUS) return result(weeklyRemaining, "plan-not-ranked");
  if (!validTime(now)) return result(weeklyRemaining, "invalid-now");
  if (week.resetAt == null) return result(weeklyRemaining, "missing-reset");
  if (!validTime(week.resetAt)) return result(weeklyRemaining, "invalid-reset");
  const remainingMs = week.resetAt - now;
  if (remainingMs <= 0) return result(weeklyRemaining, "reset-not-future");
  if (remainingMs > MAX_WEEK_RESET_MS) return result(weeklyRemaining, "reset-too-far");
  return result(weeklyRemaining, null, remainingMs / 1000,
    Math.max(0, weeklyRemaining - CODEX_AUTO_PLUS_WEEKLY_RESERVE) * Math.min(1, DAY_MS / remainingMs));
}

export function pickCodexAutoTarget({ active, activeQuota, candidates, now = Date.now() } = {}) {
  if (!validId(active?.id)) return { target: null, reason: "active-unavailable" };
  const reason = activeDecision(activeQuota);
  if (reason === "active-unavailable" || reason === "unchanged") return { target: null, reason };

  let bestPlus = null;
  let bestReservePlus = null;
  let bestProLite = null;
  const better = (ranked, best) => !best || (ranked.score !== null
    && (best.score === null || ranked.score > best.score));
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const { id, quota } = candidate ?? {};
    if (!validId(id) || id === active.id || !codexAutoTargetEligibleForReason(quota, reason)) continue;
    if (quota.plan === PLUS) {
      const ranking = codexAutoWeeklyRanking(quota, now);
      const hasSpendable = ranking.weeklyRemaining > CODEX_AUTO_PLUS_WEEKLY_RESERVE;
      // If no Plus has spendable quota, retain the original weekly score as a
      // low-quota fallback. Unknown times stay eligible behind known scores.
      const score = hasSpendable || ranking.score === null ? ranking.score
        : ranking.weeklyRemaining * Math.min(1, DAY_MS / (ranking.resetInSeconds * 1000));
      const ranked = { target: { id, quota }, score };
      if (hasSpendable) {
        if (better(ranked, bestPlus)) bestPlus = ranked;
      } else if (better(ranked, bestReservePlus)) bestReservePlus = ranked;
    } else if (!bestProLite) {
      bestProLite = { target: { id, quota } };
    }
  }
  const best = bestPlus ?? bestReservePlus ?? bestProLite;
  return best ? { target: best.target, reason } : { target: null, reason: "no-target" };
}
