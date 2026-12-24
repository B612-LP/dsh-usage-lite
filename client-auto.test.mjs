import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = (await readFile(new URL('./client.js', import.meta.url), 'utf8'))
  .replace('exports.apply = apply;', 'exports.QuotaSection = QuotaSection; exports.apply = apply;');
const route = '/usage-lite/accounts/auto-switch';
const quota = '/usage-lite/quotas';
const now = Date.now();
const card = (alias, plan, opts = {}) => ({
  id: `openai-codex:${alias}`, providerId: 'openai-codex', plan,
  status: opts.status ?? 'ok', account: { label: alias, active: opts.active === true, switchable: opts.switchable ?? true },
});
const plus = card('alpha', 'plus', { active: true });
const lite = card('beta', 'prolite');
const spare = card('spare', 'plus');
const roster = [plus.id, lite.id];
const ineligible = [card('free', 'free'), card('pro', 'pro'), card('pending', null, { status: 'pending' }),
  card('stale', 'plus', { status: 'stale' }), card('unsaved', 'plus', { switchable: false })];
const snapshot = (mode, accountIds = [], more = {}) => ({
  ok: true, queriedAt: now, activeAccountTag: 'tag-alpha', canRenew: true, providers: [plus, lite, ...ineligible],
  autoSwitch: { supported: true, mode, accountIds, rosterTag: 'a'.repeat(64), status: '', lastSwitch: null }, ...more,
});
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Test request/handler behavior and effect lifetimes using the same module-table stubs as the other client tests.
function setup({ data = snapshot('off'), cache, allow = () => true, fetch = async () => response(data), visibility = 'visible', clock = Date } = {}) {
  let client, hooks, cursor, phase, timerId = 0, mounted = false;
  const sectionHooks = [{ value: { data, busy: false, renewing: false, error: null, switching: null, notice: null } }];
  const controlHooks = [], groupHooks = [];
  const timers = new Map();
  const listeners = new Set();
  const calls = [];
  const prompts = [];
  const document = {
    visibilityState: visibility,
    addEventListener: (type, callback) => { if (type === 'visibilitychange') listeners.add(callback); },
    removeEventListener: (type, callback) => { if (type === 'visibilitychange') listeners.delete(callback); },
  };
  function slot(make) { const i = cursor++; return hooks[i] ??= make(); }
  function invoke(type, props, slots) { hooks = slots; cursor = 0; return type(props); }
  const same = (a, b) => a?.length === b?.length && a.every((value, i) => Object.is(value, b[i]));
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => {
      const entry = slot(() => ({ value }));
      return [entry.value, (next) => { entry.value = typeof next === 'function' ? next(entry.value) : next; }];
    },
    useRef: (current) => slot(() => ({ current })),
    useCallback: (callback, deps) => {
      const entry = slot(() => ({ callback, deps }));
      if (!same(entry.deps, deps)) Object.assign(entry, { callback, deps });
      return entry.callback;
    },
    useEffect: (callback, deps) => {
      const entry = slot(() => ({}));
      if (mounted && !same(entry.deps, deps)) phase.push(() => {
        entry.cleanup?.();
        entry.deps = deps;
        entry.cleanup = callback();
      });
    },
  };
  vm.runInNewContext(source, {
    window: {
      addEventListener() {}, removeEventListener() {},
      confirm: (message) => { prompts.push(message); return allow(); },
      __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } },
    },
    document, Date: clock, AbortController,
    fetch: async (url, opts) => { calls.push({ url, opts }); return fetch(url, opts); },
    setInterval: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    clearInterval: (id) => timers.delete(id),
    setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  function render() {
    phase = [];
    const tree = invoke(client.QuotaSection, { cache }, sectionHooks);
    for (const name of ['QuotaPreview', 'QuotaWindow']) {
      for (const node of nodes(tree, n => n.type?.name === name)) node.children = [invoke(node.type, node.props, [])];
    }
    for (const node of nodes(tree, (n) => n.type?.name === 'AutoSwitchControls')) node.children = [invoke(node.type, node.props, controlHooks)];
    for (const node of nodes(tree, (n) => n.type?.name === 'CodexAccountGroup')) node.children = [invoke(node.type, node.props, groupHooks)];
    for (const node of nodes(tree, (n) => n.type?.name === 'QuotaProviderCard')) node.children = [invoke(node.type, node.props, [])];
    phase.forEach((effect) => effect());
    return tree;
  }
  return {
    render, calls, prompts, timers, listeners,
    get state() { return sectionHooks[0].value; },
    updateData: (next) => { sectionHooks[0].value = { ...sectionHooks[0].value, data: next }; },
    mount: () => { mounted = true; render(); },
    unmount: () => { sectionHooks.forEach((entry) => entry.cleanup?.()); mounted = false; },
    setVisibility: (value) => { document.visibilityState = value; listeners.forEach((fn) => fn()); },
    async tick(delay) {
      const next = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(next, `no scheduled ${delay}ms timer`);
      timers.delete(next[0]);
      await next[1].callback();
    },
  };
}

function nodes(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap((item) => nodes(item, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.children, predicate)];
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean' || tree.type === 'style') return '';
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  return typeof tree === 'object' ? text(tree.children) : String(tree);
}
const button = (app, label) => nodes(app.render(), (n) => n.type === 'button' && text(n) === label)[0];
const options = (app) => nodes(app.render(), (n) => n.type === 'label');
const checkbox = (app, alias) => options(app).find((n) => n.children[1].children[0] === alias)?.children[0];
const choose = (app, alias, checked = true) => checkbox(app, alias).props.onChange({ target: { checked } });

test('opening shows placeholders, reopening shows only display data until a fresh GET confirms the active identity', async () => {
  const cache = {};
  const first = setup({ data: null, cache, fetch: async () => response(snapshot('on', roster, {
    providers: [{ ...plus, accountTag: 'tag-alpha', lastSuccessAt: now, windows: [{ label: '周窗口', usedPercent: 35 }] }, lite],
  })) });
  first.mount();
  assert.equal(nodes(first.render(), n => n.props?.className === 'ul-quota').length, 2);
  await settle();
  first.render();
  first.unmount();
  assert.doesNotMatch(JSON.stringify(cache), /alpha|beta|accountTag|rosterTag|refreshOnOpen/);
  const pending = deferred();
  const next = setup({ data: null, cache, fetch: () => pending.promise });
  next.mount();
  const preview = next.render();
  assert.match(text(preview), /上次额度.*35%/);
  assert.equal(nodes(preview, n => n.type === 'button').length, 0);
  assert.equal(next.timers.size, 0);
  assert.equal(next.calls.length, 1);
  pending.resolve(response(snapshot('off', [], { providers: [card('new', 'plus', { active: true })] })));
  await settle();
  assert.match(text(next.render()), /当前 new/);
  assert.doesNotMatch(text(next.render()), /35%|alpha/);
  assert.equal(next.calls.length, 1);
  next.unmount();
});

test('expired previews are hidden, rejected reads purge the preview and closing cancels the request', async () => {
  const cache = { preview: { at: now - 600_001, cards: [{ title: 'expired' }] } };
  const app = setup({ data: null, cache, fetch: async () => response(null, 403) });
  app.mount();
  assert.doesNotMatch(text(app.render()), /expired/);
  await settle();
  assert.equal(cache.preview, null);
  assert.match(text(app.render()), /读取额度缓存失败/);
  app.unmount();
  const pending = deferred();
  const late = setup({ data: null, cache, fetch: () => pending.promise });
  late.mount();
  late.unmount();
  assert.equal(late.calls[0].opts.signal.aborted, true);
  pending.resolve(response(snapshot('on', roster)));
  await settle();
  assert.equal(late.state.data, null);
  assert.equal(cache.preview, null);
});

async function selectRoster(app) {
  button(app, '设置参与账号').props.onClick();
  choose(app, 'alpha');
  choose(app, 'beta');
}

test('legacy snapshots have no controls; unsupported profiles show no writable control or poll', async () => {
  for (const autoSwitch of [undefined, { supported: false, mode: 'off', accountIds: [], status: '此配置暂不可用' }]) {
    const data = snapshot('off', [], { autoSwitch });
    const app = setup({ data, fetch: async () => response(data) });
    app.mount();
    await settle();
    assert.equal(Boolean(nodes(app.render(), (n) => n.props?.['aria-label'] === 'Codex 自动换号').length), Boolean(autoSwitch));
    assert.equal(button(app, '设置参与账号'), undefined);
    assert.equal(app.calls.length, 1);
    assert.equal(app.timers.size, 0);
    app.unmount();
  }
});

test('auto-switch selections and confirmation disambiguate duplicate display names', async () => {
  const a = { ...plus, account: { ...plus.account, displayName: '同名' } };
  const b = { ...lite, account: { ...lite.account, displayName: '同名' } };
  const app = setup({ data: snapshot('off', [], { providers: [a, b] }), allow: () => false });
  button(app, '设置参与账号').props.onClick();
  const [first, second] = options(app);
  assert.match(text(first), /同名\s+当前使用\s+快照 alpha\s+Plus/);
  assert.match(text(second), /同名\s+快照 beta\s+Pro Lite/);
  for (const option of options(app)) option.children[0].props.onChange({ target: { checked: true } });
  await button(app, '开启自动换号').props.onClick();
  assert.match(app.prompts[0], /同名（快照：alpha）、同名（快照：beta）/);
  assert.equal(app.calls.length, 0);
});

test('opt-in starts empty, excludes unknown and other plans, and cancellation sends no write', async () => {
  const app = setup({ allow: () => false });
  assert.match(text(app.render()), /未开启/);
  assert.equal(options(app).length, 0);
  button(app, '设置参与账号').props.onClick();
  assert.equal(options(app).length, 2);
  assert.equal(checkbox(app, 'alpha').props.checked, false);
  assert.equal(checkbox(app, 'beta').props.checked, false);
  choose(app, 'beta');
  assert.equal(button(app, '开启自动换号').props.disabled, true);
  choose(app, 'alpha');
  assert.equal(button(app, '开启自动换号').props.disabled, false);
  await button(app, '开启自动换号').props.onClick();
  assert.equal(app.calls.length, 0);
  assert.match(app.prompts[0], /参与账号：beta、alpha/);
  assert.match(app.prompts[0], /所有 GPT 会话后续的新请求/);
  assert.equal(app.state.data.autoSwitch.mode, 'off');
});

test('enabling sends exact selection, retains roster, and newcomers stay out until saved', async () => {
  const accounts = [plus, lite, spare, ...ineligible];
  const app = setup({ fetch: async (_url, opts) => response(snapshot('on', JSON.parse(opts.body).accountIds, { providers: accounts })) });
  await selectRoster(app);
  await button(app, '开启自动换号').props.onClick();
  const [{ url, opts }] = app.calls;
  assert.equal(url, route);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.mode, 'same-origin');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.headers['content-type'], 'application/json');
  assert.equal(opts.headers['x-usage-lite-action'], 'auto-switch');
  assert.deepEqual(JSON.parse(opts.body), { operation: 'enable', accountIds: roster, rosterTag: 'a'.repeat(64) });
  assert.match(text(app.render()), /2 个账号参与/);
  assert.doesNotMatch(text(app.render()), /beta|spare/);
  button(app, '参与名单').props.onClick();
  assert.equal(checkbox(app, 'alpha').props.checked, true);
  assert.equal(checkbox(app, 'beta').props.checked, true);
  assert.equal(checkbox(app, 'spare').props.checked, false);
  assert.equal(button(app, '保存参与账号').props.disabled, true);
  choose(app, 'spare');
  await button(app, '保存参与账号').props.onClick();
  assert.equal(app.prompts.length, 1);
  assert.deepEqual(JSON.parse(app.calls[1].opts.body), { operation: 'enable', accountIds: [...roster, spare.id], rosterTag: 'a'.repeat(64) });
});

test('the standby badge expires locally without waiting for another request or leaking timers', async () => {
  let time = now;
  const clock = class extends Date { static now() { return time; } };
  const data = snapshot('on', roster);
  data.autoSwitch.standby = { id: lite.id, checkedAt: time - 1000, validUntil: time + 5000 };
  data.autoSwitch.status = '热备就绪';
  const app = setup({ data, clock });
  app.mount();
  await settle();
  assert.match(text(app.render()), /热备 beta · 已就绪/);
  const state = app.state;
  time += 5000;
  await app.tick(5000);
  assert.notEqual(app.state, state);
  assert.match(text(app.render()), /热备未就绪/);
  assert.equal(app.calls.length, 1);
  app.unmount();
  assert.equal(app.timers.size, 0);
});

test('summary hides routine messages but surfaces unfamiliar status and keeps full switch time', () => {
  const data = snapshot('on', roster);
  data.autoSwitch.lastSwitch = { from: 'beta', to: 'alpha', at: now };
  const app = setup({ data });
  for (const status of ['等待后台检查', '仍在使用当前 Plus，无需换号']) {
    data.autoSwitch.status = status;
    const tree = app.render();
    assert.ok(!text(tree).includes(status));
    assert.match(text(tree), /已开启.*2 个账号参与/);
    assert.doesNotMatch(text(tree), /上次切换/);
    button(app, '参与名单').props.onClick();
    const details = app.render();
    assert.match(text(details), /上次切换\s+beta → alpha/);
    assert.equal(nodes(details, (n) => n.type === 'time')[0].props.dateTime, new Date(now).toISOString());
    button(app, '收起').props.onClick();
  }
  data.autoSwitch.status = '无法确认当前套餐';
  assert.match(text(app.render()), /无法确认当前套餐/);
});

test('managing a draft and cancelling never writes or changes the committed count', () => {
  const app = setup({ data: snapshot('on', roster, { providers: [plus, lite, spare] }) });
  assert.equal(button(app, '参与名单').props['aria-expanded'], false);
  assert.equal(button(app, '关闭自动换号'), undefined);
  button(app, '参与名单').props.onClick();
  assert.equal(button(app, '收起').props['aria-expanded'], true);
  choose(app, 'spare');
  assert.match(text(app.render()), /2 个账号参与.*已选 3 个账号/);
  button(app, '取消编辑').props.onClick();
  assert.equal(options(app).length, 0);
  button(app, '参与名单').props.onClick();
  assert.equal(checkbox(app, 'spare').props.checked, false);
  assert.equal(app.calls.length, 0);
});

test('rules are tucked into the editor and do not promise an automatic pause', () => {
  const app = setup({ data: snapshot('on', roster) });
  assert.doesNotMatch(text(app.render()), /手动切换|换号规则/);
  button(app, '参与名单').props.onClick();
  const rules = nodes(app.render(), (n) => n.type === 'details' && text(n).includes('换号规则'))[0];
  assert.ok(!rules.props?.open);
  const copy = text(rules);
  assert.match(copy, /换号规则/);
  assert.match(copy, /手动切换不会暂停/);
  assert.match(copy, /额度无法确认时不能切换/);
  assert.match(copy, /先加入参与名单或关闭自动换号/);
  assert.match(copy, /手动切换不会开启/);
  assert.match(copy, /明确额度耗尽或登录失效.*每 5 分钟评估热备/);
  assert.match(copy, /先接力.*此前已失效.*后台尝试续期一次.*结果不明时只复核.*重新检查.*不续期、不切换账号/);
  assert.match(copy, /备用账号 5 小时已用 ≥ 80% 时冷却.*当前账号不提前切换/);
  assert.doesNotMatch(copy, /手动换号会暂停自动换号|95%/);
});

test('pending plans direct to the quota query; saved but ineligible accounts can be removed', () => {
  const app = setup({ data: snapshot('on', [...roster, ineligible[3].id]) });
  button(app, '参与名单').props.onClick();
  assert.equal(checkbox(app, 'stale').props.checked, true);
  assert.match(text(options(app)[0]), /stale.*额度待确认/);
  assert.match(text(app.render()), /先处理名单顶部的异常账号/);
  assert.equal(button(app, '保存参与账号').props.disabled, true);
  choose(app, 'stale', false);
  assert.equal(checkbox(app, 'stale'), undefined);
  assert.equal(button(app, '保存参与账号').props.disabled, false);

  const unknown = setup({ data: snapshot('off', [], { providers: ineligible }) });
  button(unknown, '设置参与账号').props.onClick();
  assert.match(text(unknown.render()), /请先刷新账号额度/);
  assert.equal(button(unknown, '开启自动换号').props.disabled, true);
});

test('paused reason and switch history are visible; resume and close send no confirmation', async () => {
  const paused = snapshot('paused', roster);
  paused.autoSwitch.status = '手动切换后已暂停';
  paused.autoSwitch.lastSwitch = { from: 'beta', to: 'alpha', at: now };
  const app = setup({ data: paused, fetch: async (_url, opts) => response(snapshot(JSON.parse(opts.body).operation === 'resume' ? 'on' : 'off', roster)) });
  assert.match(text(app.render()), /已暂停.*手动切换后已暂停/);
  button(app, '参与名单').props.onClick();
  assert.match(text(app.render()), /上次切换\s+beta → alpha/);
  button(app, '收起').props.onClick();
  await button(app, '恢复自动换号').props.onClick();
  button(app, '参与名单').props.onClick();
  await button(app, '关闭自动换号').props.onClick();
  assert.deepEqual(app.calls.map(({ opts }) => JSON.parse(opts.body)), [{ operation: 'resume' }, { operation: 'disable' }]);
  assert.equal(app.prompts.length, 0);
  assert.match(text(app.render()), /未开启.*已保存 2 个账号/);
  button(app, '设置参与账号').props.onClick();
  assert.equal(checkbox(app, 'alpha').props.checked, true);
  assert.equal(checkbox(app, 'beta').props.checked, true);
});

test('authorized validation reports the host reason; an unknown outcome reconciles without a retry', async () => {
  const invalid = setup({ fetch: async () => response({ ok: false, error: '所选账号的套餐已变化' }, 400) });
  await selectRoster(invalid);
  await button(invalid, '开启自动换号').props.onClick();
  assert.equal(invalid.calls.length, 1);
  assert.match(text(invalid.render()), /套餐已变化/);
  assert.equal(checkbox(invalid, 'alpha').props.checked, true);

  const lost = setup({ fetch: async (_url, opts) => {
    if (opts.method === 'POST') throw new Error('raw internal failure');
    return response(snapshot('on', roster));
  } });
  await selectRoster(lost);
  await button(lost, '开启自动换号').props.onClick();
  assert.equal(lost.calls.length, 2);
  assert.ok(lost.calls[1].url.startsWith(`${quota}?`));
  assert.match(text(lost.render()), /已开启/);
  assert.match(text(lost.render()), /未自动重试/);
  assert.doesNotMatch(text(lost.render()), /raw internal failure/);
});

test('rejected roster eligibility reconciles from off, preserves the draft, and disables resubmit', async () => {
  const changed = snapshot('off', [], { providers: [{ ...plus, plan: 'free' }, lite, spare] });
  const app = setup({ fetch: async (url) => url === route
    ? response({ ok: false, error: '名单只能包含已确认的 Plus 或 Pro Lite 账号' }, 422)
    : response(changed) });
  await selectRoster(app);
  await button(app, '开启自动换号').props.onClick();
  assert.deepEqual(app.calls.map(({ url }) => url.split('?')[0]), [route, quota]);
  assert.equal(app.state.data, changed);
  assert.match(text(options(app)[0]), /alpha.*套餐不符合条件/);
  assert.equal(nodes(app.render(), n => n.props?.className === 'ua-issues').length, 0); // draft is not a live roster
  assert.equal(checkbox(app, 'alpha').props.checked, true);
  assert.equal(checkbox(app, 'beta').props.checked, true);
  assert.equal(checkbox(app, 'spare').props.checked, false);
  assert.equal(button(app, '开启自动换号').props.disabled, true);
  choose(app, 'alpha', false);
  choose(app, 'spare');
  assert.equal(button(app, '开启自动换号').props.disabled, false);
});

test('visible engaged polling uses cached GET, aborts on hide, and cleans up on unmount', async () => {
  const on = snapshot('on', roster);
  const switched = snapshot('paused', roster, { providers: [card('alpha', 'plus'), card('beta', 'prolite', { active: true })] });
  const waiting = deferred();
  let reads = 0;
  const app = setup({ data: on, visibility: 'hidden', fetch: async () => {
    reads++;
    return reads === 1 ? response(on) : reads === 2 ? waiting.promise : response(switched);
  } });
  app.mount();
  await settle();
  assert.equal(app.calls.length, 1);
  assert.equal(app.timers.size, 0);
  app.setVisibility('visible');
  const pending = app.tick(0);
  const second = app.calls[1];
  assert.equal(second.opts.method ?? 'GET', 'GET');
  assert.match(second.url, /^\/usage-lite\/quotas\?t=\d+$/);
  app.setVisibility('hidden');
  assert.equal(second.opts.signal.aborted, true);
  waiting.resolve(response(switched));
  await pending;
  assert.equal(app.state.data, on);
  app.setVisibility('visible');
  await app.tick(0);
  assert.equal(app.state.data, switched);
  assert.equal(app.timers.size, 1);
  assert.equal(app.prompts.length, 0);
  app.unmount();
  assert.equal(app.timers.size, 0);
  assert.equal(app.listeners.size, 0);
});

test('late status never overrides a foreground renewal or disable; polling skips a locked operation', async () => {
  for (const action of ['续期当前账号', '关闭自动换号']) {
    const on = snapshot('on', roster);
    const newer = snapshot(action === '关闭自动换号' ? 'off' : 'on', roster, { queriedAt: now + 1, message: '当前账号续期成功。' });
    const oldStatus = deferred();
    const actionPending = deferred();
    let reads = 0;
    const app = setup({ data: on, fetch: async (_url, opts) => opts.method === 'POST'
      ? actionPending.promise : ++reads === 1 ? response(on) : oldStatus.promise });
    app.mount();
    await settle();
    const late = app.tick(30_000);
    if (action === '关闭自动换号') button(app, '参与名单').props.onClick();
    const operation = button(app, action).props.onClick();
    assert.equal(button(app, action === '关闭自动换号' ? '收起' : '参与名单').props.disabled, true);
    oldStatus.resolve(response(snapshot('paused', roster)));
    await late;
    await app.tick(30_000); // still locked by the foreground operation: no overlapping status GET
    assert.equal(app.calls.length, 3);
    assert.equal(app.state.data, on);
    actionPending.resolve(response(newer));
    await operation;
    app.render();
    assert.equal(app.state.data, newer);
    if (action === '续期当前账号') assert.match(app.state.notice, /续期成功/);
    else assert.equal(app.timers.size, 0);
    app.unmount();
  }
});

test('network uncertainty never disqualifies selected plans or authorizes a save', () => {
  const pending = { ...lite, status: 'stale', failureKind: 'timeout', error: '请求超时' };
  const data = snapshot('on', roster, { providers: [plus, pending, spare], networkUnavailable: true });
  const app = setup({ data });
  button(app, '参与名单').props.onClick();
  choose(app, 'spare');
  for (const networkUnavailable of [true, false]) {
    app.updateData({ ...data, networkUnavailable });
    assert.doesNotMatch(text(app.render()), /套餐无法确认|不可参与|账号不足|请求超时/);
    assert.match(text(options(app)), /Pro Lite.*网络异常，等待恢复/);
    assert.doesNotMatch(text(app.render()), /其他异常|需要你处理|重新检查 beta/);
    assert.equal(button(app, '保存参与账号').props.disabled, true);
  }
  app.updateData({ ...data, providers: [plus, { ...pending, failureKind: 'auth', error: '需要登录' }, spare] });
  assert.match(text(options(app)[0]), /beta.*登录失效/);
  assert.match(text(app.render()), /1 个需要你处理.*登录失效，续期情况未知/);
  app.updateData({ ...data, networkUnavailable: false, providers: [plus, lite, spare] });
  assert.equal(button(app, '保存参与账号').props.disabled, false);
});

test('collapsed summary names only roster problems; auth takes precedence over stale standby, cache and network', () => {
  const failed = { ...lite, account: { ...lite.account, displayName: '备用乙' }, accountTag: 'tag-beta',
    status: 'stale', failureKind: 'timeout', authBlocked: true, error: 'private error details' };
  const other = { ...ineligible[0], accountTag: 'tag-free' };
  const outside = { ...ineligible[3], failureKind: 'auth' };
  const data = snapshot('on', [plus.id, other.id, spare.id, failed.id], { providers: [plus, spare, other, outside, failed] });
  data.autoSwitch.standby = { id: failed.id, checkedAt: now, validUntil: now + 60_000 };
  data.autoSwitch.reserve = { [spare.id]: { status: 'cooling', validUntil: now + 60_000 } };
  const app = setup({ data });
  assert.match(text(app.render()), /4 个账号参与.*1 个冷却中.*热备未就绪.*1 个需要你处理.*1 个其他异常.*备用乙.*登录失效.*free.*套餐不符合/);
  assert.doesNotMatch(text(app.render()), /已就绪|stale|private error|tag-beta|部分已选账号/);
  button(app, '参与名单').props.onClick();
  assert.match(text(options(app)[0]), /备用乙.*快照 beta.*登录失效/);
  assert.match(text(options(app)[1]), /free.*套餐不符合条件/);
  assert.match(text(options(app)), /spare.*冷却中/);
  choose(app, '备用乙', false);
  assert.match(text(app.render()), /1 个需要你处理.*1 个其他异常.*备用乙.*登录失效/);
  assert.equal(app.calls.length, 0);
});

test('missing snapshots and rejected quota reads are named, not treated as failed logins or rechecked without tags', () => {
  const unavailable = { ...lite, status: 'error', failureKind: 'blocked', error: 'private details' };
  const data = snapshot('on', [...roster, 'openai-codex:gone'], { providers: [plus, unavailable] });
  const app = setup({ data });
  assert.match(text(app.render()), /2 个其他异常.*beta.*额度查询被拒绝.*快照 gone.*未找到账号快照/);
  assert.doesNotMatch(text(app.render()), /重新授权|登录失效|private details/);
  assert.equal(button(app, '重新检查'), undefined);
  button(app, '参与名单').props.onClick();
  assert.match(text(options(app)[1]), /快照 gone.*未找到账号快照/);
  assert.equal(button(app, '保存参与账号').props.disabled, true);
});

test('auth states distinguish background renewal, uncertainty, verification and manual reauthorization', () => {
  const failed = { ...lite, accountTag: 'tag-beta', authBlocked: true }; // even a stale ok flag is not authority
  const data = snapshot('on', roster, { providers: [plus, failed, spare] });
  const app = setup({ data });
  button(app, '参与名单').props.onClick();
  choose(app, 'spare');
  for (const [authRecovery, group, label] of [
    ['queued', '自动修复中', /等待自动检查，尚未续期/],
    ['checking', '自动修复中', /核实登录状态/],
    ['renewing', '自动修复中', /正在自动续期.*复核/],
    ['uncertain', '待自动复核', /续期结果不明.*自动复核.*不重复续期/],
    ['verify', '待自动复核', /已续期.*等待自动复核/],
    ['reauthorize', '需要你处理', /自动续期被拒绝.*为该账号重新授权/],
    ['invalid', '需要你处理', /尝试续期后复核仍未通过.*为该账号重新授权/],
    ['unavailable', '需要你处理', /无法安全续期.*检查该账号/],
    ['paused', '需要你处理', /自动修复未启用.*检查该账号/],
  ]) {
    app.updateData({ ...data, providers: [plus, { ...failed, authRecovery }, spare] });
    const tree = app.render();
    assert.ok(text(nodes(tree, n => n.props?.className === 'ua-summary')).includes(`1 个${group}`));
    const issues = text(nodes(tree, n => n.props?.className === 'ua-issues'));
    assert.match(issues, label);
    assert.match(text(options(app)[0]), label);
    assert.doesNotMatch(text(tree), /设置 → 模型|重新登录|续期请求/);
    assert.doesNotMatch(issues, /时间未知/);
    const manual = group === '需要你处理';
    assert.equal(issues.includes('无需操作'), !manual);
    assert.equal(!!button(app, '重新检查'), manual);
    if (!manual) assert.doesNotMatch(text(tree), /请先处理名单顶部/);
    assert.equal(button(app, '重新授权'), undefined);
    assert.equal(button(app, '保存参与账号').props.disabled, true);
  }
  assert.equal(app.calls.length, 0);
});

test('mixed issues put human tasks first, show actual attempt times and keep automatic work read-only', () => {
  const fail = (p, authRecovery) => ({ ...p, accountTag: 'tag', authRecovery, authBlocked: true,
    status: 'stale', failureKind: 'timeout', authAttemptAt: now });
  const providers = [plus, fail(lite, 'uncertain'), fail(spare, 'renewing'), fail(card('manual', 'plus'), 'reauthorize')];
  const app = setup({ data: snapshot('on', providers.map(p => p.id), { providers }) });
  assert.match(text(app.render()), /1 个需要你处理.*1 个自动修复中.*1 个待自动复核.*manual.*被拒绝.*续期请求 \d\d:\d\d/);
  assert.equal(button(app, '重新检查').props['aria-label'], '重新检查 manual');
  button(app, '参与名单').props.onClick();
  assert.match(text(options(app)[0]), /manual.*被拒绝/);
  button(app, '管理账号 · 4').props.onClick();
  nodes(app.render(), n => n.props?.['aria-label'] === 'beta 额度详情')[0].props.onClick();
  const table = nodes(app.render(), n => n.type === 'table')[0];
  assert.match(text(table), /beta.*待复核.*续期结果不明/);
  assert.doesNotMatch(text(table), /切换使用|刷新额度|查询权益/);
  assert.equal(app.calls.length, 0);
});

test('only the latest roster login recovery is reported, without promising quota or reusing a past success', () => {
  const before = { ...plus, authRecoveredAt: now - 1000, authRecoveredVia: 'renewal' };
  const outside = { ...spare, authRecoveredAt: now + 1 };
  const data = snapshot('on', roster);
  data.autoSwitch.reserve = { [lite.id]: { status: 'cooling', validUntil: now + 60_000 } };
  const app = setup({ data });
  for (const [authRecoveredVia, label] of [['renewal', /自动续期并复核通过/], ['check', /自动复核通过/], [undefined, /登录已自动恢复/]]) {
    app.updateData({ ...data, providers: [before, outside, { ...lite, authRecoveredAt: now, authRecoveredVia }] });
    const summary = text(nodes(app.render(), n => n.props?.className === 'ua-summary'));
    assert.match(summary, /1 个冷却中.*最近自动恢复：beta.*\d\d:\d\d/);
    assert.match(summary, label);
    if (authRecoveredVia !== 'renewal') assert.doesNotMatch(summary, /续期/);
    assert.doesNotMatch(summary, /alpha|spare|需要你处理|恢复参与|额度可用|其他异常/);
  }
  app.updateData({ ...data, providers: [plus, outside, { ...lite, authRecoveredAt: now, authRecovery: 'queued' }] });
  assert.doesNotMatch(text(app.render()), /最近自动恢复/);
  assert.equal(app.calls.length, 0);
});

test('recheck is a single tagged quota request, not a renewal, switch or roster mutation', async () => {
  const failed = { ...lite, status: 'error', failureKind: 'auth', accountTag: 'tag-beta' };
  const data = snapshot('on', roster, { providers: [plus, failed, spare] });
  const wait = deferred();
  const app = setup({ data, fetch: () => wait.promise });
  button(app, '参与名单').props.onClick();
  choose(app, 'spare');
  const recheck = button(app, '重新检查');
  assert.equal(recheck.props['aria-label'], '重新检查 beta');
  const pending = recheck.props.onClick();
  await recheck.props.onClick();
  assert.equal(button(app, '检查中…').props.disabled, true);
  assert.equal(button(app, '保存参与账号').props.disabled, true);
  wait.resolve(response({ ...data, providers: [plus, { ...lite, accountTag: 'tag-beta' }, spare] }));
  await pending;
  assert.match(text(app.render()), /beta · 已复查：已恢复/);
  assert.equal(app.calls.length, 1);
  const [{ url, opts }] = app.calls;
  assert.equal(url, '/usage-lite/quotas/refresh');
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers['x-usage-lite-action'], 'refresh-quota');
  assert.deepEqual(JSON.parse(opts.body), { id: lite.id, accountTag: 'tag-beta', scope: 'quota' });
  assert.equal(app.prompts.length, 0);
  assert.doesNotMatch(text(app.render()), /其他异常|需要你处理|检查中/);
  assert.equal(checkbox(app, 'spare').props.checked, true);
  assert.equal(button(app, '保存参与账号').props.disabled, false);
});

test('explicit recheck confirms a persistent failure without mistaking an outage for a fresh rejection', async () => {
  const failed = { ...lite, accountTag: 'tag-beta', status: 'error', failureKind: 'auth', authBlocked: true };
  const data = snapshot('on', roster, { providers: [plus, failed] });
  const app = setup({ data });
  assert.doesNotMatch(text(app.render()), /已复查/);
  await button(app, '重新检查').props.onClick();
  assert.match(text(app.render()), /beta · 已复查：登录仍失效/);
  data.providers = [plus, { ...failed, failureKind: 'timeout' }];
  await button(app, '重新检查').props.onClick();
  assert.match(text(app.render()), /beta · 已复查：网络异常，未能确认登录状态/);
});

test('history resolves snapshot labels, disambiguates duplicate names, and never invents an old reason', () => {
  const alias = (p, displayName) => ({ ...p, account: { ...p.account, displayName } });
  const data = snapshot('on', roster, { providers: [alias(plus, '甲'), alias(lite, '乙')] });
  const app = setup({ data });
  button(app, '参与名单').props.onClick();
  const history = () => text(nodes(app.render(), n => n.props?.className === 'ua-meta'));
  data.autoSwitch.lastSwitch = { from: 'beta', to: 'alpha', at: now, reason: 'auth' };
  assert.match(history(), /乙 → 甲.*登录失效/);
  data.providers[1] = alias(lite, '甲');
  data.autoSwitch.lastSwitch.reason = 'exhausted';
  assert.match(history(), /甲（快照：beta） → 甲（快照：alpha）.*额度耗尽/);
  data.autoSwitch.lastSwitch = { from: 'removed', to: 'alpha', at: now };
  assert.match(history(), /removed → 甲/);
  assert.doesNotMatch(history(), /登录失效|额度耗尽/);
});

test('visible panel retries only unresolved quota and stops after recovery', async () => {
  const failed = { ...lite, accountTag: 'tag-beta', status: 'error', failureKind: 'network' };
  const data = snapshot('on', roster, { providers: [plus, failed] });
  const app = setup({ data, fetch: async (_, opts) => response(opts.method === 'POST' ? snapshot('on', roster) : data) });
  app.mount(); await settle(); app.render();
  await app.tick(60000); await settle(); app.render();
  assert.deepEqual(JSON.parse(app.calls.at(-1).opts.body), { id: lite.id, accountTag: 'tag-beta', scope: 'quota' });
  assert.equal([...app.timers.values()].some(t => t.delay === 60000), false);
  app.unmount();
});
