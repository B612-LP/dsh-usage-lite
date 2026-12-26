import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCodexAuto } from './codex-auto.mjs';
import { createCodexAutoStore } from './codex-auto-state.mjs';
import { accountTag } from './codex-renewal.mjs';

const minute = 60_000, day = 86_400_000;
const quota = (five = 10, week = 20, plan = 'plus') => ({ status: 'ok', plan, complete: true, allowed: true, limitReached: false,
  windows: [...(plan === 'plus' ? [{ windowSeconds: 18000, usedPercent: five, resetAt: Date.now() + 3 * 60 * minute }] : []),
    { windowSeconds: 604800, usedPercent: week, resetAt: Date.now() + 2 * day }] });
const blocked = () => ({ ...quota(100), allowed: false, limitReached: true });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { resolve, promise }; };

async function setup(t, plans = ['plus', 'plus', 'plus']) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const dir = await mkdtemp(join(tmpdir(), 'auto-standby-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state');
  const ids = plans.map((_, i) => String.fromCharCode(97 + i));
  const entries = ids.map((id) => ({ id: `openai-codex:${id}`,
    account: { label: id, active: id === 'a', switchable: true },
    payload: { type: 'oauth', accountId: id, access: 'fixture', refresh: 'fixture', expires: now + day } }));
  const store = createCodexAutoStore(statePath);
  store.write(store.read(), { mode: 'on', roster: entries.map((e, i) => ({ id: e.id, tag: accountTag(e.payload.accountId), plan: plans[i] })), lastSwitch: null });
  const replies = Object.fromEntries(ids.map((id, i) => [id, quota(10, 20, plans[i])]));
  const calls = [], cards = new Map();
  const cache = (id, value) => cards.set(id, { ...value, id: `openai-codex:${id}`, accountTag: accountTag(id), lastSuccessAt: now });
  const hooks = { catalog: async () => ['model'], models: ['model'], query: async (id) => replies[id] };
  const auto = createCodexAuto({ statePath, accounts: async () => structuredClone(entries), supported: () => true,
    credentials: () => ({ modifyRecord: async (_, cb) => cb() }),
    models: () => hooks.models, cachedProviders: () => [...cards.values()],
    onAuthSwitched: (entry) => hooks.authSwitched?.(entry),
    queryCatalog: async ({ accountId }) => { calls.push(`models:${accountId}`); return hooks.catalog(accountId); },
    observeQuota: (entry, value) => cache(entry.payload.accountId, value),
    queryQuota: async ({ accountId }) => { calls.push(`quota:${accountId}`); return hooks.query(accountId); },
    trySwitch: async (opts) => {
      const source = entries.find((e) => e.account.active), target = entries.find((e) => e.id === opts.id);
      assert.equal(opts.allowRefresh, false);
      const prepared = opts.preparedQuota(target.payload, target.account);
      opts.validateTarget(target.payload, prepared);
      await hooks.beforeCommit?.();
      opts.beforeCommit(source.payload);
      source.account.active = false;
      target.account.active = true;
      calls.push(`commit:${target.payload.accountId}`);
      return { id: target.id };
    } });
  t.after(() => auto.stop());
  return { auto, entries, replies, calls, hooks, cache, cards, store, advance: (ms) => { now += ms; },
    hot: () => auto.view(entries, [...cards.values()]).standby?.id,
    recover: (options = {}) => auto.recover({ sourceTag: accountTag('a'), confirmed: true, model: 'model', ...options }) };
}

test('fixed five-minute checks only verify one standby; no active or whole-pool polling', async (t) => {
  const h = await setup(t, Array(20).fill('plus'));
  h.replies.b = quota(79.99, 99);
  await h.auto.tick();
  for (let i = 0; i < 9; i++) { h.advance(30_000); await h.auto.tick(); }
  assert.deepEqual(h.calls, ['quota:b', 'models:b']);
  h.advance(30_000);
  await Promise.all([h.auto.tick(), h.auto.tick()]);
  assert.deepEqual(h.calls, ['quota:b', 'models:b', 'quota:b']);
  assert.equal(h.hot(), 'openai-codex:b');
  assert.equal(h.store.read().lastSwitch, null);
});

test('a high-scoring standby cools on observation and must requalify after reset', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  assert.equal(h.hot(), 'openai-codex:b');
  const high = quota(80, 0);
  high.windows[0].resetAt = Date.now() + 10 * minute;
  h.cache('b', high);
  h.auto.observeManualQuota(accountTag('b'), high);
  assert.equal(h.hot(), undefined);
  h.calls.length = 0;
  await h.auto.tick();
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:c', 'models:c', 'quota:c']);
  h.advance(5 * minute); h.replies.b = quota(79, 0); await h.auto.tick();
  assert.ok(!h.calls.includes('quota:b'));
  h.advance(3 * minute); await h.auto.tick();
  h.advance(2 * minute); await h.auto.tick();
  assert.deepEqual(h.calls.slice(-2), ['quota:b', 'models:b']);
  assert.equal(h.hot(), 'openai-codex:b');
});

test('cooldown refresh is targeted, delayed, coalesced and never switches', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  const high = quota(80, 5);
  high.windows[0].resetAt = Date.now() + minute;
  h.cache('a', high); h.cache('c', high);
  h.replies.a = quota(10); h.replies.c = quota(10);
  h.calls.length = 0;
  h.advance(4 * minute - 1); await h.auto.tick();
  assert.ok(!h.calls.includes('quota:a') && !h.calls.includes('quota:c'));
  h.advance(1); h.calls.length = 0;
  await Promise.all([h.auto.tick(), h.auto.tick()]);
  assert.equal(h.calls.filter((call) => call === 'quota:a').length, 1);
  assert.equal(h.calls.filter((call) => call === 'quota:c').length, 1);
  assert.ok(!h.calls.some((call) => call.startsWith('commit:')));
  assert.equal(h.cards.get('c').windows[0].usedPercent, 10);
  h.calls.length = 0; await h.auto.tick();
  assert.ok(!h.calls.includes('quota:a') && !h.calls.includes('quota:c'));
});

for (const cancel of ['disable', 'manual']) test(`cooldown result is discarded after ${cancel}`, async (t) => {
    const h = await setup(t);
    await h.auto.tick();
    const high = quota(90); high.windows[0].resetAt = Date.now() + minute;
    h.cache('c', high);
    const started = deferred(), pending = deferred();
    h.hooks.query = async (id) => {
      if (id === 'c') { started.resolve(); return pending.promise; }
      return h.replies[id];
    };
    h.advance(4 * minute);
    const tick = h.auto.tick(); await started.promise;
    if (cancel === 'disable') await h.auto.configure({ operation: 'disable' });
    else h.auto.observeManualQuota(accountTag('c'), quota(50));
    pending.resolve(quota(10)); await tick;
    assert.equal(h.cards.get('c').windows[0].usedPercent, 90);
    assert.ok(!h.calls.some((call) => call.startsWith('commit:')));
});

test('a successful still-cooling result with a past reset does not poll every tick', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  const high = quota(90); high.windows[0].resetAt = Date.now() + minute;
  h.cache('c', high); h.replies.c = high;
  h.advance(4 * minute); h.calls.length = 0;
  await h.auto.tick();
  assert.equal(h.calls.filter((call) => call === 'quota:c').length, 1);
  h.calls.length = 0;
  for (let i = 0; i < 9; i++) { h.advance(30_000); await h.auto.tick(); }
  assert.ok(!h.calls.includes('quota:c'));
  h.advance(30_000); await h.auto.tick();
  assert.equal(h.calls.filter((call) => call === 'quota:c').length, 1);
});

for (const operation of ['pause', 'remove']) test(`cooldown refresh excludes ${operation}d membership`, async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  const high = quota(90); high.windows[0].resetAt = Date.now() + minute;
  h.cache('c', high);
  if (operation === 'pause') {
    const state = h.store.read();
    h.store.write(state, { ...state, mode: 'paused' });
  } else {
    await h.auto.configure({ operation: 'remove', accountId: 'openai-codex:c', expectedRevision: h.store.read().revision });
  }
  h.calls.length = 0;
  h.advance(4 * minute); await h.auto.tick();
  assert.ok(!h.calls.includes('quota:c'));
  assert.ok(!h.calls.some((call) => call.startsWith('commit:')));
});

test('cold recovery rejects a fresh 80% target even with all its weekly quota left', async (t) => {
  const h = await setup(t);
  h.replies.b = quota(80, 0);
  assert.ok(await h.recover());
  assert.deepEqual(h.calls.slice(0, 4), ['quota:b', 'quota:c', 'models:c', 'commit:c']);
});

test('confirmed exhaustion commits before any remote read, coalesces requests and recognizes a late peer', async (t) => {
  const h = await setup(t);
  await h.auto.tick(); h.calls.length = 0;
  const results = await Promise.all([h.recover(), h.recover(), h.recover()]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(h.calls[0], 'commit:b');
  assert.ok(await h.recover());
  assert.equal(await h.recover({ model: 'different' }), false);
  assert.equal(await h.recover({ sourceTag: accountTag('unrelated') }), false);
  await h.auto.tick();
  assert.equal(h.hot(), 'openai-codex:c');
  assert.equal(h.calls.filter((c) => c.startsWith('commit:')).length, 1);
  assert.deepEqual(h.store.read().lastSwitch, { from: 'a', to: 'b', at: Date.now(), reason: 'exhausted' });
});

test('new peers verify a shared ambiguous limit once without rotating a healthy target', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  assert.ok(await h.recover());
  await h.auto.tick();
  h.calls.length = 0;
  const target = { sourceTag: accountTag('b'), sourceFingerprint: h.auto.fingerprint(h.entries[1].payload), confirmed: false };
  assert.deepEqual(await Promise.all([h.recover(target), h.recover(target)]), [false, false]);
  assert.deepEqual(h.calls, ['quota:b']);
  assert.equal(h.entries[1].account.active, true);
  assert.equal(h.hot(), 'openai-codex:c');
});

const unauthorized = { status: 'error', unauthorized: true, errorKind: 'auth' };
const auth = (h, options) => h.recover({ reason: 'auth', sourceFingerprint: h.auto.fingerprint(h.entries[0].payload), ...options });

test('invalidated OAuth switches locally once, quarantines before refill and never waits for repair', async (t) => {
  const h = await setup(t);
  await h.auto.tick(); h.calls.length = 0;
  const repair = deferred();
  let departed;
  h.hooks.authSwitched = (entry) => {
    departed = entry;
    h.calls.push('quarantine');
    h.cache('a', { ...quota(), authBlocked: true });
    return repair.promise;
  };
  const first = auth(h);
  const second = auth(h, { confirmed: false });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['commit:b', 'quarantine', 'quota:c', 'models:c']);
  assert.equal(departed.id, 'openai-codex:a');
  assert.equal(departed.account.active, true);
  assert.ok(h.auto.renewalGuard(h.entries).backups.some((e) => e.id === departed.id));
  const receipt = { from: 'a', to: 'b', at: Date.now(), reason: 'auth' };
  assert.deepEqual(h.auto.view(h.entries, []).lastSwitch, receipt);
  const state = h.store.read();
  assert.throws(() => h.store.write(state, { ...state, lastSwitch: { ...receipt, reason: 'untrusted' } }));
  assert.equal(await auth(h), true);
  h.entries[1].payload.access = 'replaced';
  assert.equal(await auth(h), false);
  repair.resolve();
});

test('ambiguous auth verifies the source once, never treats quota, 403 or network as proof', async (t) => {
  const h = await setup(t);
  await h.auto.tick(); h.calls.length = 0;
  for (const result of [quota(), blocked(), { status: 'error', errorKind: 'blocked' }, { status: 'error', errorKind: 'network' }]) {
    h.replies.a = result;
    assert.equal(await auth(h, { confirmed: false }), false);
  }
  h.replies.a = unauthorized;
  h.hooks.authSwitched = () => { throw Error('repair unavailable'); };
  assert.deepEqual(await Promise.all([auth(h, { confirmed: false }), auth(h, { confirmed: false })]), [true, true]);
  assert.deepEqual(h.calls.slice(0, 6), [...Array(5).fill('quota:a'), 'commit:b']);
  assert.equal(h.store.read().lastSwitch.reason, 'auth');
});

test('explicit auth preempts a slow probe; a late result cannot overwrite quarantine', async (t) => {
  const h = await setup(t);
  const started = deferred(), pending = deferred();
  await h.auto.tick();
  h.hooks.query = (id) => { if (id === 'a') { started.resolve(); return pending.promise; } return h.replies[id]; };
  h.hooks.authSwitched = () => h.cache('a', { ...unauthorized, authBlocked: true });
  const probe = auth(h, { confirmed: false });
  await started.promise;
  assert.deepEqual(await Promise.all([probe, auth(h)]), [true, true]);
  pending.resolve(quota());
  await h.auto.tick();
  assert.ok(h.cards.get('a').authBlocked);
  assert.equal(h.calls.filter((s) => s === 'commit:b').length, 1);
});

test('rotation before the error or during 401 verification never switches or blocks the new grant', async (t) => {
  const h = await setup(t);
  await h.auto.tick(); h.calls.length = 0;
  const sourceFingerprint = h.auto.fingerprint(h.entries[0].payload);
  h.entries[0].payload.refresh = 'rotated';
  assert.equal(await auth(h, { sourceFingerprint }), false);
  assert.deepEqual(h.calls, []);
  h.hooks.query = () => { h.entries[0].payload.access = 'rotated-again'; return unauthorized; };
  assert.equal(await auth(h, { confirmed: false }), false);
  assert.deepEqual(h.calls, ['quota:a']);
  assert.equal(h.cards.has('a'), false);
  assert.equal(h.store.read().lastSwitch, null);
});

test('only confirmed auth may depart an expired grant, still checking the current and target grants at commit', async (t) => {
  const h = await setup(t);
  h.entries[0].payload.expires = Date.now() - 1;
  await h.auto.tick();
  assert.equal(await h.recover(), false);
  h.auto.invalidateSchedule(); await h.auto.tick();
  h.hooks.beforeCommit = () => { h.entries[0].payload.refresh = 'new'; };
  assert.equal(await auth(h), false);
  h.entries[1].payload.expires = Date.now() + 10 * minute + 1000;
  h.auto.invalidateSchedule(); await h.auto.tick();
  h.hooks.beforeCommit = () => h.advance(1000);
  assert.equal(await auth(h), false);
  h.hooks.beforeCommit = null;
  h.auto.invalidateSchedule();
  assert.equal(await auth(h), true);
  assert.deepEqual(h.calls.filter((s) => s.startsWith('commit:')), ['commit:c']);
});

test('blocked auth takes priority over fresh samples and previously hot standby evidence', async (t) => {
  const h = await setup(t);
  const b = h.entries[1];
  h.cache('b', { ...quota(), authBlocked: true });
  await h.auto.tick(new Map([[accountTag('b'), { fingerprint: h.auto.fingerprint(b.payload), quota: quota(), checkedAt: Date.now() }]]));
  assert.deepEqual(h.calls, ['quota:c', 'models:c']);
  assert.equal(h.hot(), 'openai-codex:c');
  h.cache('c', { ...quota(), authBlocked: true });
  assert.equal(h.hot(), undefined);
  assert.equal(await auth(h), false);
  assert.equal(h.store.read().lastSwitch, null);
});

test('ordinary limits need a fresh blocked window, and Retry-After survives invalidation', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  for (const result of [quota(100), quota(99, 99), { status: 'error', errorKind: 'rate_limit', retryAfterMs: 10 * minute }]) {
    h.replies.a = result;
    assert.equal(await h.recover({ confirmed: false }), false);
    assert.equal(h.calls.at(-1), 'quota:a');
  }
  h.auto.invalidateSchedule(); h.calls.length = 0;
  h.replies.a = blocked();
  assert.equal(await h.recover({ confirmed: false }), false);
  assert.deepEqual(h.calls, []);
  h.advance(10 * minute);
  assert.ok(await h.recover({ confirmed: false }));
  assert.deepEqual(h.calls.slice(0, 4), ['quota:a', 'quota:b', 'models:b', 'commit:b']);
  assert.equal(h.calls.filter((c) => c === 'quota:a').length, 1);
});

test('fallback Pro Lite stays active until exhaustion; no forced return on a Plus reset', async (t) => {
  const h = await setup(t, ['prolite', 'prolite', 'plus']);
  await h.auto.tick();
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:c', 'models:c', 'quota:c']);
  assert.ok(await h.recover());
  assert.equal(h.calls[3], 'commit:c');
});

test('full week challenges a 25-point standby but must still win after fresh verification', async (t) => {
  const h = await setup(t);
  h.replies.b = quota(10, 50);
  h.cache('b', h.replies.b);
  await h.auto.tick();
  assert.equal(h.hot(), 'openai-codex:b');
  const full = quota(0, 0);
  full.windows[1].resetAt = Date.now() + 7 * day;
  h.cache('c', full);
  h.replies.c = quota(0, 0);
  h.replies.c.windows[1].resetAt = Date.now() + 5 * day;
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls.slice(-2), ['quota:c', 'quota:b']);
  assert.equal(h.hot(), 'openai-codex:b');
  h.cache('c', full);
  h.replies.c = full;
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls.slice(-2), ['quota:c', 'models:c']);
  assert.equal(h.hot(), 'openai-codex:c');
  assert.equal(h.store.read().lastSwitch, null);
});

test('local score ties never preempt; a failed challenger revalidates the incumbent', async (t) => {
  const h = await setup(t);
  h.cache('b', quota(10, 80)); h.cache('c', quota(10, 20));
  await h.auto.tick();
  assert.equal(h.hot(), 'openai-codex:c');
  h.cache('b', h.replies.c);
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:c', 'models:c', 'quota:c']);
  h.cache('b', quota(10, 0)); h.replies.b = quota(10, 90);
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls.slice(-2), ['quota:b', 'quota:c']);
  assert.equal(h.hot(), 'openai-codex:c');
});

test('a reset is only a chance to verify; a failed catalog cannot displace the incumbent', async (t) => {
  const h = await setup(t);
  const cold = blocked(); cold.windows[0].resetAt = Date.now() + 5 * minute; cold.windows[1].usedPercent = 1;
  h.cache('c', cold); h.replies.c = quota(10, 1);
  h.hooks.catalog = async (id) => id === 'c' ? [] : ['model'];
  await h.auto.tick();
  h.advance(5 * minute); await h.auto.tick();
  h.advance(3 * minute); await h.auto.tick();
  h.advance(2 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:b', 'models:b', 'quota:b', 'quota:c', 'quota:c', 'models:c', 'quota:b']);
  assert.equal(h.hot(), 'openai-codex:b');
});

test('manual failure revokes an in-flight check, including a stale catalog response', async (t) => {
  const h = await setup(t);
  const started = deferred(), pending = deferred();
  h.hooks.catalog = async (id) => { if (id === 'b') { started.resolve(); await pending.promise; } return ['model']; };
  const flight = h.auto.tick(); await started.promise;
  h.auto.observeManualQuota(accountTag('b'), { status: 'error', unauthorized: true });
  pending.resolve(); await flight;
  assert.equal(h.hot(), 'openai-codex:c');
  h.auto.observeManualQuota(accountTag('c'), blocked());
  assert.equal(h.hot(), undefined);
  assert.equal(await h.recover(), false);
});

test('invalidated quota work cannot publish stale data, but keeps server Retry-After', async (t) => {
  const h = await setup(t);
  const started = deferred(), pending = deferred();
  h.hooks.query = async (id) => { if (id === 'b') { started.resolve(); return pending.promise; } return h.replies[id]; };
  const flight = h.auto.tick(); await started.promise;
  h.auto.invalidateSchedule(); pending.resolve({ status: 'error', errorKind: 'rate_limit', retryAfterMs: 15 * minute }); await flight;
  assert.equal(h.cards.has('b'), false);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:b', 'quota:c', 'models:c']);
});

test('a changed target credential, unsupported model or expired standby cannot authorize a local switch', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  assert.equal(await h.recover({ model: 'unknown' }), false);
  h.entries[1].payload.refresh = 'rotated';
  assert.equal(h.hot(), undefined);
  h.entries[1].payload.refresh = 'fixture';
  h.advance(6 * minute);
  assert.equal(h.hot(), undefined);
  h.calls.length = 0;
  assert.ok(await h.recover());
  assert.deepEqual(h.calls.slice(0, 3), ['quota:b', 'models:b', 'commit:b']);
});

for (const reason of ['source', 'model', 'signal', 'stop', 'quota', 'roster', 'age']) {
  test(`commit checks ${reason} even after a successful preflight`, async (t) => {
    const h = await setup(t);
    const controller = new AbortController();
    await h.auto.tick();
    h.hooks.beforeCommit = () => {
      if (reason === 'source') h.entries[0].payload.access = 'rotated';
      if (reason === 'model') h.hooks.models = ['other-model'];
      if (reason === 'signal') controller.abort();
      if (reason === 'stop') h.auto.stop();
      if (reason === 'quota') h.auto.observeManualQuota(accountTag('b'), blocked());
      if (reason === 'age') h.advance(6 * minute);
      if (reason === 'roster') { const state = h.store.read(); h.store.write(state, { ...state, mode: 'off' }); }
    };
    assert.equal(await h.recover({ signal: controller.signal }), false);
    assert.ok(!h.calls.some((call) => call.startsWith('commit:')));
  });
}

test('cold-start failure checks at most three candidates, then permits one emergency batch per minute', async (t) => {
  const h = await setup(t, Array(20).fill('plus'));
  h.hooks.query = async () => ({ status: 'error', errorKind: 'http' });
  await h.auto.tick();
  assert.deepEqual(h.calls, ['quota:b', 'quota:c', 'quota:d']);
  assert.equal(await h.recover(), false);
  assert.equal(await h.recover(), false);
  assert.deepEqual(h.calls.slice(3), ['quota:e', 'quota:f', 'quota:g']);
  h.advance(minute);
  h.hooks.query = async (id) => h.replies[id];
  assert.ok(await h.recover());
  assert.deepEqual(h.calls.slice(6, 9), ['quota:h', 'models:h', 'commit:h']);
});

test('repeated failures at the top of the ranking do not starve later accounts', async (t) => {
  const h = await setup(t, Array(7).fill('plus'));
  h.hooks.catalog = async (id) => id === 'e' ? ['model'] : [];
  await h.auto.tick(); assert.equal(h.hot(), undefined);
  h.advance(5 * minute); await h.auto.tick();
  assert.equal(h.hot(), 'openai-codex:e');
});
