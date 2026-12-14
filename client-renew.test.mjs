import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = (await readFile(new URL('./client.js', import.meta.url), 'utf8'))
  .replace('exports.apply = apply;', 'exports.QuotaSection = QuotaSection; exports.apply = apply;');
const current = { id: 'openai-codex:alpha', accountTag: 'opaque-alpha-tag', providerId: 'openai-codex', status: 'ok', account: { label: 'alpha', active: true } };
const target = { id: 'openai-codex:beta', accountTag: 'opaque-beta-tag', providerId: 'openai-codex', status: 'ok', account: { label: 'beta', active: false, switchable: true } };
const snapshot = { ok: true, queriedAt: Date.now(), canRenew: true, activeAccountTag: 'opaque-alpha-tag', providers: [current, target] };
const quotas = '/usage-lite/quotas';
const refresh = `${quotas}/refresh`;
const renew = `${quotas}/renew`;
const status = `${quotas}/renewal-status`;
const response = (data = snapshot, status = 200) => ({ ok: status < 400, status, json: async () => data });

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

let slot = 0;
function setup({ data = snapshot, fetch = async () => response(), confirm = () => true } = {}) {
  const slots = [];
  let client;
  let state = { data, busy: false, renewing: false, error: null, switching: null, notice: null };
  let nextTimer = 0;
  let cursor = 0;
  let effect;
  let cleanup;
  let updates = 0;
  const timers = new Map();
  const refs = [];
  const calls = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    // 第一个 useState 槽位固定是 QuotaSection 的 state；后续槽位（如折叠组）各自独立。
    useState: (initial) => {
      const i = slot++;
      if (i === 0) return [state, (update) => { updates++; state = typeof update === 'function' ? update(state) : update; }];
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (update) => { updates++; slots[i] = typeof update === 'function' ? update(slots[i]) : update; }];
    },
    useRef: (value) => refs[cursor++] ?? (refs[cursor - 1] = { current: value }),
    // 只记录 QuotaSection 自己的 effect（第一个）；折叠组内的 effect 没有清理函数，不应覆盖它。
    useEffect: (callback) => { if (effect === undefined) effect = callback; },
    useCallback: (fn) => fn,
  };
  vm.runInNewContext(source, {
    window: { confirm, __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
    fetch: async (url, options) => { calls.push({ url, options }); return fetch(url, options); },
    Date, AbortController,
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  });
  const render = () => { cursor = 0; slot = 0; return client.QuotaSection(); };
  return {
    render, calls, timers,
    expand: () => { slots[1] = true; slots[2] = target.id; },
    reset: () => { slots.length = 0; },
    mount: () => { render(); cleanup = effect(); },
    unmount: () => { assert.equal(typeof cleanup, 'function'); cleanup(); },
    get state() { return state; },
    get updates() { return updates; },
    async tick() {
      const [id, timer] = timers.entries().next().value;
      assert.equal(timer.delay, 400);
      timers.delete(id);
      await timer.callback();
    },
  };
}

// 展开函数式组件时把它当作 QuotaSection 之后的第一个 useState 调用者（slot 1），
// 与 render() 内的调用顺序一致；否则折叠组会拿到一个空槽位而显示为收起态。
function invoke(tree) {
  const prev = slot;
  slot = 1;
  try { return tree.type(tree.props); } finally { slot = prev; }
}
function nodes(tree, predicate) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap((item) => nodes(item, predicate));
  // 函数节点本身也先过一遍 predicate（例如按 props.p / props.onSwitch 找卡片），再展开其渲染结果。
  if (typeof tree.type === 'function') return [...(predicate(tree) ? [tree] : []), ...nodes(invoke(tree), predicate)];
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.children, predicate)];
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  if (typeof tree !== 'object') return String(tree);
  return typeof tree.type === 'function' ? text(invoke(tree)) : text(tree.children);
}
const button = (app, label) => nodes(app.render(), (n) => n.type === 'button' && (n.props?.['aria-label'] === label || text(n) === label))[0];
const renewButton = (app) => button(app, '续期当前账号');
const paths = ({ calls }) => calls.map(({ url }) => url.split('?')[0]);
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('without due cards mount only reads cache regardless of the batch timestamp', async () => {
  for (const old of [false, true]) {
    const data = { ...snapshot, queriedAt: Date.now() - (old ? 11 * 60_000 : 0) };
    const app = setup({ data: null, fetch: async () => response(data) });
    app.mount();
    await flush();
    app.expand();
    app.render();
    assert.deepEqual(paths(app), [quotas]);
    assert.equal(app.calls[0].options.method ?? 'GET', 'GET');
    assert.equal(app.timers.size, 0);
    app.unmount();
  }
});

test('explicit renewal sends exactly one guarded write only for an allowed and identified active Codex account', async () => {
  const app = setup({ fetch: async () => response({ ...snapshot, message: '当前账号续期成功。' }) });
  assert.equal(text(renewButton(app)), '续期当前账号');
  await renewButton(app).props.onClick();
  assert.deepEqual(paths(app), [renew]);
  const { options } = app.calls[0];
  assert.equal(options.method, 'POST');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.deepEqual({ ...options.headers }, { accept: 'application/json', 'content-type': 'application/json', 'x-usage-lite-action': 'renew-codex' });
  assert.deepEqual(JSON.parse(options.body), { expectedActiveId: current.id, expectedActiveAccountTag: snapshot.activeAccountTag });
  assert.match(text(app.render()), /当前账号续期成功/);
  assert.equal(app.timers.size, 0);

  for (const data of [
    null,
    { ...snapshot, canRenew: undefined },
    { ...snapshot, canRenew: false },
    { ...snapshot, canRenew: 'true' },
    { ...snapshot, activeAccountTag: undefined },
    { ...snapshot, providers: [target] },
    { ...snapshot, providers: [{ ...current, providerId: 'glm' }] },
  ]) {
    const other = setup({ data });
    assert.equal(renewButton(other), undefined);
    assert.deepEqual(paths(other), []);
    assert.equal(other.state.notice, null);
    assert.equal(other.timers.size, 0);
  }
});

test('server-driven progress is read-only, never overlaps polls, and stops on completion', async () => {
  const pending = deferred();
  const pendingStatus = deferred();
  let statusCount = 0;
  const app = setup({ fetch: async (url) => {
    if (url === renew) return pending.promise;
    if (url === status) return ++statusCount === 1 ? pendingStatus.promise : response({ renewing: false });
    throw new Error('unexpected dispatch');
  } });
  const click = renewButton(app).props.onClick;
  const operation = click();
  await click();
  assert.deepEqual(paths(app), [renew]);
  assert.equal(renewButton(app).props.disabled, true);
  app.expand();
  assert.equal(nodes(app.render(), (n) => n.props?.['aria-label'] === '切换使用 beta')[0].props.disabled, true);
  app.reset();
  assert.doesNotMatch(text(app.render()), /正在续期当前账号/);

  const poll = app.tick();
  assert.equal(app.timers.size, 0); // no overlapping request while status is unresolved
  const { options } = app.calls[1];
  assert.equal(options.method ?? 'GET', 'GET');
  assert.equal(options.body, undefined);
  pendingStatus.resolve(response({ renewing: true }));
  await poll;
  assert.match(text(app.render()), /正在续期当前账号…/);
  await app.tick();
  assert.doesNotMatch(text(app.render()), /正在续期当前账号/);

  pending.resolve(response());
  await operation;
  assert.deepEqual(paths(app), [renew, status, status]);
  assert.equal(options.signal.aborted, true);
  assert.equal(app.timers.size, 0);
  assert.equal(app.state.notice, null);
  assert.equal(renewButton(app).props.disabled, false);
});

test('progress polling has a finite request cap even if the manual request never settles', async () => {
  const pending = deferred();
  const app = setup({ fetch: async (url) => url === renew ? pending.promise : response({ renewing: true }) });
  const operation = renewButton(app).props.onClick();
  for (let i = 0; i < 75; i++) await app.tick();
  assert.equal(app.timers.size, 0);
  assert.equal(app.calls.filter(({ url }) => url === status).length, 75);
  pending.resolve(response());
  await operation;
});

test('unmount cancels a scheduled poll, aborts an in-flight one, fences old results and never triggers reconciliation', async () => {
  for (const inFlight of [false, true]) {
    const pending = deferred();
    const pendingStatus = deferred();
    const app = setup({ fetch: async (url) => {
      if (url === renew) return pending.promise;
      if (url === status) return pendingStatus.promise;
      return response();
    } });
    app.mount();
    await flush();
    const operation = renewButton(app).props.onClick();
    const poll = inFlight ? app.tick() : null;
    const updates = app.updates;
    app.unmount();
    assert.equal(app.timers.size, 0);
    if (inFlight) assert.equal(app.calls[2].options.signal.aborted, true);
    pendingStatus.resolve(response({ renewing: true }));
    pending.resolve(response({ private: 'secret' }, 502));
    await Promise.all([operation, poll]);
    assert.equal(app.updates, updates);
    assert.equal(app.timers.size, 0);
    assert.deepEqual(paths(app), inFlight ? [quotas, renew, status] : [quotas, renew]);
  }
});

test('a late mount GET cannot replace manual data or trigger its automatic refresh', async () => {
  const first = deferred();
  const newer = { ...snapshot, queriedAt: Date.now() + 1 };
  const app = setup({ fetch: async (url) => url === renew ? response(newer) : first.promise });
  app.mount();
  await renewButton(app).props.onClick();
  first.resolve(response({ ...snapshot, queriedAt: 0, canRenew: false }));
  await flush();
  assert.deepEqual(paths(app), [quotas, renew]);
  assert.equal(app.state.data, newer);
  assert.equal(app.state.busy, false);
});

test('authorization failures ignore the body, and authorized 409 reconciles without retry', async () => {
  for (const code of [401, 403]) {
    let reads = 0;
    const app = setup({ fetch: async () => ({ ...response(null, code), json: async () => { reads++; return { error: 'SECRET' }; } }) });
    await renewButton(app).props.onClick();
    assert.deepEqual(paths(app), [renew]);
    assert.equal(reads, 0);
    assert.match(text(app.render()), /未获授权/);
    assert.doesNotMatch(text(app.render()), /SECRET/);
    assert.equal(app.timers.size, 0);
  }
  const changed = { ...snapshot, activeAccountTag: 'opaque-beta-tag', providers: [{ ...target, account: { ...target.account, active: true } }] };
  for (const included of [false, true]) {
    const app = setup({ fetch: async (url) => url === renew
      ? response({ ...(included ? changed : {}), ok: false, error: 'SECRET' }, 409)
      : response(changed) });
    await renewButton(app).props.onClick();
    assert.deepEqual(paths(app), included ? [renew] : [renew, quotas]);
    assert.equal(app.state.data.providers[0].id, target.id);
    assert.match(text(app.render()), /未自动重试续期/);
    assert.doesNotMatch(text(app.render()), /SECRET/);
    assert.equal(app.state.notice, null);
  }
});

test('unknown or mismatched renewal outcome reconciles by GET only, with safe copy', async () => {
  for (const error of [
    new Error('SECRET bearer token'),
    response({ ok: true, providers: [target], message: 'SECRET' }),
    response({ ...snapshot, activeAccountTag: 'other-account', message: 'SECRET' }),
    response({ ...snapshot, activeAccountTag: undefined, message: 'SECRET' }),
    response({ ...snapshot, activeAccountTag: null, message: 'SECRET' }),
    response({ error: 'SECRET' }, 502),
  ]) {
    const updated = { ...snapshot, canRenew: false };
    const app = setup({ fetch: async (url) => {
      if (url !== renew) return response(updated);
      if (error instanceof Error) throw error;
      return error;
    } });
    await renewButton(app).props.onClick();
    assert.deepEqual(paths(app), [renew, quotas]);
    assert.equal(app.state.data, updated);
    assert.equal(app.state.notice, null);
    assert.match(text(app.render()), /未自动重试续期/);
    assert.doesNotMatch(text(app.render()), /SECRET/);
    assert.equal(app.timers.size, 0);
  }
});

test('the stale card preserves windows and last success time; canSwitch false hides and guards switch', async () => {
  let prompts = 0;
  const data = {
    ...snapshot, canSwitch: false,
    providers: [{ ...current, status: 'stale', staleAt: 1_700_000_000_000, error: '更新额度失败', windows: [{ label: '5 小时', usedPercent: 20 }] }, target],
  };
  const app = setup({ data, confirm: () => { prompts++; return true; } });
  const tree = app.render();
  assert.match(text(tree), /更新额度失败/);
  assert.match(text(tree), /上次成功于/);
  assert.match(text(tree), /5 小时.*已用 20%/);
  app.expand();
  const open = app.render();
  assert.equal(nodes(open, (n) => n.props?.['aria-label'] === '切换使用 beta').length, 0);
  const card = nodes(open, (n) => n.props?.p?.id === target.id)[0];
  await card.props.onSwitch(target);
  assert.equal(prompts, 0);
  assert.deepEqual(paths(app), []);
});

const glm = { id: 'zai-coding-cn', label: 'GLM', status: 'pending' };
const mini = { id: 'minimax', label: 'MiniMax', status: 'pending' };
const all = { ...snapshot, providers: [current, target, glm, mini] };

test('read-only refresh binds one scope to one account or provider, never renewing', async () => {
  const app = setup({ data: all, fetch: async () => response(all) });
  assert.equal(button(app, '刷新全部 Codex 额度'), undefined);
  for (const [label, payload] of [
    ['刷新额度 GLM', { id: glm.id, scope: 'quota' }],
    ['刷新额度 MiniMax', { id: mini.id, scope: 'quota' }],
    ['刷新额度 alpha', { id: current.id, scope: 'quota', accountTag: current.accountTag }],
    ['查询权益 alpha', { id: current.id, scope: 'subscription', accountTag: current.accountTag }],
    ['刷新额度 beta', { id: target.id, scope: 'quota', accountTag: target.accountTag }],
    ['查询权益 beta', { id: target.id, scope: 'subscription', accountTag: target.accountTag }],
    ['刷新全部 Codex 额度', { id: 'codex-all', scope: 'quota' }],
  ]) {
    const before = app.calls.length;
    if (payload.id === target.id) app.expand();
    await button(app, label).props.onClick();
    assert.equal(app.calls.length, before + 1);
    const { url, options } = app.calls.at(-1);
    assert.equal(url, refresh);
    assert.equal(options.method, 'POST');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-usage-lite-action'], 'refresh-quota');
    assert.equal(options.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(options.body), payload);
    assert.equal(app.timers.size, 0);
  }
  const missing = setup({ data: { ...snapshot, providers: [{ ...current, accountTag: null }] } });
  assert.equal(button(missing, '刷新额度 alpha'), undefined);
  assert.equal(button(missing, '查询权益 alpha'), undefined);
});

test('GLM can finish during a Codex batch; late snapshots do not reverse either update', async () => {
  for (const glmFirst of [true, false]) {
    const batch = deferred(), single = deferred();
    const app = setup({ data: all, fetch: (_, opts) => JSON.parse(opts.body).id === glm.id ? single.promise : batch.promise });
    app.expand();
    const start = button(app, '刷新全部 Codex 额度').props.onClick;
    const batchOp = start();
    await start();
    assert.equal(button(app, '刷新额度 GLM').props.disabled, false);
    assert.equal(button(app, '刷新额度 beta').props.disabled, true);
    assert.equal(button(app, '切换使用 beta').props.disabled, true);
    const singleOp = button(app, '刷新额度 GLM').props.onClick();
    assert.deepEqual(paths(app), [refresh, refresh]);
    const finishBatch = async () => {
      batch.resolve(response({ ...all, providers: [{ ...current, lastSuccessAt: 12 }, target, glm, mini] }));
      await batchOp;
      assert.equal(app.state.data.providers[0].lastSuccessAt, 12);
    };
    const finishSingle = async () => {
      single.resolve(response({ ...all, providers: [current, target, { ...glm, lastSuccessAt: 21 }, mini] }));
      await singleOp;
      assert.equal(app.state.data.providers[2].lastSuccessAt, 21);
    };
    if (glmFirst) { await finishSingle(); await finishBatch(); } else { await finishBatch(); await finishSingle(); }
    assert.equal(app.state.data.providers[0].lastSuccessAt, 12);
    assert.equal(app.state.data.providers[2].lastSuccessAt, 21);
    assert.equal(button(app, '切换使用 beta').props.disabled, false);
  }
});

test('conflicted account queries reconcile by cache GET only; auth failures never display raw text', async () => {
  for (const code of [409, 403, 401]) {
    const app = setup({ fetch: async (url) => url === refresh ? response({ error: 'SECRET' }, code) : response() });
    await button(app, '刷新额度 alpha').props.onClick();
    assert.deepEqual(paths(app), code === 409 ? [refresh, quotas] : [refresh]);
    assert.match(text(app.render()), code === 409 ? /账号状态已变化/ : /未获授权/);
    assert.doesNotMatch(text(app.render()), /SECRET/);
  }
});

test('unmount aborts provider reads, ignoring late results', async () => {
  const pending = deferred();
  const app = setup({ fetch: async (url) => url === refresh ? pending.promise : response() });
  app.mount();
  await flush();
  const op = button(app, '刷新额度 alpha').props.onClick();
  app.unmount();
  const updates = app.updates;
  assert.equal(app.calls.at(-1).options.signal.aborted, true);
  pending.resolve(response());
  await op;
  assert.equal(app.updates, updates);
});

test('opening shows cache and starts only due active and GLM reads in parallel, not on re-render or reopen', async () => {
  const codexWait = deferred(), glmWait = deferred();
  const mark = (p) => ({ ...p, refreshOnOpen: true });
  const cached = { ...snapshot, providers: all.providers.map(mark) };
  let view = cached;
  const app = setup({ data: null, fetch: async (url, options) => url !== refresh ? response(view)
    : JSON.parse(options.body).id === glm.id ? glmWait.promise : codexWait.promise });
  app.mount();
  await flush();
  assert.equal(app.state.data, cached);
  assert.deepEqual(paths(app), [quotas, refresh, refresh]);
  assert.deepEqual(app.calls.slice(1).map(c => JSON.parse(c.options.body)), [
    { id: current.id, accountTag: current.accountTag, scope: 'quota', onOpen: true },
    { id: glm.id, scope: 'quota', onOpen: true },
  ]);
  const freshGlm = { ...glm, status: 'ok', lastSuccessAt: 200 };
  glmWait.resolve(response({ ...all, providers: [current, target, freshGlm, mini] }));
  await flush();
  assert.equal(app.state.data.providers[2].lastSuccessAt, 200);
  assert.equal(app.state.data.providers[0], cached.providers[0]);
  codexWait.resolve(response({ ...all, providers: [{ ...current, lastSuccessAt: 201 }, target, glm, mini] }));
  await flush();
  view = app.state.data;
  assert.equal(view.providers[0].lastSuccessAt, 201);
  assert.equal(view.providers[2].lastSuccessAt, 200);
  app.expand(); app.render();
  assert.equal(app.timers.size, 0);
  app.unmount(); app.mount();
  await flush();
  assert.deepEqual(paths(app), [quotas, refresh, refresh, quotas]);
  app.unmount();
});

test('on-open selects one due card independently and refuses ambiguous active identity', async () => {
  for (const [codexDue, glmDue, tag, expected] of [
    [true, false, current.accountTag, [current.id]], [false, true, current.accountTag, [glm.id]], [true, true, 'other', [glm.id]],
  ]) {
    const view = { ...all, activeAccountTag: tag, providers: [{ ...current, refreshOnOpen: codexDue },
      target, { ...glm, refreshOnOpen: glmDue }, mini] };
    const app = setup({ data: null, fetch: async () => response(view) });
    app.mount();
    await flush();
    assert.deepEqual(app.calls.slice(1).map(c => JSON.parse(c.options.body).id), expected);
    app.unmount();
  }
});
