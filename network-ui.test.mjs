import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
const stale = { id: 'openai-codex:a', providerId: 'openai-codex', account: { label: 'A', active: true },
  status: 'stale', failureKind: 'network', lastSuccessAt: 1700000000000, lastFailureAt: 1700000060000,
  windows: [{ label: '5 小时', windowSeconds: 18000, usedPercent: 0 }, { label: '7 天', windowSeconds: 604800, usedPercent: 42 }] };
const empty = { id: 'openai-codex:b', providerId: 'openai-codex', account: { label: 'B' },
  status: 'error', failureKind: 'timeout', lastFailureAt: 1700000060000 };

function render(data, expanded = true) {
  let client;
  const hooks = [{ data, switching: null, notice: null, error: null }, expanded, stale.id];
  const React = {
    createElement: (type, props, ...children) => typeof type === 'function' ? type({ ...props, children }) : { type, props, children },
    useState: () => [hooks.shift()], useRef: current => ({ current }), useCallback: fn => fn, useEffect() {},
  };
  vm.runInNewContext(source.replace('exports.apply = apply;', 'exports.QuotaSection = QuotaSection;'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } }, Date,
  });
  return client.QuotaSection();
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.children)];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'string' ? tree : tree?.children ? text(tree.children) : '';
}

test('one shared network notice, dated cached percentages including zero, and no invented data', () => {
  const data = { providers: [stale, empty], networkUnavailable: true };
  for (const expanded of [true, false]) {
    const tree = render(data, expanded);
    const notices = nodes(tree).filter(n => n.props?.className === 'uq-network');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].props.role, 'status');
    assert.match(text(notices), /网络暂不可用/);
    for (const at of [stale.lastSuccessAt, stale.lastFailureAt]) assert.ok(text(tree).includes(new Date(at).toLocaleString('zh-CN', { hour12: false })));
    assert.match(text(tree), /最近失败于.*网络请求失败.*上次成功于/);
    if (!expanded) continue;
    const rows = nodes(tree).filter(n => n.props?.['data-status']);
    assert.equal(rows[0].props['data-cached'], true);
    assert.match(text(rows[0]), /缓存0%42%当前/);
    assert.match(text(rows[1]), /B——/);
  }
});

test('network recovery clears only the global notice until each stale card succeeds', () => {
  const data = { providers: [stale, empty], networkUnavailable: false };
  const tree = render(data);
  assert.doesNotMatch(text(tree), /网络暂不可用/);
  assert.match(text(tree), /缓存0%42%/);
  data.providers[0] = { ...stale, status: 'ok' };
  const updated = render(data);
  assert.doesNotMatch(text(updated), /最近失败于|缓存0%42%|网络请求失败/);
  assert.match(text(updated), /A0%42%当前/);
});
