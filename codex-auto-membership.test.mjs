import assert from 'node:assert/strict';
import test from 'node:test';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, host, grant, jwt, deferred } from './host-fixture.test-helpers.mjs';

const id = (label) => `openai-codex:${label}`;
const response = (plan = 'plus', used = 10) => ({ status: 200, text: JSON.stringify({ plan_type: plan, rate_limit: {
  allowed: true, limit_reached: false, primary_window: { used_percent: used, limit_window_seconds: 18000 },
  secondary_window: { used_percent: 10, limit_window_seconds: 604800 },
} }) });

async function setup(t, tools, beforeQuota = async () => {}, beforeCatalog = async () => {}) {
  const f = await fixture(t);
  const expires = Date.now() + 86400000;
  const grants = Object.fromEntries(['a','b','c','d'].map((x) => [x, grant(x, { expires, access: jwt(x, Math.floor(expires / 1000)) })]));
  await f.current(grants.a);
  for (const x of Object.keys(grants)) await f.snapshot(x, grants[x]);
  let plan = 'plus';
  const plans = new Map();
  let tick;
  const h = host(t, f, { tools, agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'test' }) },
    agents: { list: () => [] }, scheduleCodexAutoTick: (fn) => { tick = fn; return () => {}; },
    quotaRequest: async (url, { headers }) => {
      if (url.includes('/models?')) {
        await beforeCatalog(headers);
        return { status: 200, text: JSON.stringify({ models: [{ slug: 'test', visibility: 'list' }] }) };
      }
      await beforeQuota(headers);
      const label = ['a', 'b', 'c', 'd'].find((name) => headers.includes(`chatgpt-account-id: ${name}`));
      return response(plans.get(label) ?? plan);
    },
  });
  const post = (body) => h.request('/usage-lite/accounts/auto-switch', { method: 'POST', headers: { 'x-usage-lite-action': 'auto-switch' }, body });
  const view = async () => (await h.get()).autoSwitch;
  const enroll = async (label) => { const v = await view(); return post({ operation: 'enroll', accountId: id(label), rosterTag: v.rosterTag, expectedRevision: v.revision }); };
  const remove = async (label) => { const v = await view(); return post({ operation: 'remove', accountId: id(label), expectedRevision: v.revision }); };
  const enable = async (labels) => { const v = await view(); return post({ operation: 'enable', accountIds: labels.map(id), rosterTag: v.rosterTag }); };
  return { f, h, grants, post, view, enroll, remove, enable, setPlan: (value, label) => { if (label) plans.set(label, value); else plan = value; }, exhaust: () => h.exhaust('a', { model: 'test' }), tick: () => tick() };
}

test('60 long aliases fit in one request; enrollment stops at 60 without replacing members', async (t) => {
  let tool;
  const x = await setup(t, { register(value) { tool = value; return () => {}; } });
  const labels = ['a', ...Array.from({ length: 60 }, (_, i) => String(i).padStart(64, 'x'))];
  for (const label of labels.slice(1)) await x.f.snapshot(label, grant(label));
  assert.equal((await x.enable(labels.slice(0, 60))).status, 200);
  assert.equal((await x.remove(labels[59])).status, 200);
  const full = await tool.execute({ action: 'enroll', alias: labels[59] });
  assert.equal(full.capacity, 60);
  assert.deepEqual(full.members, labels.slice(0, 60));
  assert.equal((await x.enroll(labels[60])).status, 422);
  assert.equal((await x.enable(labels)).status, 400);
  assert.deepEqual((await x.view()).accountIds, full.members.map(id));
});

test('agent tool uses host membership operations and unregisters on disposal', async (t) => {
  let registered, disposed = 0;
  const x = await setup(t, { register(tool) { registered = tool; return () => { disposed++; }; } });
  assert.equal(registered.name, 'codex_auto_accounts');
  assert.deepEqual((await registered.execute({ action: 'status' })).members, []);
  assert.deepEqual((await registered.execute({ action: 'enroll', alias: 'a' })).members, ['a']);
  assert.equal((await registered.execute({ action: 'enroll', alias: 'b' })).mode, 'off');
  assert.deepEqual((await x.view()).accountIds, [id('a'), id('b')]);
  assert.deepEqual((await registered.execute({ action: 'remove', alias: 'a' })).members, ['b']);
  assert.equal(x.f.store.writes, 0);
  x.h.dispose();
  assert.equal(disposed, 1);
});

test('agent status does not expose the account ID when the current account has no snapshot', async (t) => {
  let registered;
  const x = await setup(t, { register(tool) { registered = tool; return () => {}; } });
  assert.equal((await registered.execute({ action: 'status' })).current, 'a');
  const privateId = '00000000-1111-4222-8333-444444444444';
  await x.f.current(grant(privateId));
  const hostView = await x.h.get();
  const active = hostView.providers.find((entry) => entry.account?.active);
  assert.equal(active.id, id(privateId));
  assert.equal(active.account.switchable, false);
  const status = await registered.execute({ action: 'status' });
  assert.equal(status.current, null);
  assert.equal(JSON.stringify(status).includes(privateId), false);
  assert.equal(x.f.store.writes, 0);
});

test('incremental enrollment verifies plans, retains order and never enables off or paused', async (t) => {
  const x = await setup(t);
  const live = await x.f.live();
  assert.equal((await x.enroll('a')).status, 200);
  assert.equal((await x.view()).mode, 'off');
  x.setPlan('free');
  assert.equal((await x.enroll('b')).status, 422);
  x.setPlan('plus');
  assert.equal((await x.enroll('b')).status, 200);
  assert.equal((await x.enroll('a')).status, 409);
  assert.deepEqual((await x.view()).accountIds, [id('a'), id('b')]);
  assert.equal((await x.enable(['a', 'b'])).status, 200);
  assert.equal((await x.remove('a')).autoSwitch.mode, 'paused');
  assert.equal((await x.enroll('c')).autoSwitch.mode, 'paused');
  assert.deepEqual((await x.view()).accountIds, [id('b'), id('c')]);
  assert.equal(await x.f.live(), live);
  assert.equal(x.f.store.writes, 0);
});

test('removal keeps order, pauses incomplete and current rosters, and never removes credentials', async (t) => {
  const x = await setup(t);
  const before = await Promise.all(['a','b','c','d'].map(x.f.saved));
  assert.equal((await x.enable(['a','b','c'])).status, 200);
  const removed = await x.remove('b');
  assert.equal(removed.autoSwitch.mode, 'on');
  assert.deepEqual(removed.autoSwitch.accountIds, [id('a'), id('c')]);
  assert.equal((await x.remove('c')).autoSwitch.mode, 'paused');
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.equal((await x.remove('a')).autoSwitch.mode, 'paused');
  assert.deepEqual((await x.view()).accountIds, []);
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.deepEqual(await Promise.all(['a','b','c','d'].map(x.f.saved)), before);
  assert.equal(x.f.store.writes, 0);
});

test('removing the only Plus pauses even with two Pro Lite members and current still present', async (t) => {
  const x = await setup(t);
  await x.f.current(x.grants.b);
  x.setPlan('prolite', 'b');
  x.setPlan('prolite', 'c');
  assert.equal((await x.enable(['a', 'b', 'c'])).status, 200);
  const result = await x.remove('a');
  assert.equal(result.autoSwitch.mode, 'paused');
  assert.deepEqual(result.autoSwitch.accountIds, [id('b'), id('c')]);
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.equal(x.f.store.writes, 0);
});

test('enrollment rejects identity or access changed after fresh plan verification starts', async (t) => {
  let wait = false;
  const entered = deferred(), release = deferred();
  const x = await setup(t, undefined, async (headers) => {
    if (wait && headers.includes('chatgpt-account-id: b')) { entered.resolve(); await release.promise; }
  });
  const reviewed = await x.view();
  wait = true;
  const pending = x.post({ operation: 'enroll', accountId: id('b'), rosterTag: reviewed.rosterTag, expectedRevision: reviewed.revision });
  await entered.promise;
  await x.f.snapshot('b', { ...x.grants.b, access: jwt('b', Math.floor(x.grants.b.expires / 1000), 'changed') });
  release.resolve();
  assert.equal((await pending).status, 409);
  assert.deepEqual((await x.view()).accountIds, []);
  assert.equal(x.f.store.writes, 0);
});

test('removing the current account pauses and cannot resume with current outside a runnable roster', async (t) => {
  const x = await setup(t);
  assert.equal((await x.enable(['a', 'b', 'c'])).status, 200);
  assert.equal((await x.remove('a')).autoSwitch.mode, 'paused');
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.equal((await x.view()).mode, 'paused');
  assert.equal((await x.enroll('a')).autoSwitch.mode, 'paused');
  assert.equal((await x.post({ operation: 'resume' })).autoSwitch.mode, 'on');
  assert.equal(x.f.store.writes, 0);
});

test('resume rejects a renamed or missing current snapshot even when its account identity still matches', async (t) => {
  const x = await setup(t);
  assert.equal((await x.enable(['a', 'b', 'c'])).status, 200);
  assert.equal((await x.remove('a')).autoSwitch.mode, 'paused');
  assert.equal((await x.enroll('a')).autoSwitch.mode, 'paused');
  const original = join(x.f.home, 'accounts', 'a');
  const renamed = join(x.f.home, 'accounts', 'a-renamed');
  const hidden = join(x.f.home, 'accounts', '.a-hidden');
  await rename(original, renamed);
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.equal((await x.view()).mode, 'paused');
  await rename(renamed, hidden);
  assert.equal((await x.post({ operation: 'resume' })).status, 422);
  assert.equal((await x.view()).mode, 'paused');
  await rename(hidden, original);
  assert.equal((await x.post({ operation: 'resume' })).autoSwitch.mode, 'on');
  assert.equal(x.f.store.writes, 0);
});

test('incremental operations reject stale reviews and invalid direct inputs', async (t) => {
  const x = await setup(t);
  const v = await x.view();
  assert.equal((await x.enroll('a')).status, 200);
  assert.equal((await x.post({ operation: 'enroll', accountId: id('b'), rosterTag: v.rosterTag, expectedRevision: v.revision })).status, 409);
  assert.equal((await x.post({ operation: 'remove', accountId: id('a'), expectedRevision: v.revision })).status, 409);
  const now = await x.view();
  for (const bad of [id('../x'), id(''), id('00000000-0000-0000-0000-000000000000')]) {
    assert.equal((await x.post({ operation: 'enroll', accountId: bad, rosterTag: now.rosterTag, expectedRevision: now.revision })).status, 400);
  }
  assert.deepEqual((await x.view()).accountIds, [id('a')]);
});

for (const phase of ['quota', 'catalog']) {
  test(`removing the target while its ${phase} preflight is in flight prevents the later switch`, async (t) => {
    let blocked = false;
    const entered = deferred(), release = deferred();
    const gate = async (headers) => {
      if (blocked && headers.includes('chatgpt-account-id: b')) { entered.resolve(); await release.promise; }
    };
    const x = await setup(t, undefined, phase === 'quota' ? gate : undefined, phase === 'catalog' ? gate : undefined);
    assert.equal((await x.enable(['a', 'b', 'c'])).status, 200);
    await x.tick();
    assert.equal((await x.view()).standby.id, id('b'));
    // Expire the warm result without running the periodic check. Recovery now
    // qualifies b live, and its old roster revision must not survive removal.
    const realNow = Date.now;
    Date.now = () => realNow() + (phase === 'catalog' ? 61 : 7) * 60_000;
    t.after(() => { Date.now = realNow; });
    blocked = true;
    const switching = x.exhaust();
    try {
      assert.equal(await Promise.race([entered.promise.then(() => true), switching.then(() => false)]), true);
      const result = await x.remove('b');
      assert.equal(result.status, 200);
      assert.equal(result.autoSwitch.mode, 'on');
      assert.deepEqual(result.autoSwitch.accountIds, [id('a'), id('c')]);
    } finally { release.resolve(); }
    assert.equal(await switching, false);
    assert.equal((await x.f.store.read()).payload.accountId, 'a');
    assert.equal(x.f.store.writes, 0);
    assert.deepEqual((await x.view()).accountIds, [id('a'), id('c')]);
  });
}

test('removal waits for already-committing automatic switch and pauses when target becomes current', async (t) => {
  const x = await setup(t);
  assert.equal((await x.enable(['a','b','c'])).status, 200);
  await x.tick();
  assert.equal((await x.view()).standby.id, id('b'));
  const entered = deferred(), release = deferred();
  x.f.store.beforeSave = async () => { entered.resolve(); await release.promise; };
  const switching = x.exhaust();
  assert.equal(await Promise.race([entered.promise.then(() => true), switching.then(() => false)]), true);
  const queued = deferred();
  const modify = x.f.store.modifyRecord;
  x.f.store.modifyRecord = (...args) => { queued.resolve(); return modify(...args); };
  const removing = x.remove('b');
  await queued.promise;
  release.resolve();
  assert.equal(await switching, true);
  let result = await removing;
  // The switch receipt may update the revision before removal acquires the lock.
  // A conflict must retain the member; a fresh, explicit retry can then remove it.
  if (result.status === 409) {
    assert.ok((await x.view()).accountIds.includes(id('b')));
    result = await x.remove('b');
  }
  assert.equal(result.status, 200);
  assert.equal(result.autoSwitch.mode, 'paused');
  assert.deepEqual(result.autoSwitch.accountIds, [id('a'), id('c')]);
  assert.equal((await x.f.store.read()).payload.accountId, 'b');
});
