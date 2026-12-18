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
