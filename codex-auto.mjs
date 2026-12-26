import { createHmac, randomBytes } from "node:crypto";
import { AccountSwitchError } from "./account-switch.mjs";
import { codexAutoExhausted, codexManualPlusQuotaReason, codexAutoTargetEligible, codexAutoWeeklyRanking, codexAutoQuotaValid,
  coolingUntil, coolingWindow, resetTime, standbyPriority } from "./codex-auto-policy.mjs";
import { createCodexAutoStore, MAX_ROSTER } from "./codex-auto-state.mjs";
import { createCodexAutoSchedule, networkFailure, transientFailure, KEEPALIVE, VALIDITY } from "./codex-auto-schedule.mjs";
import { accessExpired, accountTag, CODEX_KEY, oauthPayload, sameGrant } from "./codex-renewal.mjs";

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
const READY = "热备就绪";
const CHECK_FAILED = "当前账号凭据已变化，未自动换号";
const MAX_PROBES = 3;
const CATALOG_TTL = 60 * 60_000;
const modelKey = (selected) => JSON.stringify([...new Set(selected)].sort());
const SWITCH_MARGIN = 10 * 60_000;
const COOLDOWN_GRACE = 3 * 60_000;

// A persisted card can reconstruct the deadline after a host restart. Do not
// turn an invalid or implausible reset into an immediate background request.
function cooldownRefreshAt(card, member) {
  if (!card || card.accountTag !== member.tag || card.plan !== member.plan
      || !['ok', 'stale'].includes(card.status) || !Number.isSafeInteger(card.lastSuccessAt)
      || !Array.isArray(card.windows)) return null;
  const windows = card.windows.filter((w) => w?.windowSeconds === 18000
    && Number.isFinite(w.usedPercent) && w.usedPercent >= 80 && w.usedPercent <= 100);
  if (windows.length !== 1) return null;
  const window = windows[0];
  // An explicit retry deadline is written only after a successful cooling
  // response without a usable future reset. It survives cache reloads.
  if (Number.isSafeInteger(card.autoCooldownRetryAt) && card.autoCooldownRetryAt > card.lastSuccessAt
      && card.autoCooldownRetryAt - card.lastSuccessAt <= KEEPALIVE + 1000) return card.autoCooldownRetryAt;
  let reset = resetTime(window, card.lastSuccessAt);
  // The provider may continue reporting a completed reset while still showing
  // cooling. Retain that bounded deadline for a slow retry, including restart.
  if (reset === null && Number.isSafeInteger(window.resetAt) && window.resetAt >= 0
      && window.resetAt <= card.lastSuccessAt && card.lastSuccessAt - window.resetAt <= 18_300_000) reset = window.resetAt;
  return reset === null ? null : reset + COOLDOWN_GRACE;
}

// Display only. The switch preflight still checks fresh quota and identity independently.
const RESERVE_TTL_MS = 10 * 60_000;
function reserveView(roster, entries, providers, now = Date.now()) {
  return Object.fromEntries(roster.map((member) => {
    const entry = entries.find((item) => item.id === member.id);
    const card = providers.find((item) => item.id === member.id);
    const row = (status, details) => [member.id, { status, ...details }];
    if (entry?.account.active) return row("current");
    if (!matches(entry, member)) return row("unavailable");
    if (card?.authBlocked || (card?.accountTag && card.accountTag !== member.tag) || card?.plan !== member.plan || !Number.isFinite(card.lastSuccessAt) || card.lastSuccessAt > now) return row("unavailable");
    const short = coolingWindow(card);
    if (short) {
      const resetAt = resetTime(short, card.lastSuccessAt);
      if (!resetAt && (short.resetAt != null || short.resetAfterSeconds != null)) return row("unavailable");
      const validUntil = resetAt ?? card.lastSuccessAt + RESERVE_TTL_MS;
      if (validUntil > now) return row("cooling", { validUntil, resetAt });
    }
    if (member.plan !== "plus") return row("other-plan");
    const reason = codexManualPlusQuotaReason(card);
    if ((short && reason !== "weekly") || reason === "unavailable" || card.windows.some((w) => (w.resetAt != null || w.resetAfterSeconds != null)
        && resetTime(w, card.lastSuccessAt) === null)) return row("unavailable");
    const deadline = (w) => resetTime(w, card.lastSuccessAt) ?? Infinity;
    if (reason === "weekly") {
      const w = card.windows.find((w) => w.windowSeconds === 604800);
      const resetAt = resetTime(w, card.lastSuccessAt);
      const validUntil = resetAt ?? card.lastSuccessAt + RESERVE_TTL_MS;
      if (validUntil <= now) return row("unavailable");
      return row("weekly", { validUntil });
    }
    const validUntil = Math.min(card.lastSuccessAt + RESERVE_TTL_MS, ...card.windows.map(deadline));
    return validUntil <= now ? row("unavailable") : row("ready", { validUntil });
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
export function createCodexAuto({ statePath, accounts, credentials, supported, models, queryQuota, queryCatalog, observeQuota, onNetworkUnavailable, isOffline = () => false, nextObservation = () => Date.now(), cachedProviders = () => [], trySwitch, onDiagnostic, onAuthSwitched }) {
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
    return coolingWindow(quota) ? "threshold" : "quota-unavailable";
  };
  const rosterTagFor = (entries) => createHmac("sha256", viewKey)
    .update(JSON.stringify(entries.filter(reviewable).map((entry) => [entry.id, tagOf(entry)]).sort())).digest("hex");
  let disposed = false;
  let configuring = false;
  let flight = null;
  let note = null;
  const schedule = createCodexAutoSchedule();
  let generation = 0;
  let standby = null;
  let nextCheck = 0;
  let previous = null;
  let emergencyAt = 0;
  let incompleteCheck = false;
  const failures = new Map();
  const catalogs = new Map();
  const manualVersions = new Map();
  const recoveries = new Map();
  const cooldownRetries = new Map();
  let cooldownFlight = null;
  const fingerprint = (grant) => createHmac("sha256", viewKey)
    .update(JSON.stringify([grant?.accountId, grant?.access, grant?.refresh, Number(grant?.expires || 0)])).digest("hex");
  function invalidateSchedule() {
    generation++;
    standby = previous = note = null;
    nextCheck = 0;
    emergencyAt = 0;
    incompleteCheck = false;
    // A roster change serialized *after* the credential write must not
    // turn a committed handoff into a failure while its receipt is pending.
    for (const job of recoveries.values()) if (!job.committing) job.cancel.abort();
    failures.clear();
    catalogs.clear();
    schedule.invalidate();
  }
  function observeManualQuota(tag, quota) {
    if (disposed || !tag) return;
    manualVersions.set(tag, (manualVersions.get(tag) ?? 0) + 1);
    schedule.record(tag, quota);
    if (codexAutoTargetEligible(quota, quota?.plan)) failures.delete(tag);
    else catalogs.delete(tag);
    if (standby?.tag === tag && !codexAutoTargetEligible(quota, standby.plan)) {
      standby = null;
      nextCheck = 0;
    }
  }
  function recordSwitchQuota(payload, quota) { observeManualQuota(accountTag(payload?.accountId), quota); }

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
    catch { return { supported: false, mode: "off", accountIds: [], status: BAD_STATE, standby: null, lastSwitch: null }; }
    const available = !disposed && supported();
    const active = entries.find((entry) => entry.account.active);
    const hot = available && !isOffline() && state.mode === "on" && currentStandby(state, active, entries);
    return { supported: available, standby: hot ? { id: hot.id, checkedAt: hot.checkedAt, validUntil: hot.validUntil } : null, mode: state.mode, accountIds: state.roster.map(({ id }) => id),
      revision: state.revision, rosterTag: rosterTagFor(entries),
      reserve: available ? reserveView(state.roster, entries, providers) : null,
      status: !available ? UNSUPPORTED : state.mode === "paused" ? PAUSED : state.mode === "off" ? OFF
        : !state.roster.some((member) => matches(active, member)) ? NOT_ENROLLED
          : isOffline() ? WAIT : hot ? READY : note?.revision === state.revision ? note.text : WAIT,
      lastSwitch: state.lastSwitch };
  }

  async function fresh(entry, phase, order = nextObservation()) {
    const version = manualVersions.get(tagOf(entry));
    const epoch = generation;
    try {
      let quota;
      try { quota = await queryQuota(entry.payload, entry.account); }
      catch {
        if (phase) emit({ type: "error", phase, category: "quota-query", account: accountRef(tagOf(entry)) });
        quota = { status: 'error', errorKind: 'network', error: '网络请求失败，请稍后重试' };
      }
      schedule.recordThrottle(tagOf(entry), quota);
      if (phase === "active") {
        // A late 401 must not quarantine a grant rotated during the probe.
        const current = (await accounts()).find((item) => item.account.active);
        if (current?.id !== entry.id || !sameGrant(current.payload, entry.payload)) return null;
      }
      if (epoch !== generation || version !== manualVersions.get(tagOf(entry))) return null;
      observeQuota(entry, quota, order);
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
        && Array.isArray(body.accountIds) && body.accountIds.length >= 2 && body.accountIds.length <= MAX_ROSTER
        && body.accountIds.every(validId) && new Set(body.accountIds).size === body.accountIds.length)
      || (exact(["operation", "accountId", "expectedRevision"]) && operation === "remove"
        && validId(body.accountId) && validRevision(body.expectedRevision))
      || (exact(["operation", "accountId", "rosterTag", "expectedRevision"]) && operation === "enroll"
        && validId(body.accountId) && validTag(body.rosterTag) && validRevision(body.expectedRevision));
    if (!valid) fail("无效的账号操作参数，请刷新后重试", 400);
    const { accountIds, accountId, rosterTag, expectedRevision } = body;
    if (disposed || !supported()) fail(UNSUPPORTED, 503);
    if (configuring) fail("正在验证自动换号名单，请稍候", 409);
    const samples = new Map();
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
        if (current.roster.length >= MAX_ROSTER) fail("自动换号名单已满", 422);
        const discovered = await accounts();
        if (rosterTag !== rosterTagFor(discovered)) fail("可选账号已变化，请重新核对名单");
        const entry = discovered.find(({ id }) => id === accountId);
        if (!reviewable(entry)) fail("请选择已保存且可切换的 Codex 账号", 422);
        const tag = tagOf(entry);
        if (current.roster.some((member) => member.tag === tag)) fail("该账号已在自动换号名单中", 409);
        const checkedAt = Date.now();
        const quota = await fresh(entry);
        samples.set(tagOf(entry), { fingerprint: fingerprint(entry.payload), quota, checkedAt });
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
        const checkedAt = Date.now();
        const quota = await fresh(entry);
        samples.set(tagOf(entry), { fingerprint: fingerprint(entry.payload), quota, checkedAt });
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
    } finally {
      configuring = false;
      void tick(samples);
    }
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
        if (reason === "five-hour") throw new AccountSwitchError("目标 Plus 的 5 小时额度已用尽，未切换", 422, "AUTO_TARGET_FIVE_HOUR_LIMIT");
        if (reason === "weekly") throw new AccountSwitchError("目标 Plus 的周额度已用尽，未切换", 422, "AUTO_TARGET_WEEKLY_RESERVE");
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
    if (disposed || configuring || !supported() || generation !== expected.generation || latest.mode !== "on" || latest.revision !== expected.revision) fail("自动换号设置已变化，未切换");
  }

  function validTarget(hot, fields) {
    const now = Date.now();
    const selected = models();
    return hot.checkedAt <= now && now < hot.validUntil && schedule.due(hot.tag, now)
      && !cachedProviders().some((card) => card.accountTag === hot.tag && card.authBlocked)
      && fingerprint(fields) === hot.fingerprint && !accessExpired(fields, now + SWITCH_MARGIN)
      && selected?.length && modelKey(selected) === hot.modelKey && selected.every((model) => hot.catalog.includes(model))
      && codexAutoTargetEligible(hot.quota, hot.plan);
  }

  function currentStandby(state, active, entries) {
    const hot = standby;
    if (!hot || hot.revision !== state.revision || !matches(active, hot.source)) return null;
    const entry = entries.find((e) => matches(e, hot));
    return entry && !entry.account.active && validTarget(hot, entry.payload) ? hot : null;
  }

  function snapshot() {
    if (disposed || configuring || !supported()) return null;
    const state = requireState();
    return state.mode === "on" ? { ...state, generation } : null;
  }

  // Read only local state to choose a single challenger. A healthy incumbent
  // wins ties. Unknown or expired data may prompt a check, but cannot authorize one.
  function candidates(state, entries, source, incumbent, samples, now) {
    const cards = cachedProviders();
    const ranked = [];
    for (const member of state.roster) {
      const { tag, id, plan } = member;
      if (tag === source.tag || !schedule.due(tag, now)) continue;
      const entry = entries.find((e) => matches(e, member));
      const reason = !entry ? "identity-mismatch" : !entry.payload.access ? "missing-access"
        : accessExpired(entry.payload, now + SWITCH_MARGIN) ? "access-expired" : null;
      if (reason) {
        catalogs.delete(tag);
        emit({ type: "candidate-excluded", reason, account: accountRef(tag) });
        continue;
      }
      const sample = samples.get(tag);
      const reused = sample && sample.fingerprint === fingerprint(entry.payload)
        && now >= sample.checkedAt && now - sample.checkedAt < KEEPALIVE ? sample : null;
      const cached = cards.find((p) => p.id === id && p.accountTag === tag);
      if (cached?.authBlocked) continue;
      // A stale snapshot may order probes, never populate reused or hot.
      const history = cached?.status === 'stale' && ['network', 'timeout', 'server', 'blocked', 'rate_limit'].includes(cached.failureKind)
        ? cached.lastGood : cached;
      const card = reused ? { ...reused.quota, accountTag: tag, lastSuccessAt: reused.checkedAt }
        : history?.plan === plan && history.lastSuccessAt <= now ? history : null;
      if (card) {
        const refreshAt = cooldownRefreshAt(reused ? card : cached, member);
        // This account is handled by the dedicated cooldown refresh, not by
        // standby ranking (including while the refresh is in flight or retrying).
        if (refreshAt) continue;
        const until = coolingUntil(card, card.lastSuccessAt);
        if (until > now || (!until && !codexAutoTargetEligible(card, plan) && now - card.lastSuccessAt < KEEPALIVE)) continue;
      }
      const priority = standbyPriority(plan, card ?? (tag === incumbent?.tag ? incumbent.quota : null), now);
      ranked.push({ member, entry, priority, reused });
    }
    // With a bounded batch, a broken high-ranked prefix must not monopolize
    // every cold start. Try untested candidates before repeating failures.
    ranked.sort((a, b) => (!incumbent && (failures.get(a.member.tag) ?? 0) - (failures.get(b.member.tag) ?? 0))
      || b.priority - a.priority);
    const old = ranked.find((candidate) => candidate.member.tag === incumbent?.tag);
    if (!old) return ranked.slice(0, MAX_PROBES);
    const better = ranked[0].priority > old.priority ? ranked[0] : null;
    return [better, old, ...ranked.filter((candidate) => candidate !== old && candidate !== better)]
      .filter(Boolean).slice(0, MAX_PROBES);
  }

  async function prepare(state, samples) {
    const entries = await accounts();
    assertOn(state);
    const active = entries.find((entry) => entry.account.active);
    const source = state.roster.find((member) => matches(active, member));
    if (!source) { standby = null; setNote(state, NOT_ENROLLED); return "not-enrolled"; }
    if (!models()?.length) { standby = null; setNote(state, NO_MODELS); return "no-models"; }
    const old = currentStandby(state, active, entries);
    if (!old) standby = null;
    const list = candidates(state, entries, source, old, samples, Date.now());
    const incumbent = list.find((candidate) => candidate.member.tag === old?.tag);
    if (!incumbent) standby = null;
    // A pool consisting entirely of cooling accounts must not deadlock offline.
    if (!list.length && isOffline() && active.payload.access && !accessExpired(active.payload)
        && !schedule.throttled(source.tag) && !cachedProviders().some(p => p.accountTag === source.tag && p.authBlocked)) {
      await fresh(active, "revalidation");
      assertOn(state);
      setNote(state, WAIT);
      return "no-target";
    }
    let offlineTag, incomplete = false;
    for (const { entry, member, reused } of list) {
      assertOn(state);
      const { tag, plan } = member;
      const account = accountRef(tag);
      const grant = { ...entry.payload };
      const checkedAt = reused?.checkedAt ?? Date.now();
      const version = manualVersions.get(tag);
      const order = reused ? null : nextObservation();
      const quota = reused?.quota ?? await fresh(entry, "candidate", order);
      assertOn(state);
      if (version !== manualVersions.get(tag)) continue;
      const offline = networkFailure(quota);
      const stop = offline && (isOffline() || (offlineTag && offlineTag !== tag));
      if (transientFailure(quota)) incomplete = true;
      offlineTag = offline ? tag : null;
      schedule.record(tag, quota);
      if (!codexAutoTargetEligible(quota, plan)) {
        catalogs.delete(tag);
        if (standby?.tag === tag) standby = null;
        if (!transientFailure(quota) && !coolingUntil(quota, checkedAt)) failures.set(tag, checkedAt);
        if (quota?.status === "ok" && quota.plan !== plan) schedule.defer(tag);
        emit({ type: "candidate-excluded", account, reason: quotaReason(quota, plan) });
        if (stop) {
          onNetworkUnavailable?.(order);
          break;
        }
        continue;
      }
      const observed = { ...quota, lastSuccessAt: checkedAt };
      // If a challenger's verified score no longer wins, recheck the incumbent.
      if (standby === old && incumbent && old.tag !== tag && standbyPriority(plan, observed, Date.now()) <= incumbent.priority) continue;
      // Only catalog compatibility is reusable. Never extend its lifetime on quota probes.
      const key = modelKey(models());
      const identity = fingerprint(grant);
      const now = Date.now();
      const cached = catalogs.get(tag);
      const hit = cached && cached.fingerprint === identity && cached.modelKey === key
        && cached.at <= now && now < cached.at + CATALOG_TTL;
      let catalog;
      if (hit) catalog = cached.catalog;
      else {
        catalogs.delete(tag);
        try { catalog = await queryCatalog(grant); }
        catch {
          catalog = { errorKind: "network" };
          emit({ type: "error", phase: "catalog", category: "catalog-query", account });
        }
      }
      assertOn(state);
      if (version !== manualVersions.get(tag)) continue;
      const selected = models();
      if (!Array.isArray(catalog) || !selected?.length || modelKey(selected) !== key || !selected.every((model) => catalog.includes(model))) {
        catalogs.delete(tag);
        if (standby?.tag === tag) standby = null;
        const reason = Array.isArray(catalog) ? "model-unavailable"
          : transientFailure(catalog) || catalog?.errorKind === "rate_limit" ? catalog.errorKind : "catalog-unavailable";
        emit({ type: "candidate-excluded", account, phase: "catalog", reason });
        if (transientFailure(catalog)) {
          incomplete = true;
          break;
        }
        schedule.recordThrottle(tag, catalog);
        schedule.defer(tag);
        failures.set(tag, checkedAt);
        continue;
      }
      const latest = await accounts();
      assertOn(state);
      if (!latest.some((e) => e.account.active && matches(e, source))) fail(NOT_ENROLLED);
      const target = latest.find((e) => !e.account.active && matches(e, member));
      const at = hit ? cached.at : now;
      const hot = { ...member, source, revision: state.revision, quota: observed, catalog: [...catalog],
        modelKey: key, fingerprint: identity, checkedAt, validUntil: Math.min(checkedAt + VALIDITY, at + CATALOG_TTL) };
      if (!target || version !== manualVersions.get(tag) || !validTarget(hot, target.payload)) {
        catalogs.delete(tag);
        continue;
      }
      if (!hit) catalogs.set(tag, { at, catalog: hot.catalog, fingerprint: identity, modelKey: key });
      failures.delete(tag);
      standby = hot;
      nextCheck = Math.min(checkedAt + KEEPALIVE, hot.validUntil);
      note = null;
      return "ready";
    }
    standby = null;
    incompleteCheck = incomplete;
    setNote(state, incomplete ? WAIT : NO_TARGET);
    return "no-target";
  }

  async function refreshCooldowns(state) {
    const entries = await accounts();
    assertOn(state);
    const cards = cachedProviders();
    const now = Date.now();
    await Promise.allSettled(state.roster.map(async (member) => {
      const card = cards.find((item) => item.id === member.id);
      const at = cooldownRefreshAt(card, member);
      const entry = entries.find((item) => matches(item, member));
      if (card?.authBlocked || !at || at > now || !entry || !entry.payload.access || accessExpired(entry.payload, now)
          || schedule.throttled(member.tag, now)) return;
      const key = `${at}`;
      const retry = cooldownRetries.get(member.tag);
      if (retry?.key === key && retry.next > now) return;
      cooldownRetries.set(member.tag, { key, next: now + KEEPALIVE });
      const version = manualVersions.get(member.tag);
      const order = nextObservation();
      let quota;
      try { quota = await queryQuota(entry.payload, entry.account); }
      catch { quota = { status: 'error', errorKind: 'network', error: '网络请求失败，请稍后重试' }; }
      schedule.recordThrottle(member.tag, quota);
      if (quota?.unauthorized || quota?.errorKind === 'auth') {
        cooldownRetries.set(member.tag, { key, next: Date.now() + 30 * 60_000 });
      }
      assertOn(state);
      if (version !== manualVersions.get(member.tag)) return;
      const latest = await accounts();
      assertOn(state);
      const current = latest.find((item) => matches(item, member));
      if (!current || !sameGrant(current.payload, entry.payload) || version !== manualVersions.get(member.tag)) return;
      if (quota?.status === 'ok' && !codexAutoQuotaValid(quota, member.plan)) quota = { status: 'error' };
      const short = coolingWindow(quota);
      if (quota?.status === 'ok' && short && resetTime(short, Date.now()) === null) {
        quota = { ...quota, autoCooldownRetryAt: Date.now() + KEEPALIVE };
      }
      observeQuota(entry, quota, order);
      schedule.record(member.tag, quota);
      if (quota?.status === 'ok' && cooldownRefreshAt({ ...quota, accountTag: member.tag, lastSuccessAt: Date.now() }, member) !== at) {
        cooldownRetries.delete(member.tag);
      }
    }));
  }

  function tick(samples = new Map()) {
    let state;
    try { state = snapshot(); } catch { state = null; }
    if (state && !isOffline() && !cooldownFlight) {
      const task = refreshCooldowns(state).catch(() => {}).finally(() => { if (cooldownFlight === task) cooldownFlight = null; });
      cooldownFlight = task;
    }
    const preparation = tickStandby(samples);
    return Promise.all([cooldownFlight, preparation]);
  }

  function tickStandby(samples = new Map()) {
    if (flight?.generation === generation) return flight.promise;
    let state;
    try { state = snapshot(); } catch {
      emit({ type: "error", phase: "check", category: "state-read" });
      return;
    }
    const now = Date.now();
    if (!state || (nextCheck > now && nextCheck - now <= KEEPALIVE
        && (!standby || standby.revision === state.revision))) return;
    nextCheck = now + KEEPALIVE;
    incompleteCheck = false;
    emit({ type: "check-start" });
    const task = { generation };
    flight = task;
    task.promise = prepare(state, samples).then((outcome) => emit({ type: "check-end", outcome })).catch(() => {
      if (disposed || generation !== state.generation) return;
      standby = null;
      emit({ type: "error", phase: "check", category: "unexpected" });
      emit({ type: "check-end", outcome: "failed" });
      setNote(state, "本轮未能完成检查，请刷新用量面板核对");
    }).finally(() => { if (flight === task) flight = null; });
    return task.promise;
  }

  // The old credential is already out of service. The retry and the new standby
  // must not wait on a quota read whose only purpose is learning the reset time.
  async function learnCooldown(source) {
    const state = snapshot();
    if (!state || schedule.throttled(source.tag)) return;
    const entry = (await accounts()).find((e) => !e.account.active && matches(e, source));
    assertOn(state);
    if (!entry || accessExpired(entry.payload)) return;
    const quota = await fresh(entry, "revalidation");
    assertOn(state);
    const until = coolingUntil(quota, Date.now());
    if (until) schedule.defer(source.tag, until);
  }

  async function commit(state, active, source, hot, target, job) {
    const account = accountRef(hot.tag);
    const currentGrant = { ...active.payload };
    const startedAt = Date.now();
    const check = (fields) => {
      assertOn(state);
      if (isOffline() || !job.live() || !job.covers(hot.catalog) || standby !== hot || !validTarget(hot, fields) || Date.now() < startedAt
          || Date.now() - startedAt > 45_000) fail(NO_TARGET);
    };
    let prepared = false;
    const reason = job.reason;
    emit({ type: "switch-attempt", account, intent: reason, ...codexAutoWeeklyRanking(hot.quota, startedAt) });
    try {
      const result = await trySwitch({ id: hot.id, expectedActiveId: active.id, expectedActiveAccountTag: source.tag,
        expectedTargetAccountTag: hot.tag, allowRefresh: false,
        preparedQuota(fields, account) {
          check(fields);
          if (account?.active || !account?.switchable || account.label !== target.account.label) fail(NO_TARGET);
          prepared = true;
          return hot.quota;
        },
        validateTarget(fields, quota) {
          check(fields);
          if (!prepared || quota !== hot.quota) fail(NO_TARGET);
        },
        beforeCommit(current) {
          check(target.payload);
          if (!prepared || !sameGrant(currentGrant, current) || !current.access || !(Number(current.expires) > 0)
              || (reason !== "auth" && accessExpired(current))) {
            emit({ type: "candidate-excluded", account, phase: "commit", reason: "commit-precondition" });
            fail(CHECK_FAILED);
          }
          job.committing = true;
        },
      });
      if (!result) { emit({ type: "switch-result", account, outcome: "deferred" }); return false; }
    } catch (error) {
      emit({ type: "error", phase: "check", account, category: error instanceof AccountSwitchError ? "account-switch" : "unexpected" });
      emit({ type: "switch-result", account, outcome: "rejected" });
      if (standby === hot && job.live()) {
        standby = null;
        nextCheck = 0;
        schedule.defer(hot.tag);
        void tick();
      }
      return false;
    }
    emit({ type: "switch-result", account, outcome: "switched" });
    // The transaction has committed. Neither a failed informational write nor a
    // newer manual/configuration operation can turn that success into a failure.
    if (state.generation !== generation || disposed) return true;
    const epoch = ++generation;
    standby = note = null;
    nextCheck = 0;
    if (reason === "exhausted") schedule.defer(source.tag, job.until ?? Date.now() + KEEPALIVE);
    try {
      await credentials().modifyRecord(CODEX_KEY, async () => {
        if (generation !== epoch || disposed) return;
        const latest = requireState();
        if (latest.revision === state.revision) {
          save(latest, { ...latest, lastSwitch: { from: labelOf(active), to: labelOf(target), at: Date.now(), reason } });
        }
      });
    } catch { emit({ type: "error", phase: "commit", category: "state-write" }); }
    if (epoch === generation && !disposed) {
      previous = { source: source.tag, sourceFingerprint: fingerprint(currentGrant), target: hot.tag,
        targetFingerprint: hot.fingerprint, catalog: hot.catalog };
      if (reason === "auth") {
        // Quarantine the departed grant synchronously, before electing its
        // replacement. Repair is best-effort and never on the retry path.
        try { Promise.resolve(onAuthSwitched?.(active)).catch(() => {}); } catch { /* Already committed. */ }
      }
      void tick();
      if (reason === "exhausted" && !job.queried) {
        void learnCooldown(source).catch(() => {});
      }
    }
    return true;
  }

  async function attempt(job) {
    const state = snapshot();
    if (!state) return false;
    const entries = await accounts();
    assertOn(state);
    const active = entries.find((entry) => entry.account.active);
    const source = state.roster.find((member) => matches(active, member));
    if (!source || !job.live()) return false;
    if (source.tag !== job.sourceTag) {
      job.catalog = previous?.catalog;
      return previous?.source === job.sourceTag && previous.target === source.tag && job.covers(previous.catalog)
        && (!job.sourceFingerprint || previous.sourceFingerprint === job.sourceFingerprint)
        && previous.targetFingerprint === fingerprint(active.payload);
    }
    if (job.sourceFingerprint && job.sourceFingerprint !== fingerprint(active.payload)) return false;
    // An earlier quota probe in this job already proved exhaustion. Keep that
    // proof only within this grant, roster revision and reset window.
    if (job.until && Date.now() >= job.until) {
      // A reset during the outage invalidates the old proof. If the source
      // has replenished, resume on that grant instead of rotating it.
      job.reason = job.verified = job.until = null;
      job.recheck = true;
    }
    if (job.recheck || (!job.direct() && !job.verified)) {
      if (schedule.throttled(source.tag)) return false;
      // A later explicit failure from the same grant need not wait behind
      // another session's inconclusive 401/429 probe.
      const quota = await Promise.race([fresh(active, "active"), new Promise((resolve) => { job.wake = resolve; })]);
      assertOn(state);
      job.queried = !!quota;
      if (transientFailure(quota) && (job.recheck || !job.direct())) { job.transient = true; return false; }
      if (job.recheck) {
        if (!job.live() || !codexAutoQuotaValid(quota, source.plan)) return false;
        if (quota.allowed && quota.windows.every(w => w.usedPercent < 100)) return true;
        if (!codexAutoExhausted(quota, source.plan)) return false;
        job.recheck = false;
      }
      if (quota?.status === "error" && (quota.unauthorized === true || (quota.expired === true && accessExpired(active.payload)))) {
        job.verified = "auth";
      } else if (codexAutoExhausted(quota, source.plan)) {
        job.verified = "exhausted";
        job.until = coolingUntil(quota, Date.now());
      }
    }
    job.reason = job.evidence();
    if (!job.reason || !job.live()) return false;
    let hot = isOffline() ? null : currentStandby(state, active, entries);
    let latest = entries;
    if (!hot) {
      // Join the existing warm-up if possible. An expired or invalid standby
      // never authorizes a write, even if its replacement is still being checked.
      if (standby) { standby = null; nextCheck = 0; }
      // A background batch may have failed with untouched candidates left.
      // Allow one additional bounded batch per minute for a real exhaustion.
      if (flight?.generation !== generation && nextCheck > Date.now()) {
        // Only a failed network preflight may bypass the emergency batch
        // interval. Candidate cooldowns and Retry-After still apply.
        if (job.pause && (incompleteCheck || isOffline())) nextCheck = 0;
        else if (Date.now() >= emergencyAt) {
          emergencyAt = Date.now() + 60_000;
          nextCheck = 0;
        }
      }
      await tickStandby();
      assertOn(state);
      if (!standby || !job.live()) {
        job.transient = incompleteCheck || isOffline();
        return false;
      }
      latest = await accounts();
      assertOn(state);
      const current = latest.find((entry) => entry.account.active);
      if (!matches(current, source) || !sameGrant(current.payload, active.payload)) return false;
      hot = currentStandby(state, current, latest);
    }
    if (!hot || !job.live()) return false;
    if (!job.covers(hot.catalog)) {
      catalogs.delete(hot.tag);
      return false;
    }
    job.catalog = hot.catalog;
    job.reason = job.evidence();
    const target = latest.find((entry) => matches(entry, hot));
    return commit(state, active, source, hot, target, job);
  }

  async function runRecovery(job) {
    const initial = snapshot();
    if (!initial) return false;
    let delay = 5_000;
    while (job.live()) {
      assertOn(initial);
      job.transient = false;
      if (await attempt(job)) return true;
      if (!job.live() || !job.transient || !job.pause) break;
      emit({ type: "schedule", intent: "recovery", nextAt: Date.now() + delay });
      if (!await job.pause(delay, job.cancel.signal)) break;
      delay = Math.min(delay * 2, 30_000);
    }
    return false;
  }

  // The request path can wait; one-shot callers retain the boolean API. A
  // shared job belongs to the failing grant, not to its first waiting session.
  async function recoverRequest({ sourceTag, sourceFingerprint, confirmed, reason = "exhausted", signal, model, deadline } = {}, pause) {
    if (!pause && isOffline()) return "pass";
    if (signal?.aborted || typeof sourceTag !== "string" || !/^[0-9a-f]{64}$/.test(sourceTag) || typeof confirmed !== "boolean"
        || !["auth", "exhausted"].includes(reason)
        || (sourceFingerprint !== undefined && (typeof sourceFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(sourceFingerprint)))
        || (model !== undefined && (typeof model !== "string" || !model.trim()))) return "pass";
    const key = `${sourceTag}:${sourceFingerprint ?? ""}`;
    const caller = { signal, model, confirmed, reason, deadline };
    let job = recoveries.get(key);
    if (!job || job.cancel.signal.aborted) {
      const callers = [caller];
      const live = (c) => !job.cancel.signal.aborted && !c.signal?.aborted && (c.deadline == null || Date.now() < c.deadline);
      const proven = (c) => live(c) && (c.confirmed || c.reason === job.verified);
      job = { sourceTag, sourceFingerprint, callers, pause, cancel: new AbortController(),
        direct: () => callers.some((c) => live(c) && c.confirmed),
        evidence: () => ["auth", "exhausted"].find((kind) => callers.some((c) => c.reason === kind && proven(c))),
        live: () => callers.some((c) => job.reason ? c.reason === job.reason && proven(c) : live(c)),
        covers: (catalog) => callers.every((c) => !live(c) || !c.model || catalog.includes(c.model)) };
      recoveries.set(key, job);
      job.promise = runRecovery(job).catch(() => false).finally(() => {
        if (recoveries.get(key) === job) recoveries.delete(key);
      });
    } else {
      job.callers.push(caller);
      if (confirmed) job.wake?.();
    }
    const stopped = AbortSignal.any(signal ? [signal, job.cancel.signal] : [job.cancel.signal]);
    const cancelled = Promise.withResolvers();
    const abort = () => {
      if (!job.live()) job.cancel.abort();
      cancelled.resolve(false);
    };
    stopped.addEventListener("abort", abort, { once: true });
    try {
      const ok = await Promise.race([job.promise, cancelled.promise]);
      if (ok && !signal?.aborted && (!model || !job.catalog || job.catalog.includes(model))) return "retry";
      // Never spend normal provider retries on the confirmed exhausted grant.
      return job.reason === "exhausted" || stopped.aborted ? "stop" : "pass";
    } finally { stopped.removeEventListener("abort", abort); }
  }
  const recover = async (options) => (await recoverRequest(options)) === "retry";

  return { view, configure, prepareManual, invalidateSchedule, recordSwitchQuota, observeManualQuota, tick, recover, recoverRequest, fingerprint,
    renewalGuard(entries) {
      const state = snapshot();
      const active = entries.find(e => e.account.active);
      if (!state?.roster.some(m => matches(active, m))) return null;
      return {
        backups: entries.filter(e => !e.account.active && e.account.switchable && state.roster.some(m => matches(e, m))),
        beforeRefresh: () => assertOn(state),
      };
    },
    stop: () => { disposed = true; invalidateSchedule(); } };
}
