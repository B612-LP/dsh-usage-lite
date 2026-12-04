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
vm.runInNewContext(source.replace('exports.apply = apply;', 'exports.QuotaProviderCard = QuotaProviderCard; exports.humanizeReset = humanizeReset; exports.apply = apply;'), {
  window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
  Date: FixedDate,
});
function text(tree) {
  if (tree == null || tree === false) return '';
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  if (typeof tree !== 'object') return String(tree);
  return text(tree.children);
}
test('account identity and active badge render without hiding quota windows', () => {
  const p = { id: 'openai-codex:second', label: 'OpenAI Codex (ChatGPT)', account: { email: 'second@example.test', label: 'second', active: true },  plan: 'prolite', status: 'ok', windows: [] };
  const rendered = text(client.QuotaProviderCard({ p }));
  assert.doesNotMatch(rendered, /second@example\.test/);
  assert.match(rendered, /second/);
  assert.match(rendered, /DSH 当前使用/);
  assert.match(rendered, /prolite/);
  assert.doesNotMatch(text(client.QuotaProviderCard({ p: { ...p, account: { ...p.account, active: false } } })), /DSH 当前使用/);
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
