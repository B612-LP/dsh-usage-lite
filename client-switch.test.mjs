import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
const current = { id: 'openai-codex:alpha', providerId: 'openai-codex', account: { label: 'alpha', active: true, switchable: true } };
const target = { id: 'openai-codex:beta', providerId: 'openai-codex', account: { label: 'beta', active: false, switchable: true } };
const snapshot = { ok: true, activeAccountTag: 'opaque-alpha-tag', providers: [current, target] };
function setup({ data = snapshot, confirm = () => true, fetch = async () => ({ ok: true, json: async () => switched }) } = {}) {
  let client;
  let state = { data, busy: false, error: null, switching: null, notice: null };
  const calls = [];
  const refs = [];
  const slots = [];
  const effects = [];
  let cursor = 0;
  let slot = 0;
  const React = {
    // 折叠组是纯布局包装，直接展开让内部卡片出现在树里；卡片组件本身保留为元素，
    // 这样用例仍能通过 props.p / props.onSwitch 找到它们（与折叠前一致）。
    createElement: (type, props, ...children) => (typeof type === 'function' && type.name !== 'QuotaProviderCard'
      ? type({ ...props, children })
      : { type, props, children }),
    // 第一个 useState 槽位固定是 QuotaSection 的 state；后续槽位（如折叠组）各自独立。
    useState: (initial) => {
      const i = slot++;
      if (i === 0) return [state, (update) => { state = typeof update === 'function' ? update(state) : update; }];
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (update) => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }];
    },
    useRef: (value) => refs[cursor++] ?? (refs[cursor - 1] = { current: value }),
    useCallback: (fn) => fn,
    // effect 只记录不执行（QuotaSection 的 mount effect 会发请求、改 requestVersion）；
    // runEffects() 只跑最后一次渲染注册的最后一个 effect —— 即折叠组自己的收起逻辑。
    useEffect: (callback) => { effects.push(callback); },
  };
  vm.runInNewContext(source.replace('exports.apply = apply;', 'exports.QuotaSection = QuotaSection; exports.QuotaProviderCard = QuotaProviderCard; exports.apply = apply;'), {
    window: { confirm, __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
    fetch: async (...args) => { calls.push(args); return fetch(...args); }, Date,
  });
  return {
    get state() { return state; }, calls,
    card: (props) => client.QuotaProviderCard(props),
    render: () => { cursor = 0; slot = 0; effects.length = 0; return client.QuotaSection(); },
    expand() {
      const button = toggle(this.render());
      if (!button.props['aria-expanded']) button.props.onClick();
    },
    runEffects: () => { effects.pop()?.(); },
  };
}
const switched = { ok: true, activeAccountTag: 'opaque-beta-tag', providers: [{ ...current, account: { ...current.account, active: false } }, { ...target, account: { ...target.account, active: true } }] };
// 函数节点本身先过 predicate（保留 props.p / props.onSwitch），再展开其渲染结果，
// 这样卡片内部的切换按钮也能被找到。
function nodes(tree, predicate) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap((n) => nodes(n, predicate));
  if (typeof tree.type === 'function') return [...(predicate(tree) ? [tree] : []), ...nodes(tree.type(tree.props), predicate)];
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.children, predicate)];
}
// 多账号默认折叠，备胎卡只在展开时渲染；这些用例测的是切换动作本身，所以先展开。
function handler(app) {
  if (toggle(app.render())) {
    app.expand();
    const row = rowButtons(app.render()).find((n) => n.props.title.includes('beta'));
    if (!row.props['aria-expanded']) row.props.onClick();
  }
  return nodes(app.render(), (n) => n.props?.p?.id === target.id)[0].props.onSwitch;
}

test('inactive saved Codex cards expose switch action; current, fallback and GLM do not', () => {
  const app = setup();
  assert.equal(nodes(app.card({ p: target }), (n) => n.type === 'button').length, 1);
  for (const p of [current, { ...target, account: { ...target.account, switchable: false } }, { ...target, providerId: 'glm' }]) {
    assert.equal(nodes(app.card({ p }), (n) => n.type === 'button').length, 0);
  }
  const button = nodes(app.card({ p: target, switching: target.id, disabled: true }), (n) => n.type === 'button')[0];
  assert.equal(button.props.disabled, true);
  assert.match(button.children.join(''), /切换中/);
});

test('active or unsupported targets never prompt or send a write', async () => {
  let prompts = 0;
  const app = setup({ confirm: () => { prompts++; return true; } });
  const click = handler(app);
  for (const p of [current, { ...target, providerId: 'glm' }, { ...target, account: { ...target.account, switchable: false } }]) await click(p);
  assert.equal(prompts, 0);
  assert.equal(app.calls.length, 0);
});

test('cancelled global confirmation never sends a request', async () => {
  const prompts = [];
  const app = setup({ confirm: (message) => { prompts.push(message); return false; } });
  await handler(app)(target);
  assert.equal(app.calls.length, 0);
  assert.match(prompts[0], /从：alpha/);
  assert.match(prompts[0], /切换到：beta/);
  assert.match(prompts[0], /所有 GPT 会话/);
  assert.match(prompts[0], /后续自动执行/);
  assert.equal(app.state.switching, null);
});

test('manual switch confirmation explains the on and off policies without enabling auto-switch', async () => {
  for (const mode of ['on', 'off']) {
    const prompts = [];
    const data = { ...snapshot, autoSwitch: { supported: true, mode, accountIds: [current.id, target.id] } };
    const result = { ...switched, autoSwitch: data.autoSwitch };
    const app = setup({ data, confirm: (message) => { prompts.push(message); return true; }, fetch: async () => ({ ok: true, json: async () => result }) });
    await handler(app)(target);
    assert.equal(app.calls.length, 1);
    assert.equal(app.calls[0][0], '/usage-lite/accounts/switch');
    assert.equal(app.state.data.autoSwitch.mode, mode);
    if (mode === 'on') {
      assert.match(prompts[0], /自动换号将继续运行/);
      assert.match(prompts[0], /参与名单/);
      assert.doesNotMatch(prompts[0], /80%|95%/);
      assert.match(prompts[0], /额度无法确认时不能切换/);
      assert.match(prompts[0], /先加入参与名单或关闭自动换号/);
    } else assert.match(prompts[0], /当前关闭，手动切换不会开启/);
  }
});

test('confirmed switch sends exact guarded payload and uses server active identity', async () => {
  const app = setup();
  await handler(app)(target);
  assert.equal(app.calls.length, 1);
  const [url, options] = app.calls[0];
  assert.equal(url, '/usage-lite/accounts/switch');
  assert.equal(options.headers['x-usage-lite-action'], 'switch-account');
  assert.deepEqual(JSON.parse(options.body), { id: target.id, expectedActiveId: current.id, expectedActiveAccountTag: snapshot.activeAccountTag, confirmed: true });
  assert.equal(app.state.data.providers.find((p) => p.account.active).id, target.id);
  assert.match(app.state.notice, /已全局切换到 beta/);
});

test('switch fails closed when an active account lacks a tag; no active account uses null guards', async () => {
  let prompts = 0;
  const unconfirmed = setup({ data: { ...snapshot, activeAccountTag: undefined }, confirm: () => { prompts++; return true; } });
  await handler(unconfirmed)(target);
  assert.equal(prompts, 0);
  assert.equal(unconfirmed.calls.length, 0);
  assert.match(unconfirmed.state.error, /无法确认当前账号/);

  const disconnected = setup({ data: { ...snapshot, activeAccountTag: null, providers: [target] } });
  await handler(disconnected)(target);
  assert.equal(disconnected.calls.length, 1);
  assert.deepEqual(JSON.parse(disconnected.calls[0][1].body), { id: target.id, expectedActiveId: null, expectedActiveAccountTag: null, confirmed: true });
});

test('double clicks cannot dispatch concurrent switches or quota refreshes', async () => {
  let finish;
  const app = setup({ fetch: () => new Promise((resolve) => { finish = resolve; }) });
  const click = handler(app);
  const pending = click(target);
  await click(target);
  const query = nodes(app.render(), (n) => n.type === 'button')[0];
  assert.equal(query.props.disabled, true);
  query.props.onClick();
  assert.equal(app.calls.length, 1);
  finish({ ok: true, json: async () => switched });
  await pending;
  assert.equal(app.state.switching, null);
});

test('unknown write outcome reconciles by GET without retry or false success', async () => {
  const app = setup({ fetch: async (_url, options) => {
    if (options?.method === 'POST') throw new Error('connection lost');
    return { ok: true, json: async () => switched };
  } });
  await handler(app)(target);
  assert.equal(app.calls.filter(([, options]) => options?.method === 'POST').length, 1);
  assert.equal(app.calls.length, 2);
  assert.equal(app.state.notice, null);
  assert.match(app.state.error, /未自动重试/);
  assert.equal(app.state.data.providers.find((p) => p.account.active).id, target.id);
});

test('server rejection and mismatched active identity never claim success', async () => {
  for (const response of [{ ok: false, error: '当前账号已变化', providers: snapshot.providers }, snapshot]) {
    const app = setup({ fetch: async (_url, options) => ({ ok: options?.method !== 'POST' || response.ok, status: 409, json: async () => response }) });
    await handler(app)(target);
    assert.equal(app.state.notice, null);
    assert.ok(app.state.error);
    assert.equal(app.state.switching, null);
  }
});

test('structured auto-policy rejections show host reason and keep the target expanded', async () => {
  for (const [status, code, error] of [
    [422, 'AUTO_TARGET_NOT_ENROLLED', '目标未加入参与名单，请先加入参与名单或关闭自动换号'],
    [422, 'AUTO_TARGET_QUOTA_UNAVAILABLE', '目标额度无法确认，未切换'],
    [422, 'AUTO_TARGET_FIVE_HOUR_LIMIT', '目标 5 小时额度耗尽，未切换'],
    [422, 'AUTO_TARGET_WEEKLY_RESERVE', '目标周额度耗尽，未切换'],
    [409, 'AUTO_STATE_CHANGED', '自动换号状态或名单已变化，请重新确认'],
    [503, 'AUTO_STATE_UNAVAILABLE', '自动换号状态不可读取，未切换'],
  ]) {
    const app = setup({ fetch: async (_url, opts) => opts?.method === 'POST'
      ? { ok: false, status, json: async () => ({ ok: false, code, error }) }
      : { ok: true, json: async () => snapshot } });
    app.expand();
    const pending = handler(app)(target);
    app.render(); app.runEffects();
    await pending;
    app.render(); app.runEffects();
    const tree = app.render();
    const targetCard = nodes(tree, (n) => n.props?.p?.id === target.id)[0];
    assert.ok(targetCard);
    const alerts = nodes(tree, (n) => n.props?.role === 'alert');
    assert.equal(alerts.length, 1);
    assert.equal(nodes(targetCard, (n) => n.props?.role === 'alert')[0].children[0], `切换到 beta：${error}`);
    toggle(tree).props.onClick();
    const collapsed = app.render();
    const collapsedAlerts = nodes(collapsed, (n) => n.props?.role === 'alert');
    assert.equal(collapsedAlerts.length, 1);
    assert.equal(collapsedAlerts[0].children[0], `切换到 beta：${error}`);
    assert.equal(app.state.notice, null);
    assert.equal(app.calls.length, 2);
    assert.equal(app.calls.filter(([, opts]) => opts?.method === 'POST').length, 1);
  }
});

test('a rejected target missing from the reconciled snapshot still shows its error', async () => {
  const error = '目标额度无法确认，未切换';
  const app = setup({ fetch: async (_url, opts) => opts?.method === 'POST'
    ? { ok: false, status: 422, json: async () => ({ ok: false, code: 'AUTO_TARGET_QUOTA_UNAVAILABLE', error }) }
    : { ok: true, json: async () => ({ ...snapshot, providers: [current] }) } });
  await handler(app)(target);
  const alerts = nodes(app.render(), (n) => n.props?.role === 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].children[0], `切换到 beta：${error}`);
});

test('other server errors retain the reason but do not claim the switch was rejected', async () => {
  for (const [status, code] of [[422, 'UNKNOWN_CODE'], [500, 'AUTO_TARGET_QUOTA_UNAVAILABLE'], [502, undefined], [503, undefined], [503, 'OTHER_ERROR'], [500, 'AUTO_STATE_UNAVAILABLE']]) {
    const app = setup({ fetch: async (_url, opts) => opts?.method === 'POST'
      ? { ok: false, status, json: async () => ({ ok: false, code, error: '后端报告额度查询失败' }) }
      : { ok: true, json: async () => switched } });
    await handler(app)(target);
    assert.match(app.state.error, /后端报告额度查询失败/);
    assert.match(app.state.error, /切换结果未确认/);
    assert.match(app.state.error, /未自动重试/);
    assert.equal(app.state.notice, null);
    assert.equal(app.state.data.providers.find((p) => p.account.active).id, target.id);
  }
});

// ── 多账号折叠组：默认只露当前号，展开后按行对比；单账号不折叠 ──────────────
const third = { id: 'openai-codex:gamma', providerId: 'openai-codex', account: { label: 'gamma', active: false, switchable: true } };
const glm = { id: 'zai-coding-cn', providerId: 'zai-coding-cn', label: 'GLM', status: 'ok', windows: [] };
function codexIds(tree) { return nodes(tree, (n) => n.props?.p?.providerId === 'openai-codex').map((n) => n.props.p.id); }
function toggle(tree) { return nodes(tree, (n) => n.props?.className === 'ur-toggle')[0]; }
function rowButtons(tree) { return nodes(tree, (n) => n.props?.className === 'ur-name'); }
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'object' ? text(tree.children) : String(tree);
}

test('multiple Codex accounts collapse to the active card with an expand toggle; GLM stays flat', () => {
  const app = setup({ data: { ...snapshot, providers: [current, target, third, glm] } });
  const tree = app.render();
  assert.deepEqual(codexIds(tree), [current.id]);
  const t = toggle(tree);
  assert.equal(t.props['aria-expanded'], false);
  assert.match(t.children.join(''), /管理账号 · 3/);
  assert.ok(nodes(tree, (n) => n.props?.p?.id === glm.id).length === 1);
  assert.equal(nodes(tree, (n) => n.props?.p?.id === glm.id)[0].props.embedded, false);
});

test('expanding reveals every account with the active one first; collapsing returns to one card', () => {
  const app = setup({ data: { ...snapshot, providers: [target, third, current] } });
  toggle(app.render()).props.onClick();
  const open = app.render();
  assert.deepEqual(rowButtons(open).map(text), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(codexIds(open), []);
  rowButtons(open)[1].props.onClick();
  const selected = app.render();
  assert.deepEqual(codexIds(selected), [target.id]);
  assert.equal(nodes(selected, (n) => n.props?.['aria-label'] === '切换使用 beta').length, 1);
  assert.equal(nodes(selected, (n) => n.props?.['aria-label'] === '切换使用 alpha').length, 0);
  rowButtons(selected)[2].props.onClick();
  assert.deepEqual(codexIds(app.render()), [third.id]);
  rowButtons(app.render())[2].props.onClick();
  assert.deepEqual(codexIds(app.render()), []);
  assert.equal(app.calls.length, 0);
  const t = toggle(open);
  assert.equal(t.props['aria-expanded'], true);
  assert.match(t.children.join(''), /^收起/);
  t.props.onClick();
  assert.deepEqual(codexIds(app.render()), [current.id]);
});

test('manual switch guidance appears alongside switch targets, not the collapsed active account', () => {
  for (const mode of ['on', 'off']) {
    const data = { ...snapshot, autoSwitch: { supported: true, mode, accountIds: [current.id, target.id] } };
    const app = setup({ data });
    const hints = () => nodes(app.render(), (n) => n.type === 'div' && n.children[0]?.startsWith?.('手动切换需确认'));
    assert.equal(hints().length, 0);
    toggle(app.render()).props.onClick();
    assert.equal(hints().length, 0);
    rowButtons(app.render())[1].props.onClick();
    const copy = hints()[0].children.join('');
    assert.match(copy, /影响所有 GPT 会话的新请求/);
    assert.equal(copy.includes('仅限已参与且额度可用的账号'), mode === 'on');
    toggle(app.render()).props.onClick();
    assert.equal(hints().length, 0);
  }
});

test('only a validated standby is ready, while the expanded cache still shows every account', () => {
  const extra = (label) => ({ ...third, id: `openai-codex:${label}`, account: { ...third.account, label } });
  const outside = extra('outside'), pending = extra('old'), high = extra('high');
  const providers = [outside, high, third, pending, current, target].map((p) => ({ ...p,
    status: p === pending ? 'stale' : 'ok', windows: [
      { windowSeconds: 604800, usedPercent: 14 }, { windowSeconds: 18000, usedPercent: p === high ? 80 : 7 },
    ],
  }));
  const autoSwitch = { supported: true, mode: 'on', accountIds: providers.slice(1).map((p) => p.id),
    standby: { id: target.id, checkedAt: Date.now(), validUntil: Date.now() + 300_000 }, reserve: {
    [current.id]: { status: 'current' }, [target.id]: { status: 'ready' },
    [third.id]: { status: 'ready' }, [high.id]: { status: 'cooling', resetAt: Date.now() + 38 * 60000 },
    [pending.id]: { status: 'unavailable' },
  } };
  const app = setup({ data: { ...snapshot, providers, autoSwitch } });
  const metrics = () => text(nodes(app.render(), (n) => n.props?.className === 'ua-summary'));
  assert.match(metrics(), /5 个账号参与1 个冷却中热备 beta · 已就绪/);
  assert.deepEqual(codexIds(app.render()), [current.id]);
  app.expand();
  const tree = app.render();
  assert.deepEqual(rowButtons(tree).map(text), ['alpha', 'beta', 'gamma', 'high', 'old', 'outside']);
  assert.deepEqual(nodes(tree, (n) => n.type === 'th').map(text), ['账号', '5 小时已用', '本周已用', '状态']);
  const rows = nodes(tree, (n) => n.props?.['data-status']);
  assert.deepEqual(nodes(rows[1], (n) => n.type === 'i').map((n) => n.props.style['--pct']), ['7%', '14%']);
  assert.equal(text(rows[1]), 'beta7%14%热备');
  assert.equal(text(rows[2]), 'gamma7%14%候选');
  assert.equal(text(rows[3]), 'high80%14%冷却中');
  rowButtons(tree)[3].props.onClick();
  assert.match(text(app.render()), /5 小时已用 80% ≥ 80% · .*重置，重新校验前不参与自动接力/);
  assert.equal(text(rows[4]), 'old——待确认');
  assert.equal(text(rows[5]), 'outside7%14%未参与');
  assert.match(text(tree), /额度缓存/);
  assert.doesNotMatch(text(tree), /可接班|<95%|<80%/);
  autoSwitch.standby = null;
  assert.match(metrics(), /热备未就绪/);
  assert.equal(app.calls.length, 0);
});

test('expired, malformed, missing or ineligible standby never becomes ready from cache alone', (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const standby = { id: target.id, checkedAt: now - 100, validUntil: now + 60_000 };
  const autoSwitch = { supported: true, mode: 'on', status: '热备就绪', accountIds: [current.id, target.id],
    reserve: { [target.id]: { status: 'ready', validUntil: now + 60_000 } } };
  const app = setup({ data: { ...snapshot, providers: [current, target, third], autoSwitch } });
  const metrics = () => text(nodes(app.render(), (n) => n.props?.className === 'ua-summary'));
  for (const change of [{ checkedAt: null }, { checkedAt: now + 1 }, { validUntil: now }, { id: current.id },
    { validUntil: null }, { id: third.id }, { id: 'absent' }]) {
    autoSwitch.standby = { ...standby, ...change };
    assert.match(metrics(), /热备未就绪/);
    assert.doesNotMatch(metrics(), /已就绪|热备就绪/);
  }
  autoSwitch.standby = standby;
  assert.match(metrics(), /热备 beta · 已就绪/);
  autoSwitch.mode = 'paused';
  assert.doesNotMatch(metrics(), /已就绪/);
  autoSwitch.mode = 'on';
  autoSwitch.standby = null;
  autoSwitch.reserve[target.id] = { status: 'standby', validUntil: now + 1 };
  assert.match(metrics(), /热备未就绪/);
  autoSwitch.reserve[target.id] = { status: 'weekly', validUntil: now + 1 };
  assert.match(metrics(), /1 个冷却中/);
  app.expand();
  assert.match(text(app.render()), /周耗尽/);
  autoSwitch.reserve[target.id].validUntil = now;
  assert.doesNotMatch(metrics(), /冷却中/);
  assert.equal(app.calls.length, 0);
});

test('a single Codex account renders flat with no toggle', () => {
  const app = setup({ data: { ...snapshot, providers: [current, glm] } });
  const tree = app.render();
  assert.deepEqual(codexIds(tree), [current.id]);
  assert.equal(toggle(tree), undefined);
});

test('expanded group collapses again once a switch finishes', async () => {
  const app = setup();
  app.expand();
  assert.deepEqual(rowButtons(app.render()).map(text), ['alpha', 'beta']);
  const pending = handler(app)(target);
  app.render(); app.runEffects(); // 切换中那帧：effect 记下 wasSwitching = true
  await pending;
  await flush();
  assert.equal(app.state.switching, null);
  app.render(); app.runEffects(); // 切换结束那帧：switching 回到 null → 收起
  // 切换后服务端快照里 beta 成为当前号，组自动收起，只露新的当前号。
  assert.deepEqual(codexIds(app.render()), [target.id]);
});
test('duplicate display names show stable snapshot labels in cards and confirmations', async () => {
  const a = { ...current, account: { ...current.account, displayName: '同名' } };
  const b = { ...target, account: { ...target.account, displayName: '同名' } };
  const prompts = [];
  const app = setup({ data: { ...snapshot, providers: [a, b] }, confirm: (message) => { prompts.push(message); return false; } });
  const tree = app.card({ p: b });
  assert.equal(nodes(tree, (n) => n.props?.['aria-label'] === '切换使用 同名（快照：beta）').length, 1);
  assert.ok(nodes(tree, (n) => n.type === 'div' && n.children.includes('同名（快照：beta）')).length);
  await handler(app)(b);
  assert.match(prompts[0], /从：同名（快照：alpha）/);
  assert.match(prompts[0], /切换到：同名（快照：beta）/);
  assert.equal(app.calls.length, 0);
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
