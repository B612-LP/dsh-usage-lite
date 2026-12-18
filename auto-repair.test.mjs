import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, fixture, grant, host, jwt, quotaReply } from './host-fixture.test-helpers.mjs';
import { TokenRefreshError } from './quota-transport.mjs';

const failure = { code: 'AUTH', status: 401, message: 'Encountered invalidated oauth token for user, failing request' };
const a = 'openai-codex:alpha', b = 'openai-codex:beta';
const valid = (id, marker) => grant(id, { access: jwt(id, Math.floor(Date.now()/1000) + 7*86400, marker), expires: Date.now() + 7*86400000 });
const good = quotaReply({ allowed: true, limit_reached: false, secondary_window: { used_percent: 15, limit_window_seconds: 604800 } });
const card = async h => (await h.get()).providers.find(p => p.id === a);
const recheck = async h => h.request('/usage-lite/quotas/refresh', { method: 'POST', headers: { 'x-usage-lite-action':'refresh-quota' },
  body: { id: a, scope: 'quota', accountTag: (await card(h)).accountTag } });
async function waitCard(h, done) {
  let value;
  for (let i = 0; i < 100; ++i) {
    value = await card(h);
    if (done(value)) return value;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`unexpected ${value.status}/${value.failureKind}/${value.authRecovery}`);
}
async function setup(t, renewalEnabled = true) {
  const f = await fixture(t);
  const source = valid('a', 'old');
  await f.current(source);
  await f.snapshot('alpha', source);
  await f.snapshot('beta', valid('b'));
  const gate = deferred();
  const rotated = { ...valid('a', 'new'), refresh: 'fake-rotated' };
  const opts = { response: good, rotated, gate, f };
  let tick;
  const h = host(t, f, { renewalEnabled, agents: { list: () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-test' }) },
    scheduleCodexAutoTick(fn) { tick = fn; return () => {}; },
    async quotaRequest(url, { headers }) {
      if (url.includes('/codex/models')) return { status: 200, text: JSON.stringify({models:[{slug:'gpt-test',visibility:'list'}]}) };
      if (headers.includes('chatgpt-account-id: a')) return opts.response;
      return good;
    },
    async refreshTokens() {
      const result = await gate.promise;
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const { autoSwitch } = await h.get();
  const reply = await h.request('/usage-lite/accounts/auto-switch', { method:'POST', headers:{'x-usage-lite-action':'auto-switch'},
    body:{ operation:'enable', accountIds:[a,b], rosterTag:autoSwitch.rosterTag } });
  assert.equal(reply.status, 200);
  await tick();
  h.requests.length = 0;
  assert.equal(await h.exhaust('a', { failure, step:8 }), true);
  assert.equal((await f.store.read()).payload.accountId, 'b');
  const view = await h.get();
  assert.equal(view.autoSwitch.lastSwitch.reason, 'auth');
  assert.deepEqual(view.autoSwitch.accountIds.sort(), [a,b]);
  assert.equal(view.providers.find(p => p.id === a).authBlocked, true);
  return Object.assign(opts, {h,tick});
}

test('step 8 retries before a non-expiring departed grant is repaired; verify with rotated identity, never reclaim active', {timeout:5000}, async t => {
  const { h, f, gate, rotated } = await setup(t);
  await waitCard(h, p => p.authRecovery === 'renewing');
  assert.equal(h.requests.length, 0);
  gate.resolve(rotated);
  await waitCard(h, p => p.status === 'ok' && !p.authBlocked && !p.authRecovery);
  assert.equal(h.refreshes.length, 1);
  assert.equal(h.requests.length, 1);
  assert.ok(h.requests[0].headers.includes(`Authorization: Bearer ${rotated.access}`));
  assert.ok((await f.saved('alpha')).includes(rotated.refresh));
  assert.equal(f.store.writes, 1);
  assert.equal((await f.store.read()).payload.accountId, 'b');
});
for (const [phase, error] of [['reauthorize', new TokenRefreshError('rejected')], ['uncertain', new Error('unknown')]]) {
  test(`rotation ${phase}: failed reads preserve state, never resubmit; successful recheck clears`, {timeout:5000}, async t => {
    const ctx = await setup(t);
    const { h, gate, tick, f } = ctx;
    gate.resolve(error);
    await waitCard(h, p => p.authRecovery === phase);
    ctx.response = {status:401, text:''};
    await recheck(h);
    await tick();
    assert.equal((await card(h)).authRecovery, phase);
    assert.equal(h.refreshes.length, 1);
    await f.snapshot('alpha', valid('a','authorized'));
    ctx.response = good;
    await recheck(h);
    assert.equal((await card(h)).authBlocked, undefined);
    assert.equal(h.refreshes.length, 1);
    assert.equal(f.store.writes, 1);
  });
}
test('post-rotation outage preserves new credentials and isolation until quota recheck', {timeout:5000}, async t => {
  const ctx = await setup(t);
  ctx.response = {status:0, timedOut:true};
  ctx.gate.resolve(ctx.rotated);
  await waitCard(ctx.h, p => p.authRecovery === 'verify' && p.failureKind === 'timeout' && p.authBlocked);
  assert.ok((await ctx.f.saved('alpha')).includes(ctx.rotated.refresh));
  ctx.response = good;
  await recheck(ctx.h);
  assert.equal((await card(ctx.h)).authRecovery, undefined);
  assert.equal(ctx.h.refreshes.length, 1);
});
test('handoff still quarantines with local renewal disabled', {timeout:5000}, async t => {
  const {h,tick} = await setup(t,false);
  await tick();
  assert.equal(h.refreshes.length, 0);
  assert.equal((await card(h)).authBlocked, true);
});

// A previous Host quarantined the departed account without attempting renewal.
// A new Host sees only the persisted card, not the original handoff event.
async function historical(t) {
  const { h, f, rotated } = await setup(t, false);
  await h.dispose();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const env = { f, rotated, response: { status: 401 }, after: good,
    advance(ms = 300_001) { now += ms; },
    open(changes = {}) {
      let tick;
      const next = host(t, f, { renewalEnabled: true, agents: { list: () => [] },
        agentDefaultModel: { currentSelection: () => ({ provider: 'openai-codex', model: 'gpt-test' }) },
        scheduleCodexAutoTick(fn) { tick = fn; return () => {}; },
        async quotaRequest(url, { headers }) {
          if (url.includes('/codex/models')) return { status: 200, text: JSON.stringify({ models: [{slug:'gpt-test',visibility:'list'}] }) };
          if (!headers.includes('chatgpt-account-id: a')) return good;
          return headers.includes(`Authorization: Bearer ${rotated.access}`) ? env.after : env.response;
        },
        async refreshTokens() { return rotated; }, ...changes,
      });
      return Object.assign(next, { tick });
    },
  };
  return env;
}

test('startup checks an old non-expiring failure and automatically verifies a single rotation; success survives reload', async t => {
  const env = await historical(t);
  const h = env.open();
  const restored = await waitCard(h, p => p.status === 'ok' && p.authRecoveredAt);
  assert.equal(restored.authBlocked, undefined);
  assert.equal(restored.authRecoveredVia, 'renewal');
  assert.equal(h.refreshes.length, 1);
  assert.equal(h.requests.filter(r => r.headers.includes('chatgpt-account-id: a')).length, 2);
  assert.equal(env.f.store.writes, 1);
  assert.doesNotMatch(JSON.stringify(await h.get()), /fake-rotated|FAKE-REFRESH|Bearer /);
  await h.dispose();
  const second = env.open();
  await second.tick();
  assert.equal((await card(second)).authRecoveredAt, restored.authRecoveredAt);
  assert.equal(second.refreshes.length, 0);
});

test('a stale warning clears without rotation if credentials already work; a later failed probe is picked up automatically', async t => {
  const env = await historical(t);
  env.response = good;
  const h = env.open();
  const recovered = await waitCard(h, p => p.authRecoveredAt && p.status === 'ok');
  assert.equal(recovered.authRecoveredVia, 'check');
  assert.equal(h.refreshes.length, 0);
  env.response = { status: 401 };
  await recheck(h);
  assert.equal((await card(h)).authRecovery, 'queued');
  assert.equal(h.refreshes.length, 0);
  env.advance(30_000);
  await h.tick();
  assert.equal(h.refreshes.length, 1);
  assert.equal((await card(h)).status, 'ok');
});

for (const [status, kind] of [[403,'blocked'], [429,'rate_limit'], [503,'server'], [0,'network']]) {
  test(`historical auth warning + ${status} defers verification without sending a refresh`, async t => {
    const env = await historical(t);
    env.response = { status, retryAfterMs: 600_000 };
    const h = env.open();
    await waitCard(h, p => p.failureKind === kind && p.authRecovery === 'queued');
    const count = h.requests.length;
    env.advance(30_000);
    await h.tick();
    assert.equal(h.requests.length, count);
    assert.equal(h.refreshes.length, 0);
    env.response = good;
    env.advance();
    await h.tick();
    if (status === 429) {
      assert.equal((await card(h)).authBlocked, true);
      env.advance(); await h.tick();
    }
    assert.equal((await card(h)).status, 'ok');
    assert.equal(h.refreshes.length, 0);
  });
}

for (const [outcome, phase] of [['rejected','reauthorize'], ['unknown','uncertain']]) {
  test(`persist ${phase} across restart and never submit a failed grant twice`, async t => {
    const env = await historical(t);
    const h = env.open({ async refreshTokens() { throw new TokenRefreshError(outcome); } });
    const failed = await waitCard(h, p => p.authRecovery === phase);
    assert.equal(failed.authAttemptAt, Date.now());
    assert.equal(h.refreshes.length, 1);
    await h.dispose();
    env.advance();
    const reopened = env.open();
    if (phase === 'uncertain') await waitCard(reopened, p => p.authRecovery === 'invalid');
    env.advance(); await reopened.tick();
    assert.equal((await card(reopened)).authRecovery, phase === 'uncertain' ? 'invalid' : 'reauthorize');
    assert.equal(reopened.refreshes.length, 0);
    assert.equal(env.f.store.writes, 1);
  });
}

test('post-rotation rejection stops instead of renewing the new grant in a loop', async t => {
  const env = await historical(t);
  env.after = { status: 401 };
  const h = env.open();
  await waitCard(h, p => p.authRecovery === 'invalid');
  env.advance(); await h.tick();
  assert.equal(h.refreshes.length, 1);
  assert.equal((await card(h)).authBlocked, true);
});

test('an external replacement during preflight invalidates the result and does not rotate the replacement', async t => {
  const env = await historical(t);
  const gate = deferred();
  env.response = gate.promise;
  const h = env.open();
  await waitCard(h, p => p.authRecovery === 'checking');
  await env.f.snapshot('alpha', env.rotated);
  gate.resolve({status:401});
  for (let i = 0; i < 50 && !(await card(h)).authRecoveredAt; i++) await h.tick();
  assert.equal((await card(h)).status, 'ok');
  assert.equal(h.refreshes.length, 0);
});

test('an unknown outcome gets a read-only recovery probe after the delay, not a second rotation', async t => {
  const env = await historical(t);
  const h = env.open({ async refreshTokens() { throw new Error('timeout'); } });
  await waitCard(h, p => p.authRecovery === 'uncertain');
  env.response = good;
  env.advance(30_000); await h.tick();
  assert.equal((await card(h)).authRecovery, 'uncertain');
  env.advance(); await h.tick();
  assert.ok((await card(h)).authRecoveredAt);
  assert.equal(h.refreshes.length, 1);
});

test('disabled local maintenance does not promise automatic repair or rotate credentials', async t => {
  const env = await historical(t);
  const h = env.open({ renewalEnabled: false });
  env.advance(); await h.tick();
  assert.equal((await card(h)).authRecovery, 'paused');
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.requests.filter(r => r.headers.includes('chatgpt-account-id: a')).length, 0);
});

test('an active or unenrolled identity is never repaired as an old backup', async t => {
  const env = await historical(t);
  await env.f.current(valid('a', 'replaced'));
  const h = env.open();
  env.advance(); await h.tick();
  assert.equal((await card(h)).account.active, true);
  assert.equal(h.refreshes.length, 0);
  await h.dispose();
  await env.f.current(valid('b'));
  await env.f.snapshot('alpha', valid('different'));
  const next = env.open();
  env.advance(); await next.tick();
  assert.equal((await card(next)).authBlocked, undefined);
  assert.equal(next.refreshes.length, 0);
});

test('no refresh credential is not reported as an upstream rejection or a sent request', async t => {
  const env = await historical(t);
  const { refresh, ...withoutRefresh } = valid('a', 'unrefreshable');
  await env.f.snapshot('alpha', withoutRefresh);
  const h = env.open();
  const unavailable = await waitCard(h, p => p.authRecovery === 'unavailable');
  assert.equal(unavailable.authAttemptAt, undefined);
  assert.equal(h.refreshes.length, 0);
  env.advance(); await h.tick();
  assert.equal((await card(h)).authRecovery, 'unavailable');
});

test('a regular quota read preserves the timestamp and method of the last successful repair', async t => {
  const env = await historical(t);
  const h = env.open();
  const repaired = await waitCard(h, p => p.authRecoveredVia === 'renewal');
  env.advance();
  await recheck(h);
  const after = await card(h);
  assert.equal(after.authRecoveredAt, repaired.authRecoveredAt);
  assert.equal(after.authRecoveredVia, 'renewal');
  assert.equal(h.refreshes.length, 1);
});
