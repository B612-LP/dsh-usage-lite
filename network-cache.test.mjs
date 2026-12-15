import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deferred, fixture, grant, host, quotaReply } from './host-fixture.test-helpers.mjs';

const good = quotaReply({ allowed: true, limit_reached: false,
  secondary_window: { used_percent: 18, limit_window_seconds: 604800, reset_after_seconds: 259200 } });
const offline = { status: 0, timedOut: false, text: '' };
const card = (view, name = 'a') => view.providers.find(p => p.id === `openai-codex:${name}`);
async function setup(t) {
  const f = await fixture(t);
  await f.current(grant('a'));
  for (const name of ['a', 'b']) await f.snapshot(name, grant(name));
  const data = { a: good, b: good };
  const open = () => host(t, f, { quotaRequest: async (_, { headers }) => {
    const id = headers.find(h => h.startsWith('chatgpt-account-id: ')).split(': ')[1];
    return data[id];
  } });
  return { f, data, open, h: open() };
}

test('parallel offline reads keep ranking snapshots and network status across reload; a real HTTP response clears outage', async t => {
  const { f, h, open, data } = await setup(t);
  const before = card(await h.get(true));
  data.a = offline;
  const single = await h.get(true);
  assert.equal(single.networkUnavailable, false);
  assert.equal(card(single).failureKind, 'network');
  data.b = { ...offline, timedOut: true };
  const down = await h.get(true);
  assert.equal(down.networkUnavailable, true);
  assert.equal(card(down, 'b').failureKind, 'timeout');
  const stale = card(down);
  assert.equal(stale.status, 'stale');
  assert.ok(stale.lastFailureAt >= before.lastSuccessAt);
  assert.deepEqual(stale.lastGood, { status: 'ok', plan: 'plus', allowed: true, limitReached: false, complete: true,
    windows: before.windows, lastSuccessAt: before.lastSuccessAt });
  await h.dispose();
  const next = open();
  const loaded = await next.get();
  assert.equal(loaded.networkUnavailable, true);
  assert.deepEqual(card(loaded), stale);
  data.b = { status: 403, errorKind: 'auth', text: '' };
  const up = await next.get(true);
  assert.equal(up.networkUnavailable, false);
  assert.equal(card(up, 'b').failureKind, 'blocked');
  assert.ok(!card(up, 'b').authBlocked);
  assert.equal(f.store.writes, 0);
});

test('401 survives another network error until a successful query, with or without past usage', async t => {
  const { h, data } = await setup(t);
  data.b = offline;
  const initial = card(await h.get(true), 'b');
  assert.equal(initial.status, 'error');
  assert.equal(initial.lastGood, undefined);
  data.a = data.b = { status: 401, text: '' };
  await h.get(true);
  data.a = data.b = offline;
  const failed = await h.get(true);
  for (const id of ['a', 'b']) assert.equal(card(failed, id).authBlocked, true);
  data.a = data.b = good;
  const ok = await h.get(true);
  assert.equal(ok.networkUnavailable, false);
  for (const id of ['a', 'b']) {
    assert.ok(!card(ok, id).authBlocked);
    assert.equal(card(ok, id).lastFailureAt, undefined);
  }
});

test('late batch failure does not reinstate outage after a newer successful observation', async t => {
  const { h, data } = await setup(t);
  const before = card(await h.get(true));
  const slow = deferred();
  data.a = offline;
  data.b = slow.promise;
  const pending = h.get(true);
  for (let i = 0; i < 50 && card(await h.get()).status !== 'stale'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(card(await h.get()).status, 'stale');
  data.a = good;
  const up = await h.request('/usage-lite/quotas/refresh', { method: 'POST', headers: { 'x-usage-lite-action': 'refresh-quota' },
    body: { id: before.id, accountTag: before.accountTag, scope: 'quota' } });
  slow.resolve(offline);
  assert.equal(card(up).status, 'ok');
  assert.equal((await pending).networkUnavailable, false);
});

test('old stale cards recover only well-formed network ranking hints, without changing stale status', async t => {
  const { f, h, open, data } = await setup(t);
  await h.get(true);
  data.a = data.b = offline;
  await h.get(true);
  await h.dispose();
  const path = join(f.home, 'usage-lite', 'quotas.json');
  const raw = JSON.parse(await readFile(path, 'utf8'));
  for (const provider of raw.providers) {
    delete provider.failureKind;
    delete provider.lastGood;
    delete provider.lastFailureAt;
  }
  card(raw, 'b').windows.pop();
  await writeFile(path, JSON.stringify(raw));
  const loaded = await open().get();
  assert.equal(card(loaded).failureKind, 'network');
  assert.equal(card(loaded).status, 'stale');
  assert.equal(card(loaded).lastGood.windows[1].usedPercent, 18);
  assert.equal(card(loaded, 'b').lastGood, undefined);
});

test('two automatic candidate failures persist both snapshots and outage without a foreground refresh', async t => {
  const f = await fixture(t);
  await f.current(grant('a'));
  for (const id of ['a', 'b', 'c']) await f.snapshot(id, grant(id));
  let tick, down = false;
  const now = Date.now;
  const start = now();
  Date.now = () => start + (down ? 301000 : 0);
  t.after(() => { Date.now = now; });
  const h = host(t, f, {
    agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-test' }) },
    agents: { list: () => [] },
    scheduleCodexAutoTick(callback) { tick = callback; return () => {}; },
    quotaRequest: async url => url.includes('/models?')
      ? { status: 200, text: JSON.stringify({ models: [{ slug: 'gpt-test', visibility: 'list' }] }) }
      : down ? offline : good,
  });
  const view = await h.get();
  const enabled = await h.request('/usage-lite/accounts/auto-switch', {
    method: 'POST', headers: { 'x-usage-lite-action': 'auto-switch' },
    body: { operation: 'enable', accountIds: ['a', 'b', 'c'].map(id => card(view, id).id), rosterTag: view.autoSwitch.rosterTag },
  });
  assert.equal(enabled.status, 200);
  await tick();
  down = true;
  await tick();
  await h.dispose();
  const raw = JSON.parse(await readFile(join(f.home, 'usage-lite', 'quotas.json'), 'utf8'));
  assert.equal(raw.networkUnavailable, true);
  for (const id of ['b', 'c']) {
    assert.equal(card(raw, id).failureKind, 'network');
    assert.equal(card(raw, id).lastGood.windows[1].usedPercent, 18);
  }
  assert.equal(f.store.writes, 0);
});
