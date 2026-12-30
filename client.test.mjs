import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
let client;
const React = { createElement: (type, props, ...children) => ({ type, props, children }) };
const now = new Date(2026, 5, 15, 12).getTime();
class FixedDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
vm.runInNewContext(source.replace('exports.apply = apply;', 'Object.assign(exports, { QuotaWindow, QuotaProviderCard, humanizeReset, Summary, UsageRanking, UsageTrend, usageStack, zh, apply });'), {
  window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
  Date: FixedDate,
});
function text(tree) {
  if (tree == null || tree === false) return '';
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  if (typeof tree !== 'object') return String(tree);
  return text(tree.children);
}

const usage = { input: 20, output: 30, cacheRead: 80, cacheWrite: 5, reasoning: 12, calls: 3 };

test('the registered page mounts quota and stats together and keeps quota on stats failure', async () => {
  let page, state, failStats;
  const effects = [], requests = [];
  const hooks = {
    ...React, useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }),
    useEffect: fn => effects.push(fn),
    useState: initial => initial.status ? [state ??= initial, update => { state = update(state); }] : [initial, () => {}],
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => factory(() => hooks).apply({ slots: {
      inject: (_, mount) => mount(), register: (_, render) => { page = render; },
    } }) } },
    AbortController, setInterval: () => 0, clearInterval() {},
    fetch: url => new Promise((_, reject) => {
      requests.push(url.split('?')[0]);
      if (url.includes('/stats')) assert.match(url, /range=24h&viewOnly=1&/);
      if (url.includes('/stats')) failStats = reject;
    }),
  });
  const quota = () => {
    const root = page();
    return root.type(root.props).children.find(child => child?.type?.name === 'QuotaSection');
  };
  const child = quota();
  child.type(child.props);
  const cleanups = effects.map(fn => fn());
  assert.deepEqual(requests.sort(), ['/usage-lite/quotas', '/usage-lite/stats']);
  failStats(new Error('stats offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.status, 'error');
  assert.equal(quota().props.cache, child.props.cache);
  cleanups.forEach(fn => fn?.());
});

test('changing the range cancels late responses and never shows all-time values for a selected period', async () => {
  let page, state, effects;
  const current = { current: null }, requests = [];
  const hooks = {
    ...React, useMemo: make => make(), useCallback: fn => fn, useRef: () => current,
    useEffect: fn => effects.push(fn),
    useState: initial => [state ??= initial, update => { state = update(state); }],
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => factory(() => hooks).apply({ slots: {
      inject: (_, mount) => mount(), register: (_, render) => { page = render; },
    } }) } },
    AbortController, fetch: (url, { signal }) => new Promise(resolve => requests.push({ url, signal,
      respond: view => resolve({ ok: true, json: async () => ({ ok: true, generatedAt: now, view }) }),
    })),
  });
  const render = () => { effects = []; const root = page(); return root.type(root.props); };
  const select = node => node?.type === 'select' ? node : node?.children?.map(select).find(Boolean);
  const root = render();
  const cleanup = effects[0]();
  select(root).props.onChange({ target: { value: '5h' } });
  assert.ok(requests[0].signal.aborted);
  cleanup();
  render(); effects[0]();
  assert.match(requests[1].url, /range=5h&viewOnly=1&/);
  requests[1].respond({ range: '5h', totals: { total: 42 }, days: [], models: [], workspaces: [] });
  await new Promise(resolve => setImmediate(resolve));
  requests[0].respond({ range: '24h', totals: { total: 500 }, days: [], models: [], workspaces: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.view.totals.total, 42);
  const ranking = render().children.find(child => child?.type?.name === 'UsageRanking');
  assert.equal(ranking.props.by, 'workspace');
  ranking.props.setBy('model');
  select(render()).props.onChange({ target: { value: '30d' } });
  assert.equal(state.by, 'model');
  assert.equal(state.view, null);
  render(); effects[0]();
  requests[2].respond(undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.status, 'error');
  assert.equal(state.view, null);
});

test('summary keeps the cache hit rate and counts cached tokens but not reasoning twice', () => {
  const cards = client.Summary({ totals: usage });
  assert.equal(text(cards), '135 Tokens 未缓存输入 20 输出 30 缓存命中率 80.0%');
  assert.match(cards.children[0].props.title, /缓存读 80 · 缓存写 5 · 输出 30（含推理 12）/);
  const empty = client.Summary({ totals: {} });
  assert.match(text(empty), /缓存命中率 —/);
  assert.doesNotMatch(empty.children[0].props.title, /推理|NaN/);
});

test('ranking uses only selected-period rows, shares and session counts; models stay accessible', () => {
  const row = { ...usage, label: 'project', cwd: '/project', sessions: 7, total: 135 };
  const model = { ...usage, provider: 'example', model: 'model-name', total: 135 };
  const view = { totals: row, models: [model], workspaces: [row] };
  const render = (by, expanded) => {
    const state = [false, expanded];
    React.useState = () => [state.shift(), () => {}];
    return text(client.UsageRanking({ view, by, t: client.zh }));
  };
  assert.match(render('workspace', null), /project.*135 80.0%/);
  assert.doesNotMatch(render('workspace', null), /用量占比|model-name/);
  assert.match(render('workspace', '/project'), /用量占比 +100.0%.*未缓存输入 +20.*输出 +30.*会话 +7/);
  assert.match(render('model', JSON.stringify(['example','model-name'])), /model-name.*调用 +3.*example/);
  view.workspaces = [];
  assert.match(render('workspace', null), /没有用量/);
});

test('stacks combine cache read/write and never inflate output or count reasoning twice', () => {
  const stack = client.usageStack({ ...usage, total: 135 }, 1, 8, 135, 1);
  assert.deepEqual(Array.from(stack, s => s.props.fill), ['var(--uv-cache)', 'var(--uv-input)', 'var(--uv-output)']);
  assert.match(stack[0].props.d, /^M1,135V50/);
  assert.match(stack[1].props.d, /^M1,50V30/);
  assert.match(stack[2].props.d, /^M1,30V2q0,-2/);
  const tiny = client.usageStack({ cacheRead: 0, cacheWrite: 0, input: 0, output: 1, total: 1 }, 1, 8, 100, .25);
  assert.equal(tiny.filter(Boolean).length, 1);
  assert.match(tiny[2].props.d, /^M1,100V100q0,-0.25/);
});

test('stacked usage supports keyboard and pointer inspection including zero and in-progress intervals', () => {
  React.useRef = () => ({ current: null });
  React.useEffect = () => {};
  let inspect = null;
  React.useState = initial => initial === null ? [inspect, n => { inspect = n; }] : [initial, () => {}];
  const days = Array.from({ length: 48 }, (_, i) => ({ from: now + i * 1800000, to: now + (i+1) * 1800000,
    ...(i ? { ...usage, total: 135 } : { total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }) }));
  const view = { range: '24h', stepMs: 1800000, from: now, to: now + 86400000, days };
  const render = () => client.UsageTrend({ view, t: client.zh });
  const hover = (clientX, clientY = 70) => render().props.onPointerMove({clientX, clientY, currentTarget:{getBoundingClientRect:()=>({left:0, top:0})}});
  const stacks = () => render().children[0].children.flat().filter(node => node?.props?.className === 'uv-stack');
  assert.equal(stacks().length, 48);
  assert.equal(stacks()[0].children.flat().filter(Boolean).length, 0);
  assert.equal(stacks()[1].children.flat().filter(Boolean).length, 3);
  hover(11); assert.equal(inspect, 0);
  hover(12); assert.equal(inspect, 1);
  hover(12, 155); assert.equal(inspect, null);
  hover(530); assert.equal(inspect, null);
  assert.match(text(render()), /每 30 分钟/);
  assert.equal(render().props['aria-valuenow'], 48);
  render().props.onKeyDown({key:'Home', preventDefault() {}});
  assert.equal(render().props['aria-valuenow'], 1);
  assert.match(text(render()), /缓存命中率 —/);
  render().props.onKeyDown({key:'ArrowRight', preventDefault() {}});
  assert.match(text(render().children[2]), /Tokens 135 未缓存输入 20 输出 30 缓存命中率 80.0%/);
  assert.doesNotMatch(text(render()), /缓存读|缓存写/);
  assert.match(render().props['aria-valuetext'], /输出 30/);
  view.days = [days[1]];
  view.range = 'all';
  assert.equal(stacks().length, 1);
  assert.doesNotMatch(JSON.stringify(render()), /NaN|Infinity/);
  view.range = 'today';
  const start = new Date(now).setHours(0,0,0,0);
  Object.assign(view, { from: start, to: now, dayEnd: start + 86400000,
    days: days.slice(0,24).map(d => ({...d, from:d.from-43200000, to:d.to-43200000})) });
  hover(400);
  assert.equal(inspect, null);
  const today = render();
  assert.match(text(today), /每 30 分钟.*00:00.*24:00/);
  assert.equal(stacks().length, 24);
  hover(251);
  assert.equal(inspect, 23);
  assert.match(text(render()), /11:30 – 12:00/);
  view.to = view.days[23].to = now - 600000;
  assert.match(text(render()), /11:30 – 11:50 · 进行中/);
});

test('paired quota meters show exact usage, resets and the 80% warning boundary', () => {
  for (const [usedPercent, level] of [[79.99, 'normal'], [80, 'high'], [99, 'high'], [100, 'full']]) {
    const meter = client.QuotaWindow({ w: { label: '5 小时窗口', usedPercent, resetAt: now + 3600000 } });
    assert.equal(meter.props['data-level'], level);
    assert.equal(meter.children[1].children[0].props.style.width, `${usedPercent}%`);
    assert.ok(text(meter).includes(`5 小时已用 ${usedPercent}%`));
    assert.match(text(meter), /1.0 小时后重置/);
  }
  assert.match(text(client.QuotaWindow({ w: { label: '周窗口', resetAt: now } })), /7 天已用 —.*已到重置时间/);
});

test('account identity and active badge render without hiding quota windows', () => {
  const p = { id: 'openai-codex:second', providerId: 'openai-codex', label: 'OpenAI Codex (ChatGPT)', account: { email: 'second@example.test', label: 'second', active: true },  plan: 'prolite', status: 'ok', windows: [] };
  const rendered = text(client.QuotaProviderCard({ p }));
  assert.doesNotMatch(rendered, /second@example\.test/);
  assert.match(rendered, /second/);
  assert.match(rendered, /当前 second/);
  assert.match(rendered, /Pro Lite/);
  assert.doesNotMatch(text(client.QuotaProviderCard({ p: { ...p, account: { ...p.account, active: false } } })), /当前 second/);
});
test('GLM cards remain compatible without account fields', () => {
  assert.match(text(client.QuotaProviderCard({ p: { id: 'glm', label: 'GLM', status: 'error', error: 'offline' } })), /offline/);
});
test('cached reset uses absolute reset time instead of stale remaining seconds', () => {
  assert.equal(client.humanizeReset(604800, now + 3600000), '1.0 小时后重置 · 06-15 13:00');
});

test('Codex subscription dates are local, account-specific, and distinct from quota reset', () => {
  const p = { id: 'one', providerId: 'openai-codex', account: { label: 'one' }, status: 'ok', windows: [],
    subscription: { status: 'ok', activeUntil: new Date(2026, 5, 16, 8, 30).toISOString(), lastSuccessAt: now } };
  assert.match(text(client.QuotaProviderCard({ p })), /权益有效至：2026-06-16 08:30（本地时间）/);
  const other = { ...p, id: 'two', account: { label: 'two' }, subscription: { ...p.subscription, activeUntil: new Date(2026, 7, 1, 9, 5).toISOString() } };
  assert.match(text(client.QuotaProviderCard({ p: other })), /权益有效至：2026-08-01 09:05/);
  assert.doesNotMatch(text(client.QuotaProviderCard({ p: other })), /重置/);
});

test('one UTC instant is rendered in the configured local timezone', () => {
  const expected = { UTC: '2026-06-16 00:30', 'Asia/Shanghai': '2026-06-16 08:30' }[process.env.TZ];
  if (!expected) return; // Explicit UTC and Shanghai runs exercise both assertions.
  const p = { id: 'one', providerId: 'openai-codex', status: 'ok', windows: [],
    subscription: { status: 'ok', activeUntil: '2026-06-16T00:30:00Z' } };
  assert.ok(text(client.QuotaProviderCard({ p })).includes(`权益有效至：${expected}（本地时间）`));
});

test('subscription status shows unknown, query failure, pending, and explicitly dated stale cache', () => {
  const p = { id: 'one', providerId: 'openai-codex', status: 'ok', windows: [] };
  const render = (subscription) => text(client.QuotaProviderCard({ p: { ...p, subscription } }));
  assert.match(render(undefined), /权益有效至：尚未查询/);
  assert.match(render({ status: 'pending' }), /权益有效至：尚未查询/);
  assert.match(render({ status: 'unavailable' }), /权益有效至：未知/);
  assert.match(render({ status: 'error' }), /权益有效至：查询失败/);
  assert.match(render({ status: 'ok', activeUntil: 'invalid' }), /权益有效至：未知/);
  assert.match(render({ status: 'stale', activeUntil: 'invalid' }), /权益有效至：未知 · 数据可能过期，上次查询时间未知/);
  const stale = { status: 'stale', activeUntil: new Date(2026, 5, 16, 8, 30).toISOString(), lastSuccessAt: now };
  assert.match(render(stale), /权益有效至：2026-06-16 08:30（本地时间） · 数据可能过期，上次查询于 2026-06-15 12:00/);
  assert.match(render({ ...stale, reason: 'unavailable' }), /本次未返回到期时间，旧数据可能过期，上次查询于 2026-06-15 12:00/);
  assert.match(render({ ...stale, reason: 'error' }), /本次查询失败，旧数据可能过期，上次查询于 2026-06-15 12:00/);
  assert.doesNotMatch(text(client.QuotaProviderCard({ p: { ...p, providerId: 'glm', subscription: { status: 'ok', activeUntil: new Date().toISOString() } } })), /权益有效至/);
});
