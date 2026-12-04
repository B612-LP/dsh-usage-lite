// Host-only control plane. Fresh account-bound reads drive decisions; the quota
// panel's stale-while-revalidate cache is only for display.
import { createHmac, randomBytes } from "node:crypto";
import { AccountSwitchError } from "./account-switch.mjs";
import { codexAutoIntent, codexAutoTargetEligible, pickCodexAutoTarget } from "./codex-auto-policy.mjs";
import { createCodexAutoStore } from "./codex-auto-state.mjs";
import { accessExpired, accountTag, CODEX_KEY, oauthPayload } from "./codex-renewal.mjs";

const fail = (text, status = 409) => { throw new AccountSwitchError(text, status); };
const tagOf = (entry) => accountTag(entry?.payload?.accountId);
const reviewable = (entry) => entry?.account.switchable === true && !!tagOf(entry);
const matches = (entry, member) => reviewable(entry) && entry.id === member?.id && tagOf(entry) === member.tag;
const labelOf = (entry) => entry.account.label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 240) || "Codex 账号";
const isPaidPlan = (plan) => plan === "plus" || plan === "prolite";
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

export function createCodexAuto({ statePath, accounts, credentials, supported, models, queryQuota, queryCatalog, observeQuota, trySwitch }) {
  const store = createCodexAutoStore(statePath);
  const viewKey = randomBytes(32);
  const rosterTagFor = (entries) => createHmac("sha256", viewKey)
    .update(JSON.stringify(entries.filter(reviewable).map((entry) => [entry.id, tagOf(entry)]).sort())).digest("hex");
  let disposed = false;
  let configuring = false;
  let flight = null;
  let note = null;

  function requireState() {
    try { return store.read(); }
    catch { fail(BAD_STATE, 503); }
  }
  function save(expected, next) {
    try { return store.write(expected, next); }
    catch { fail("未能保存自动换号设置，请刷新后重试", 409); }
  }
  function setNote(state, text) { note = { revision: state.revision, text }; }
  function view(entries) {
    let state;
    try { state = store.read(); }
    catch { return { supported: false, mode: "off", accountIds: [], status: BAD_STATE, lastSwitch: null }; }
    const available = !disposed && supported();
    const active = entries.find((entry) => entry.account.active);
    return { supported: available, mode: state.mode, accountIds: state.roster.map(({ id }) => id),
      rosterTag: rosterTagFor(entries),
      status: !available ? UNSUPPORTED : state.mode === "paused" ? PAUSED : state.mode === "off" ? OFF
        : !state.roster.some((member) => matches(active, member)) ? NOT_ENROLLED
          : note?.revision === state.revision ? note.text : WAIT,
      lastSwitch: state.lastSwitch };
  }

  async function fresh(entry) {
    try {
      const quota = await queryQuota(entry.payload, entry.account);
      observeQuota(entry, quota);
      return quota;
    } catch { return null; }
  }

  async function configure({ operation, accountIds, rosterTag }) {
    if (disposed || !supported()) fail(UNSUPPORTED, 503);
    if (configuring) fail("正在验证自动换号名单，请稍候", 409);
    configuring = true;
    try {
      const current = requireState();
      if (operation === "disable") {
        if (current.mode !== "off") save(current, { ...current, mode: "off" });
        return;
      }
      if (operation === "resume") {
        if (current.mode !== "paused") fail("自动换号当前没有暂停");
        save(current, { ...current, mode: "on" });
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
      save(current, { ...current, mode: "on", roster });
    } finally { configuring = false; }
  }

  // Called inside the existing credential lock immediately before a confirmed
  // manual switch. If pausing cannot be saved, do not knowingly leave automation on.
  function pauseForManual() {
    let current;
    try { current = store.read(); }
    catch { return; } // Unreadable state already prevents every automatic commit.
    if (current.mode === "on") save(current, { ...current, mode: "paused" });
  }

  function assertOn(expected) {
    const latest = requireState();
    if (disposed || configuring || latest.mode !== "on" || latest.revision !== expected.revision) fail("自动换号设置已变化，未切换");
  }

  async function run(state) {
    const entries = await accounts();
    const active = entries.find((entry) => entry.account.active);
    const member = state.roster.find((authorized) => matches(active, authorized));
    if (!member) return setNote(state, NOT_ENROLLED);
    const currentQuota = await fresh(active);
    assertOn(state);
    const intent = currentQuota?.plan === member.plan ? codexAutoIntent(currentQuota) : null;
    if (!intent) return setNote(state, codexAutoTargetEligible(currentQuota, member.plan) && member.plan === "plus" ? HOLD : CHECK_FAILED);
    const wanted = models();
    if (!wanted?.length) return setNote(state, NO_MODELS);
    const enrolled = state.roster.filter(({ id, plan }) => id !== active.id && (intent === "threshold" || plan === "plus"));
    const results = await Promise.all(enrolled.map(async (authorized) => {
      const entry = entries.find((candidate) => matches(candidate, authorized));
      if (!entry || !entry.payload?.access || accessExpired(entry.payload, Date.now() + 10 * 60 * 1000)) return null;
      const quota = await fresh(entry);
      return codexAutoTargetEligible(quota, authorized.plan) ? { id: entry.id, quota, authorized, entry } : null;
    }));
    const candidates = results.filter(Boolean);
    while (candidates.length) {
      assertOn(state);
      const { target } = pickCodexAutoTarget({ active, activeQuota: currentQuota, candidates });
      if (!target) break;
      const index = candidates.findIndex(({ id }) => id === target.id);
      const [{ authorized, entry }] = candidates.splice(index, 1);
      let validatedAt;
      let sourceAccess;
      let sourceExpires;
      try {
        const result = await trySwitch({ id: target.id, expectedActiveId: active.id, expectedActiveAccountTag: member.tag,
          expectedTargetAccountTag: authorized.tag, allowRefresh: false,
          validateTarget: async (targetPayload, quota) => {
            assertOn(state);
            if (!codexAutoTargetEligible(quota, authorized.plan)) fail(NO_TARGET);
            const startedAt = Date.now();
            const source = oauthPayload(await credentials().readRecord(CODEX_KEY));
            if (accountTag(source?.accountId) !== member.tag) fail("当前账号已变化，未切换");
            const [catalog, sourceQuota] = await Promise.all([queryCatalog(targetPayload), fresh({ ...active, payload: source })]);
            if (!Array.isArray(catalog) || !wanted.every((model) => catalog.includes(model))) fail(NO_TARGET);
            if (sourceQuota?.plan !== member.plan || codexAutoIntent(sourceQuota) !== intent) fail(CHECK_FAILED);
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
              fail("模型或登录状态已变化，未切换");
            }
          },
        });
        if (!result) return; // e.g. a manual operation took precedence
      } catch (error) {
        if (!(error instanceof AccountSwitchError)) throw error;
        continue;
      }
      if (!disposed) {
        const latest = requireState();
        // Preserve concurrent disable/resume decisions. The credential transaction
        // already committed, so reporting must never cause a second switch.
        save(latest, { ...latest, lastSwitch: { from: labelOf(active), to: labelOf(entry), at: Date.now() } });
      }
      return;
    }
    setNote(state, NO_TARGET);
  }

  function tick() {
    if (flight || disposed || configuring || !supported()) return flight;
    let state;
    try { state = store.read(); } catch { return; }
    if (state.mode !== "on") return;
    flight = run(state).catch(() => {
      if (!disposed) setNote(state, "本轮未能完成检查，请刷新用量面板核对");
    }).finally(() => { flight = null; });
    return flight;
  }

  return { view, configure, pauseForManual, tick, stop: () => { disposed = true; } };
}
