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
vm.runInNewContext(source.replace('exports.apply = apply;', 'Object.assign(exports, { QuotaWindow, QuotaProviderCard, humanizeReset, SummaryCards, UsageTable, sliceByRange, apply });'), {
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

test('summary keeps the cache hit rate and counts cached tokens but not reasoning twice', () => {
  const cards = client.SummaryCards({ totals: usage });
  assert.equal(text(cards), '合计（含缓存） 135 未缓存输入 20 输出 30 缓存命中率 80.0%');
  assert.match(cards.children[0].props.title, /缓存读 80 · 缓存写 5 · 输出 30（含推理 12）/);
  const empty = client.SummaryCards({ totals: {} });
  assert.match(text(empty), /缓存命中率 —/);
  assert.doesNotMatch(empty.children[0].props.title, /推理|NaN/);
});

test('date-filtered model rows use five columns with labeled narrow-layout metrics', () => {
  const cell = { ...usage, provider: 'example', model: 'long-model-name'.repeat(6), date: '2026-06-15' };
  const { models } = client.sliceByRange({ cells: [cell, { ...cell, date: '2026-06-14' }] }, 'today');
  const table = client.UsageTable({ rows: models, byModel: true });
  const [head, body] = table.children;
  assert.equal(text(head), '模型 调用 未缓存输入 输出 合计（含缓存）');
  const cells = body.children[0][0].children;
  assert.equal(cells.length, 5);
  assert.equal(text(cells[0]), `${cell.model} example`);
  assert.equal(text(cells.slice(1)), '调用 3 未缓存输入 20 输出 30 合计（含缓存） 135');
  assert.match(cells[4].props.title, /合计 135\n.*缓存读 80 · 缓存写 5 · 输出 30（含推理 12）/);
  assert.doesNotMatch(text(table), /缓存读|缓存写|推理/);
  assert.match(text(client.UsageTable({ rows: [], byModel: true })), /没有模型调用记录/);
});

test('workspace rows show sessions rather than calls and omit zero reasoning in details', () => {
  const row = { ...usage, label: 'project', cwd: '/project', sessions: 7, reasoning: 0, total: 135 };
  const [head, body] = client.UsageTable({ rows: [row], byModel: false }).children;
  assert.equal(text(head), '工作区 会话 未缓存输入 输出 合计（含缓存）');
  assert.match(text(body), /project\s+会话 7/);
  assert.doesNotMatch(body.children[0][0].children[4].props.title, /推理/);
  assert.equal(client.UsageTable({ rows: [], byModel: false }), null);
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
