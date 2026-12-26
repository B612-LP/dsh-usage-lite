// Cached data is advisory. Only a fresh, account-bound observation can authorize a target.
const FIVE = 18_000;
const WEEK = 604_800;
const DAY_MS = 86_400_000;
const FULL_WEEK_SCORE = 100 / 7;
const UNSTARTED_THRESHOLD_MS = 6.9 * DAY_MS;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;

function windowsOf(quota, plan) {
  if (!['plus', 'prolite'].includes(plan) || quota?.plan !== plan || quota.status !== 'ok'
      || quota.unauthorized || quota.complete !== true || !Array.isArray(quota.windows)) return null;
  if (!(quota.allowed === true && quota.limitReached === false)
      && !(quota.allowed === false && quota.limitReached === true)) return null;
  const windows = new Map();
  for (const w of quota.windows) {
    if (!Number.isSafeInteger(w?.windowSeconds) || w.windowSeconds <= 0 || windows.has(w.windowSeconds)
        || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return null;
    windows.set(w.windowSeconds, w);
  }
  if (!windows.has(WEEK) || (plan === 'plus' && !windows.has(FIVE))) return null;
  return windows;
}

// The background refresh must not discard a known cooling observation when
// the upstream reply is syntactically successful but semantically incomplete.
export function codexAutoQuotaValid(quota, plan) { return !!windowsOf(quota, plan); }

// An open 100% may be a rounded display value: never use that alone as evidence
// for switching away from an active credential after an ambiguous error.
export function codexAutoExhausted(quota, plan) {
  const windows = windowsOf(quota, plan);
  return !!windows && quota.limitReached && [FIVE, WEEK].some((seconds) => windows.get(seconds)?.usedPercent === 100);
}

export function codexManualPlusQuotaReason(quota) {
  const windows = windowsOf(quota, 'plus');
  if (!windows) return 'unavailable';
  if (windows.get(WEEK).usedPercent === 100) return 'weekly';
  if (windows.get(FIVE).usedPercent === 100) return 'five-hour';
  return quota.allowed && quota.windows.every((w) => w.usedPercent < 100) ? null : 'unavailable';
}

// Reserve headroom applies only to automatic targets, never to the active grant.
const fiveHourCooling = (w) => w.windowSeconds === FIVE && w.usedPercent >= 80;
export function coolingWindow(quota) {
  const short = windowsOf(quota, quota?.plan)?.get(FIVE);
  return short && fiveHourCooling(short) ? short : null;
}
const blocksStandby = (w) => fiveHourCooling(w) || w.usedPercent === 100;

export function codexAutoTargetEligible(quota, plan) {
  return !!windowsOf(quota, plan) && quota.allowed && !quota.windows.some(blocksStandby);
}

export function resetTime(window, observedAt) {
  if (!validTime(observedAt)) return null;
  const at = window.resetAt ?? (Number.isFinite(window.resetAfterSeconds)
    ? observedAt + Math.ceil(window.resetAfterSeconds * 1000) : null);
  return validTime(at) && at > observedAt && at - observedAt <= window.windowSeconds * 1000 + 300_000 ? at : null;
}

export function coolingUntil(quota, observedAt) {
  if (!windowsOf(quota, quota?.plan)) return null;
  const resets = quota.windows.filter(blocksStandby).map((w) => resetTime(w, observedAt));
  return resets.length && resets.every((at) => at !== null) ? Math.max(...resets) : null;
}

export function codexAutoWeeklyRanking(quota, now = Date.now()) {
  const result = (weeklyRemaining, fallbackReason, resetInSeconds = null, score = null) =>
    ({ weeklyRemaining, resetInSeconds, score, fallbackReason });
  if (!windowsOf(quota, quota?.plan)) return result(null, 'ineligible');
  const week = quota.windows.find((window) => window.windowSeconds === WEEK);
  const remaining = 100 - week.usedPercent;
  if (quota.plan !== 'plus') return result(remaining, 'plan-not-ranked');
  if (!validTime(now)) return result(remaining, 'invalid-now');
  const resetAt = week.resetAt ?? resetTime(week, quota.lastSuccessAt);
  if (resetAt == null) return result(remaining, 'missing-reset');
  if (!validTime(resetAt)) return result(remaining, 'invalid-reset');
  const ms = resetAt - now;
  if (ms <= 0) return result(remaining, 'reset-not-future');
  if (ms > WEEK * 1000 + 300_000) return result(remaining, 'reset-too-far');
  // An unused window can move with each query. Freeze its score, not the diagnostic countdown.
  const observedAt = quota.lastSuccessAt;
  const likelyUnstarted = week.usedPercent === 0 && validTime(observedAt) && observedAt <= now
    && resetTime(week, observedAt) !== null && resetAt - observedAt > UNSTARTED_THRESHOLD_MS;
  const score = likelyUnstarted ? FULL_WEEK_SCORE * 2 : remaining / Math.max(1, ms / DAY_MS);
  return result(remaining, null, ms / 1000, score);
}

// Local ordering only. A completed reset is an opportunity to verify, never a
// promise of headroom. Unknown timing follows scored Plus, then Pro Lite.
export function standbyPriority(plan, card, now) {
  if (plan !== 'plus') return -2;
  if (card?.plan !== plan || !validTime(card.lastSuccessAt) || card.lastSuccessAt > now) return -1;
  const { score, fallbackReason } = codexAutoWeeklyRanking(card, now);
  if (fallbackReason === 'reset-not-future') return FULL_WEEK_SCORE;
  return score ?? -1;
}
