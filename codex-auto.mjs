// Host-only control plane. Fresh account-bound reads drive decisions; the quota
// panel's stale-while-revalidate cache is only for display.
import { createHmac, randomBytes } from "node:crypto";
import { AccountSwitchError } from "./account-switch.mjs";
import { CODEX_AUTO_PLUS_SWITCH_AT, CODEX_AUTO_PLUS_WEEKLY_RESERVE, CODEX_AUTO_PRO_LITE_FIVE_HOUR_LIMIT, codexManualPlusQuotaReason, codexAutoIntent, codexAutoTargetEligible, codexAutoTargetEligibleForReason, codexAutoWeeklyRanking, pickCodexAutoTarget } from "./codex-auto-policy.mjs";
import { createCodexAutoStore } from "./codex-auto-state.mjs";
import { createCodexAutoSchedule } from "./codex-auto-schedule.mjs";
import { accessExpired, accountTag, CODEX_KEY, oauthPayload } from "./codex-renewal.mjs";

const fail = (text, status = 409) => { throw new AccountSwitchError(text, status); };
const tagOf = (entry) => accountTag(entry?.payload?.accountId);
const reviewable = (entry) => entry?.account.switchable === true && !!tagOf(entry);
const matches = (entry, member) => reviewable(entry) && entry.id === member?.id && tagOf(entry) === member.tag;
const labelOf = (entry) => entry.account.label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 240) || "Codex 账号";
const isPaidPlan = (plan) => plan === "plus" || plan === "prolite";
const runnable = (roster) => roster.length >= 2 && roster.some(({ plan }) => plan === "plus");
const OFF = "自动换号未开启";
const PAUSED = "已暂停 · 手动恢复后继续";
const WAIT = "等待后台检查";
const BAD_STATE = "本地自动换号状态无法读取，未执行自动换号";
const NOT_ENROLLED = "当前账号不在已授权名单中，未自动换号";
const UNSUPPORTED = "当前宿主不支持安全自动换号";
const NO_MODELS = "无法确认当前 Codex 模型，未自动换号";
const NO_TARGET = "暂时没有额度和模型均可用的已授权账号";
const HOLD = "仍在使用当前 Plus，无需换号";
const CHECK_FAILED = "未能确认当前账号的额度与套餐，未自动换号";
const MODEL_CATALOG_TTL_MS = 45_000; // bound the interval between live checks and committing

// Display only. The switch preflight still checks fresh quota and identity independently.
const RESERVE_TTL_MS = 10 * 60_000; // match the quota panel's read-only refresh interval
function reserveView(roster, entries, providers, now = Date.now()) {
  return Object.fromEntries(roster.map((member) => {
    const entry = entries.find((item) => item.id === member.id);
    const card = providers.find((item) => item.id === member.id);
    const row = (status, details) => [member.id, { status, ...details }];
    if (entry?.account.active) return row("current");
    if (!matches(entry, member)) return row("unavailable");
    if (member.plan !== "plus") return row("other-plan");
    if (card?.plan !== member.plan || !Number.isFinite(card.lastSuccessAt) || card.lastSuccessAt > now) return row("unavailable");
    const reason = codexManualPlusQuotaReason(card);
    if (reason === "unavailable") return row(reason);
    const resetTime = (w) => Number.isFinite(w.resetAt) ? w.resetAt
      : Number.isFinite(w.resetAfterSeconds) ? card.lastSuccessAt + w.resetAfterSeconds * 1000 : Infinity;
    const validUntil = Math.min(card.lastSuccessAt + RESERVE_TTL_MS, ...card.windows.map(resetTime));
    if (validUntil <= now) return row("unavailable");
    if (!reason) return row("ready", { validUntil });

    // Manual checks report the five-hour limit first. A weekly blocker survives that reset.
    const week = card.windows.find((w) => w.windowSeconds === 604800);
    if (100 - week.usedPercent <= CODEX_AUTO_PLUS_WEEKLY_RESERVE) return row("weekly", { validUntil });
    const five = card.windows.find((w) => w.windowSeconds === 18000);
    const at = resetTime(five);
    // Same clock-skew tolerance as candidate scheduling. Never invent a reset time.
    const resetAt = at <= card.lastSuccessAt + five.windowSeconds * 1000 + 5 * 60_000 ? at : null;
    return row("cooling", { validUntil, resetAt });
  }));
}

/** Default and live sessions share the global credential; do not silently change a model. */
export function codexModelsForHost(ctx) {
  const defaults = ctx.get?.("agentDefaultModel");
  const agents = ctx.get?.("agents");
  if (typeof defaults?.currentSelection !== "function" || typeof agents?.list !== "function") return null;
  const selections = [defaults.currentSelection(), ...agents.list().map((agent) => agent.model?.current?.())];
  const models = new Set();
  for (const selection of selections) {
    if (selection?.provider !== "openai-codex") continue;
    if (typeof selection.model !== "string" || !selection.model.trim()) return null;
    models.add(selection.model);
  }
  return [...models].sort();
}

// Diagnostic objects contain only allowlisted values; neither account labels nor
// raw provider responses/errors are sent to the callback. Account pseudonyms are
// the first 12 hex digits of the existing account identity hash.
export function createCodexAuto({ statePath, accounts, credentials, supported, models, queryQuota, queryCatalog, observeQuota, trySwitch, onDiagnostic }) {
  const store = createCodexAutoStore(statePath);
  const viewKey = randomBytes(32);
  const accountRef = (tag) => typeof tag === "string" && /^[0-9a-f]{64}$/.test(tag) ? tag.slice(0, 12) : undefined;
  const emit = (event) => {
    try { Promise.resolve(onDiagnostic?.(event)).catch(() => {}); } catch { /* Diagnostics never affect decisions. */ }
  };
  const quotaEvent = (quota, id, phase) => ({
    type: "quota", account: accountRef(id), phase,
    status: quota == null ? "unavailable" : quota.unauthorized === true ? "unauthorized" : quota.status === "ok" ? "ok" : quota.status === "error" ? "error" : "other",
    plan: quota?.plan === "plus" || quota?.plan === "prolite" ? quota.plan : quota?.plan == null ? "unknown" : "other",
    complete: typeof quota?.complete === "boolean" ? quota.complete : null,
    allowed: typeof quota?.allowed === "boolean" ? quota.allowed : null,
    limitReached: typeof quota?.limitReached === "boolean" ? quota.limitReached : null,
    windows: Array.isArray(quota?.windows) ? quota.windows.slice(0, 4).flatMap((window) =>
      Number.isSafeInteger(window?.windowSeconds) && window.windowSeconds > 0 && window.windowSeconds <= 31536000
        && Number.isFinite(window?.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100
        ? [{ windowSeconds: window.windowSeconds, usedPercent: window.usedPercent }] : []) : [],
  });
  // Explain the same checks as policy without participating in the decision.
  const quotaReason = (quota, plan) => {
    if (quota?.unauthorized === true) return "quota-unauthorized";
    if (!quota || quota.status !== "ok") return "quota-unavailable";
    if (quota.plan !== plan) return "plan-mismatch";
    if (quota.complete !== true || !Array.isArray(quota.windows)) return "incomplete";
    if (quota.allowed !== true || quota.limitReached !== false) return "blocked";
    const seen = new Set();
    for (const window of quota.windows) {
      const seconds = window?.windowSeconds, percent = window?.usedPercent;
      if (!Number.isSafeInteger(seconds) || seconds <= 0 || seen.has(seconds)
          || !Number.isFinite(percent) || percent < 0) return "invalid-windows";
      if (percent >= 100) return "exhausted";
      seen.add(seconds);
    }
    if (!seen.has(604800) || (plan === "plus" && !seen.has(18000))) return "missing-window";
    const limit = plan === "plus" ? CODEX_AUTO_PLUS_SWITCH_AT : CODEX_AUTO_PRO_LITE_FIVE_HOUR_LIMIT;
    if (quota.windows.some((window) => window.windowSeconds === 18000 && window.usedPercent >= limit)) return "threshold";
    return "quota-unavailable";
  };
  const rosterTagFor = (entries) => createHmac("sha256", viewKey)
    .update(JSON.stringify(entries.filter(reviewable).map((entry) => [entry.id, tagOf(entry)]).sort())).digest("hex");
  let disposed = false;
  let configuring = false;
  let flight = null;
  let note = null;
  const schedule = createCodexAutoSchedule();
  let generation = 0;
  let knownRevision = null;
  let activeTag = null;
  let activeFailed = false;
  let flightGeneration = null;
  function recordSwitchQuota(payload, quota) {
    if (flightGeneration === null) return;
    recordSchedule(accountTag(payload?.accountId), quota, "candidate", flightGeneration);
  }
  function invalidateSchedule() {
    generation++;
    schedule.invalidate();
    activeFailed = false;
  }
  function recordSchedule(tag, quota, role, expectedGeneration) {
    if (disposed || !tag) return;
    // Invalidation discards obsolete samples, but never discards an in-flight
    // server-imposed Retry-After for the same account identity.
    if (generation !== expectedGeneration) {
      schedule.recordThrottle(tag, quota);
      return;
    }
    const { nextAt, reason } = schedule.record(tag, quota, Date.now(), { role });
    emit({ type: "schedule", account: accountRef(tag), nextAt, reason });
  }

  function requireState() {
    try { return store.read(); }
    catch { fail(BAD_STATE, 503); }
  }
  function save(expected, next) {
    try { return store.write(expected, next); }
    catch { fail("未能保存自动换号设置，请刷新后重试", 409); }
  }
  function setNote(state, text) { note = { revision: state.revision, text }; }
  function view(entries, providers) {
    let state;
    try { state = store.read(); }
    catch { return { supported: false, mode: "off", accountIds: [], status: BAD_STATE, lastSwitch: null }; }
    const available = !disposed && supported();
    const active = entries.find((entry) => entry.account.active);
    return { supported: available, mode: state.mode, accountIds: state.roster.map(({ id }) => id),
      revision: state.revision, rosterTag: rosterTagFor(entries),
      reserve: available ? reserveView(state.roster, entries, providers) : null,
      status: !available ? UNSUPPORTED : state.mode === "paused" ? PAUSED : state.mode === "off" ? OFF
        : !state.roster.some((member) => matches(active, member)) ? NOT_ENROLLED
          : note?.revision === state.revision ? note.text : WAIT,
      lastSwitch: state.lastSwitch };
  }

  async function fresh(entry, phase) {
    try {
      const quota = await queryQuota(entry.payload, entry.account);
      observeQuota(entry, quota);
      if (phase) { try { emit(quotaEvent(quota, tagOf(entry), phase)); } catch {} }
      return quota;
    } catch {
      if (phase) {
        emit({ type: "error", phase, category: "quota-query", account: accountRef(tagOf(entry)) });
        emit(quotaEvent(null, tagOf(entry), phase));
      }
      return null;
    }
  }

  async function configure(body) {
    const exact = (keys) => body && typeof body === "object" && !Array.isArray(body)
      && Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key));
    const validId = (id) => typeof id === "string" && id.length <= 512 && id.startsWith("openai-codex:")
      && !!id.slice(13).trim() && !/[\/\\\u0000-\u001f\u007f]/.test(id.slice(13))
      && ![".", ".."].includes(id.slice(13))
      && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id.slice(13));
    const validTag = (tag) => typeof tag === "string" && /^[0-9a-f]{64}$/.test(tag);
    const validRevision = (revision) => revision === null || (typeof revision === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(revision));
    const operation = body?.operation;
    const valid = (exact(["operation"]) && ["disable", "resume"].includes(operation))
      || (exact(["operation", "accountIds", "rosterTag"]) && operation === "enable" && validTag(body.rosterTag)
        && Array.isArray(body.accountIds) && body.accountIds.length >= 2 && body.accountIds.length <= 20
        && body.accountIds.every(validId) && new Set(body.accountIds).size === body.accountIds.length)
      || (exact(["operation", "accountId", "expectedRevision"]) && operation === "remove"
        && validId(body.accountId) && validRevision(body.expectedRevision))
      || (exact(["operation", "accountId", "rosterTag", "expectedRevision"]) && operation === "enroll"
        && validId(body.accountId) && validTag(body.rosterTag) && validRevision(body.expectedRevision));
    if (!valid) fail("无效的账号操作参数，请刷新后重试", 400);
    const { accountIds, accountId, rosterTag, expectedRevision } = body;
    if (disposed || !supported()) fail(UNSUPPORTED, 503);
    if (configuring) fail("正在验证自动换号名单，请稍候", 409);
    configuring = true;
    invalidateSchedule();
    try {
      const current = requireState();
      if (operation === "disable") {
        if (current.mode !== "off") await credentials().modifyRecord(CODEX_KEY, async () => {
          save(current, { ...current, mode: "off" });
          return undefined;
        });
        return;
      }
      if (operation === "resume") {
        if (current.mode !== "paused") fail("自动换号当前没有暂停");
        if (!runnable(current.roster)) fail("名单至少需要两个账号及一个 Plus，无法恢复", 422);
        await credentials().modifyRecord(CODEX_KEY, async (record) => {
          const activeTag = accountTag(oauthPayload(record)?.accountId);
          const active = (await accounts()).find((entry) => entry.account.active && tagOf(entry) === activeTag);
          const latest = requireState();
          if (disposed || latest.revision !== current.revision) fail("自动换号名单已变化，请刷新后重试");
          if (!activeTag || !latest.roster.some((member) => matches(active, member))) fail("当前账号不在自动换号名单中，无法恢复", 422);
          save(latest, { ...latest, mode: "on" });
          return undefined;
        });
        return;
      }
      if (operation === "enroll" || operation === "remove") {
        if (current.revision !== expectedRevision) fail("自动换号名单已变化，请刷新后重试");
        if (operation === "remove") {
          const member = current.roster.find(({ id }) => id === accountId);
          if (!member) fail("该账号不在自动换号名单中", 404);
          // Share the credential transaction lock with both manual and automatic
          // switches. Invalidating alone cannot stop a switch already past its
          // beforeCommit callback but not yet durably committed.
          await credentials().modifyRecord(CODEX_KEY, async (record) => {
            const activeTag = accountTag(oauthPayload(record)?.accountId);
            const active = (await accounts()).find((entry) => entry.account.active && tagOf(entry) === activeTag);
            const latest = requireState();
            if (disposed || latest.revision !== current.revision) fail("自动换号名单已变化，请刷新后重试");
            const roster = latest.roster.filter(({ id }) => id !== accountId);
            const mode = latest.mode === "on" && (!activeTag || !roster.some((member) => matches(active, member)) || !runnable(roster)) ? "paused" : latest.mode;
            save(latest, { ...latest, mode, roster });
            return undefined;
          });
          return;
        }
        if (current.roster.some(({ id }) => id === accountId)) fail("该账号已在自动换号名单中", 409);
        if (current.roster.length >= 20) fail("自动换号名单已满", 422);
        const discovered = await accounts();
        if (rosterTag !== rosterTagFor(discovered)) fail("可选账号已变化，请重新核对名单");
        const entry = discovered.find(({ id }) => id === accountId);
        if (!reviewable(entry)) fail("请选择已保存且可切换的 Codex 账号", 422);
        const tag = tagOf(entry);
        if (current.roster.some((member) => member.tag === tag)) fail("该账号已在自动换号名单中", 409);
        const quota = await fresh(entry);
        if (quota?.status !== "ok" || !isPaidPlan(quota.plan)) fail("名单只能包含最近查询确认的 Plus 或 Pro Lite 账号", 422);
        const latest = await accounts();
        const verified = latest.find((candidate) => matches(candidate, { id: accountId, tag }));
        if (disposed || !verified || verified.payload?.access !== entry.payload?.access
            || verified.payload?.expires !== entry.payload?.expires) fail("账号身份或凭据已发生变化，请刷新后重试");
        await credentials().modifyRecord(CODEX_KEY, async () => {
          const latestEntries = await accounts();
          const checked = latestEntries.find((candidate) => matches(candidate, { id: accountId, tag }));
          if (disposed || !checked || checked.payload?.access !== entry.payload?.access || checked.payload?.expires !== entry.payload?.expires) fail("账号身份或凭据已发生变化，请刷新后重试");
          save(current, { ...current, roster: [...current.roster, { id: accountId, tag, plan: quota.plan }] });
          return undefined;
        });
        return;
      }
      const discovered = await accounts();
      if (rosterTag !== rosterTagFor(discovered)) fail("可选账号已变化，请重新核对名单");
      const selected = accountIds.map((id) => discovered.find((entry) => entry.id === id));
      if (!selected.every(reviewable)) fail("请选择已保存且可切换的 Codex 账号", 422);
      const roster = await Promise.all(selected.map(async (entry) => {
        const quota = await fresh(entry);
        if (quota?.status !== "ok" || !isPaidPlan(quota.plan)) fail("名单只能包含最近查询确认的 Plus 或 Pro Lite 账号", 422);
        return { id: entry.id, tag: tagOf(entry), plan: quota.plan };
      }));
      if (!roster.some(({ plan }) => plan === "plus")) fail("名单至少需要一个 Plus 账号", 422);
      const latest = await accounts();
      if (disposed || !roster.every((member) => latest.some((entry) => matches(entry, member)))) {
        fail("名单内账号身份已发生变化，请刷新后重试");
      }
      await credentials().modifyRecord(CODEX_KEY, async () => {
        const latestEntries = await accounts();
        if (disposed || !roster.every((member) => latestEntries.some((entry) => matches(entry, member)))) fail("名单内账号身份已发生变化，请刷新后重试");
        save(current, { ...current, mode: "on", roster });
        return undefined;
      });
    } finally { configuring = false; }
  }

  // Snapshot before any refresh or quota request, then recheck under the same
  // credential lock used by configuration and switching. No roster mutation here.
  function prepareManual() {
    if (configuring || disposed) throw new AccountSwitchError("自动换号设置正在变化，请刷新后重试", 409, "AUTO_STATE_CHANGED");
    invalidateSchedule();
    const readManualState = () => {
      try { return store.read(); }
      catch { throw new AccountSwitchError("无法读取自动换号状态，未切换；请检查状态后重试", 503, "AUTO_STATE_UNAVAILABLE"); }
    };
    const state = readManualState();
    let target;
    const changed = () => { throw new AccountSwitchError("自动换号设置已变化，请刷新后重试", 409, "AUTO_STATE_CHANGED"); };
    const unavailable = () => { throw new AccountSwitchError("无法可靠确认目标账号额度或套餐，未切换", 422, "AUTO_TARGET_QUOTA_UNAVAILABLE"); };
    const assertState = () => {
      const latest = readManualState();
      if (disposed || configuring || latest.revision !== state.revision || latest.mode !== state.mode) changed();
      return latest;
    };
    return {
      strict: state.mode === "on",
      validateIdentity(entry) {
        assertState();
        target = state.roster.find((member) => matches(entry, member));
        if (state.mode === "on" && !target) throw new AccountSwitchError("目标账号不在自动换号名单中；请先手动加入名单或关闭自动换号", 422, "AUTO_TARGET_NOT_ENROLLED");
      },
      beforeRefresh() { assertState(); },
      quotaFailure() { if (state.mode === "on") unavailable(); },
      validateTarget(_fields, quota) {
        assertState();
        if (state.mode !== "on") return;
        if (!target || quota?.plan !== target.plan) unavailable();
        if (target.plan !== "plus") return;
        const reason = codexManualPlusQuotaReason(quota);
        if (reason === "five-hour") throw new AccountSwitchError("目标 Plus 的 5 小时已用达到或超过 80%，未切换", 422, "AUTO_TARGET_FIVE_HOUR_LIMIT");
        if (reason === "weekly") throw new AccountSwitchError("目标 Plus 的周剩余额度不超过 5%，未切换", 422, "AUTO_TARGET_WEEKLY_RESERVE");
        if (reason) unavailable();
      },
      beforeCommit() {
        const latest = assertState();
        if (state.mode === "on" && (!target || !latest.roster.some((member) => member.id === target.id && member.tag === target.tag && member.plan === target.plan))) changed();
        // Invalidate again at commit: checks launched during network preflight
        // cannot publish an automatic decision based on the old current account.
        invalidateSchedule();
      },
    };
  }

  function assertOn(expected) {
    const latest = requireState();
    if (disposed || configuring || generation !== expected.generation || latest.mode !== "on" || latest.revision !== expected.revision) fail("自动换号设置已变化，未切换");
  }

  async function run(state, entries, active, member, dueCandidates) {
    const currentQuota = await fresh(active, "active");
    recordSchedule(tagOf(active), currentQuota, "active", state.generation);
    assertOn(state);
    activeFailed = currentQuota?.status !== "ok";
    const intent = currentQuota?.plan === member.plan ? codexAutoIntent(currentQuota) : null;
    if (member.plan === "prolite" && !intent) activeFailed = true;
    if (!intent) {
      const hold = codexAutoTargetEligible(currentQuota, member.plan) && member.plan === "plus";
      setNote(state, hold ? HOLD : CHECK_FAILED);
      return hold ? "hold" : "current-unavailable";
    }
    const wanted = models();
    if (!wanted?.length) { setNote(state, NO_MODELS); return "no-models"; }
    const permitsFallback = intent === "threshold" || intent === "exhausted";
    const scanNow = Date.now();
    const enrolled = [];
    for (const candidate of state.roster) {
      const { id, plan, tag } = candidate;
      if (id === active.id) continue;
      if (!permitsFallback && plan !== "plus") {
        emit({ type: "candidate-excluded", account: accountRef(tag), reason: intent === "weekly" ? "weekly-requires-plus" : "recovery-requires-plus" });
        continue;
      }
      if (schedule.throttled(tag, scanNow)) continue;
      if (plan === "plus" && schedule.cooling(tag, scanNow)) {
        emit({ type: "candidate-excluded", account: accountRef(tag), reason: "candidate-wait" });
        continue;
      }
      if (permitsFallback || (plan === "plus" && (intent === "weekly" || dueCandidates.has(tag)))) {
        enrolled.push(candidate);
      }
    }
    const results = await Promise.all(enrolled.map(async (authorized) => {
      const entry = entries.find((candidate) => matches(candidate, authorized));
      if (!entry) {
        recordSchedule(authorized.tag, null, "candidate", state.generation);
        emit({ type: "candidate-excluded", account: accountRef(authorized.tag), reason: "identity-mismatch" });
        return null;
      }
      if (!entry.payload?.access) {
        recordSchedule(authorized.tag, { status: "error", unauthorized: true }, "candidate", state.generation);
        emit({ type: "candidate-excluded", account: accountRef(authorized.tag), reason: "missing-access" });
        return null;
      }
      if (accessExpired(entry.payload, Date.now() + 10 * 60 * 1000)) {
        recordSchedule(authorized.tag, { status: "error", unauthorized: true }, "candidate", state.generation);
        emit({ type: "candidate-excluded", account: accountRef(authorized.tag), reason: "access-expired" });
        return null;
      }
      const quota = await fresh(entry, "candidate");
      recordSchedule(authorized.tag, quota, "candidate", state.generation);
      if (quota?.plan === authorized.plan && codexAutoTargetEligibleForReason(quota, intent)) return { id: entry.id, quota, authorized, entry };
      let reason = "quota-unavailable";
      try { reason = intent === "weekly" && codexAutoTargetEligible(quota, authorized.plan) ? "weekly-threshold" : quotaReason(quota, authorized.plan); } catch {}
      emit({ type: "candidate-excluded", account: accountRef(authorized.tag), reason });
      return null;
    }));
    const candidates = results.filter(Boolean);
    // A single ranking clock keeps retries and their diagnostics consistent.
    const rankingNow = Date.now();
    while (candidates.length) {
      assertOn(state);
      const { target } = pickCodexAutoTarget({ active, activeQuota: currentQuota, candidates, now: rankingNow });
      if (!target) break;
      const index = candidates.findIndex(({ id }) => id === target.id);
      const [{ authorized, entry }] = candidates.splice(index, 1);
      let validatedAt;
      let sourceAccess;
      let sourceExpires;
      const ref = accountRef(authorized.tag);
      // Diagnostics are best effort and never forward policy inputs or raw responses.
      let ranking = {};
      try {
        const detail = codexAutoWeeklyRanking(target.quota, rankingNow);
        const bounded = (n, max) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= max ? n : null;
        const fallbackReasons = new Set(["ineligible", "plan-not-ranked", "invalid-now", "missing-reset", "invalid-reset", "reset-not-future", "reset-too-far"]);
        // The policy uses the pre-reserve score for a low-weekly Plus only when
        // no spendable Plus exists. Report the score actually used for this pick.
        const score = target.quota.plan === "plus" && detail.weeklyRemaining <= CODEX_AUTO_PLUS_WEEKLY_RESERVE && detail.score !== null
          ? detail.weeklyRemaining * Math.min(1, 86400 / detail.resetInSeconds) : detail.score;
        ranking = { weeklyRemaining: bounded(detail.weeklyRemaining, 100), resetInSeconds: bounded(detail.resetInSeconds, 605100),
          score: bounded(score, 100), fallbackReason: fallbackReasons.has(detail.fallbackReason) ? detail.fallbackReason : null };
      } catch { /* A diagnostic failure must not affect a switch. */ }
      emit({ type: "switch-attempt", account: ref, intent, ...ranking });
      try {
        const result = await trySwitch({ id: target.id, expectedActiveId: active.id, expectedActiveAccountTag: member.tag,
          expectedTargetAccountTag: authorized.tag, allowRefresh: false,
          validateTarget: async (targetPayload, quota) => {
            assertOn(state);
            try { emit(quotaEvent(quota, authorized.tag, "validate-target")); } catch {}
            recordSchedule(authorized.tag, quota, "candidate", state.generation);
            if (quota?.plan !== authorized.plan || !codexAutoTargetEligibleForReason(quota, intent)) {
              let reason = "quota-unavailable";
              try { reason = intent === "weekly" && codexAutoTargetEligible(quota, authorized.plan) ? "weekly-threshold" : quotaReason(quota, authorized.plan); } catch {}
              emit({ type: "candidate-excluded", account: ref, phase: "validate-target", reason });
              fail(NO_TARGET);
            }
            const startedAt = Date.now();
            const source = oauthPayload(await credentials().readRecord(CODEX_KEY));
            if (accountTag(source?.accountId) !== member.tag) {
              emit({ type: "candidate-excluded", account: ref, reason: "source-changed" });
              fail("当前账号已变化，未切换");
            }
            const [catalog, sourceQuota] = await Promise.all([queryCatalog(targetPayload), fresh({ ...active, payload: source }, "revalidation")]);
            if (sourceQuota?.status !== "ok") {
              recordSchedule(member.tag, sourceQuota, "active", state.generation);
              activeFailed = true;
            }
            if (!Array.isArray(catalog) || !wanted.every((model) => catalog.includes(model))) {
              emit({ type: "candidate-excluded", account: ref, phase: "catalog", reason: Array.isArray(catalog) ? "model-unavailable" : "catalog-unavailable" });
              fail(NO_TARGET);
            }
            const latestIntent = sourceQuota?.plan === member.plan ? codexAutoIntent(sourceQuota) : null;
            if (latestIntent !== intent) {
              emit({ type: "candidate-excluded", account: ref, reason: "source-changed" });
              fail(CHECK_FAILED);
            }
            if (!codexAutoTargetEligibleForReason(quota, latestIntent)) fail(NO_TARGET);
            assertOn(state);
            validatedAt = startedAt;
            sourceAccess = source.access;
            sourceExpires = Number(source.expires);
          },
          beforeCommit: (current) => {
            assertOn(state);
            const currentModels = models();
            if (validatedAt === undefined || Date.now() - validatedAt > MODEL_CATALOG_TTL_MS
              || current?.access !== sourceAccess || Number(current.expires) !== sourceExpires || !(sourceExpires > Date.now())
              || accessExpired(current) || !currentModels?.length || !currentModels.every((model) => wanted.includes(model))) {
              emit({ type: "candidate-excluded", account: ref, phase: "commit", reason: "commit-precondition" });
              fail("模型或登录状态已变化，未切换");
            }
          },
        });
        if (!result) { emit({ type: "switch-result", account: ref, outcome: "deferred" }); return "deferred"; }
      } catch (error) {
        emit({ type: "error", phase: "check", account: ref, category: error instanceof AccountSwitchError ? "account-switch" : "unexpected" });
        emit({ type: "switch-result", account: ref, outcome: "rejected" });
        if (!(error instanceof AccountSwitchError)) throw error;
        if (schedule.throttled(member.tag)) break;
        continue;
      }
      // Credential transaction has already committed; report success even if
      // saving the informational lastSwitch field subsequently fails.
      emit({ type: "switch-result", account: ref, outcome: "switched" });
      if (!disposed) {
        // Informational writes use the same lock as configuration/manual commit;
        // a failure after the credential commit must not turn success into retry.
        try {
          await credentials().modifyRecord(CODEX_KEY, async () => {
            const latest = requireState();
            const saved = save(latest, { ...latest, lastSwitch: { from: labelOf(active), to: labelOf(entry), at: Date.now() } });
            knownRevision = saved?.revision ?? null;
            return undefined;
          });
        } catch { /* best effort */ }
      }
      // The selected account has changed roles; cached schedules never authorize it.
      schedule.invalidate(member.tag);
      if (member.plan === "plus") recordSchedule(member.tag, currentQuota, "candidate", state.generation);
      schedule.invalidate(authorized.tag);
      activeTag = authorized.tag;
      activeFailed = false;
      return "switched";
    }
    if (intent === "weekly" || intent === "exhausted") {
      const next = schedule.defer(member.tag);
      if (next) emit({ type: "schedule", account: accountRef(member.tag), nextAt: next.at, reason: next.reason });
    }
    setNote(state, NO_TARGET);
    return "no-target";
  }

  function tick() {
    if (flight || disposed || configuring || !supported()) return flight;
    let state;
    try { state = store.read(); } catch {
      emit({ type: "error", phase: "check", category: "state-read" });
      return;
    }
    if (state.mode !== "on") return;
    if (knownRevision !== null && knownRevision !== state.revision) invalidateSchedule();
    knownRevision = state.revision;
    state = { ...state, generation };
    flightGeneration = generation;
    flight = (async () => {
      const entries = await accounts();
      assertOn(state);
      const active = entries.find((entry) => entry.account.active);
      const member = state.roster.find((authorized) => matches(active, authorized));
      const tag = tagOf(active);
      if (activeTag !== null && activeTag !== tag) {
        invalidateSchedule();
        state.generation = generation;
        flightGeneration = generation;
      }
      activeTag = tag ?? null;
      if (!member) { setNote(state, NOT_ENROLLED); return; }
      const dueCandidates = new Set(state.roster.filter(({ id, plan, tag: candidateTag }) =>
        id !== active.id && plan === "plus" && schedule.due(candidateTag)).map(({ tag: candidateTag }) => candidateTag));
      if (schedule.throttled(member.tag) || (member.plan === "plus" ? !schedule.due(member.tag)
        : dueCandidates.size === 0 || (activeFailed && !schedule.due(member.tag)))) return;
      emit({ type: "check-start" });
      const outcome = await run(state, entries, active, member, dueCandidates);
      emit({ type: "check-end", outcome });
    })().catch(() => {
      // Expected invalidations make in-flight work obsolete, not a new failure.
      if (disposed || generation !== state.generation) return;
      emit({ type: "error", phase: "check", category: "unexpected" });
      emit({ type: "check-end", outcome: "failed" });
      setNote(state, "本轮未能完成检查，请刷新用量面板核对");
    }).finally(() => { flight = null; flightGeneration = null; });
    return flight;
  }

  return { view, configure, prepareManual, invalidateSchedule, recordSwitchQuota, tick, stop: () => { disposed = true; invalidateSchedule(); } };
}
