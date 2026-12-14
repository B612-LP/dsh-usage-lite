import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCodexAuto } from './codex-auto.mjs';
import { createCodexAutoStore } from './codex-auto-state.mjs';
import { accountTag } from './codex-renewal.mjs';
import { AccountSwitchError } from './account-switch.mjs';

const minute = 60000;
const quota = (plan, five, resetAt) => ({ status: 'ok', plan, complete: true, allowed: true, limitReached: false,
  windows: [...(plan === 'plus' ? [{ windowSeconds: 18000, usedPercent: five, resetAt }] : []),
    { windowSeconds: 604800, usedPercent: 1, resetAt: resetAt + 86400000 }] });
async function setup(t, { active = 'a', plans = ['plus', 'plus', 'plus'] } = {}) {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const dir = await mkdtemp(join(tmpdir(), 'auto-schedule-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state');
  const ids = plans.map((_, i) => String.fromCharCode(97 + i));
  const entries = ids.map((id) => ({ id: `openai-codex:${id}`,
    account: { label: id, active: id === active, switchable: true },
    payload: { type: 'oauth', accountId: id, access: 'fixture', expires: now + 86400000 } }));
  const store = createCodexAutoStore(statePath);
  store.write(store.read(), { mode: 'on', roster: entries.map((e, i) => ({ id: e.id, tag: accountTag(e.payload.accountId), plan: plans[i] })), lastSwitch: null });
  const replies = Object.fromEntries(entries.map((e, i) => [e.payload.accountId, quota(plans[i], 10, now + 3 * 3600000)]));
  const calls = [], events = [];
  let switcher = async () => null;
  let query = async (payload) => replies[payload.accountId];
  const auto = createCodexAuto({ statePath, accounts: async () => entries, supported: () => true,
    credentials: () => ({ readRecord: async () => ({ kind: 'grant', payload: entries.find((e) => e.account.active).payload }) }),
    models: () => ['model'], queryCatalog: async () => ['model'], observeQuota: () => {},
    queryQuota: async (payload) => { calls.push(payload.accountId); return query(payload); },
    trySwitch: (body) => switcher(body), onDiagnostic: (event) => events.push(event) });
  return { auto, entries, replies, calls, events, advance: (ms) => { now += ms; }, now: () => now,
    switcher: (fn) => { switcher = fn; }, query: (fn) => { query = fn; } };
}

test('active Plus waits for its schedule and refresh invalidation rechecks without skip-log spam', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
  // Cold start probes again after 2m, then steady low usage waits 5m.
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'a']);
  for (let i = 0; i < 4; i++) { h.advance(minute); await h.auto.tick(); }
  assert.deepEqual(h.calls, ['a', 'a']);
  assert.equal(h.events.filter((event) => event.type === 'check-skipped').length, 0);
  assert.ok(h.events.some((event) => event.type === 'schedule' && event.reason === 'usage'));
  h.auto.invalidateSchedule();
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'a', 'a']);
});

test('Pro Lite wakes only due Plus candidates independently, and active 429 blocks rechecks until Retry-After', async (t) => {
  const h = await setup(t, { plans: ['prolite', 'plus', 'plus'] });
  h.replies.b = quota('plus', 95, h.now() + 4 * minute);
  h.replies.c = quota('plus', 95, h.now() + 9 * minute);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b', 'c']);
  h.calls.length = 0; h.advance(3 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, []);
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b']);
  h.calls.length = 0;
  h.replies.a = { status: 'error', errorKind: 'rate_limit', retryAfterMs: 10 * minute };
  h.advance(5 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
  h.calls.length = 0; h.auto.invalidateSchedule(); h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, []);
  h.advance(9 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
});

test('incomplete Pro Lite result backs off even while a Plus candidate is due', async (t) => {
  const h = await setup(t, { plans: ['prolite', 'plus', 'plus'] });
  h.replies.a = { status: 'ok', plan: 'prolite', complete: false, windows: [] };
  await h.auto.tick();
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
  h.advance(29 * minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'a']);
});

test('invalidating during a quota request prevents stale work from hiding the next check', async (t) => {
  const h = await setup(t);
  let release, started;
  const pending = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  h.query(async () => { started(); await pending; return h.replies.a; });
  const flight = h.auto.tick(); await entered;
  h.auto.invalidateSchedule(); release(); await flight;
  h.query(async (payload) => h.replies[payload.accountId]);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'a']);
});

test('429 in target fresh preflight is retained and other candidate can still be selected', async (t) => {
  const h = await setup(t);
  h.replies.a = quota('plus', 95, h.now() + 3 * 3600000);
  const attempted = [];
  h.switcher(async (body) => {
    attempted.push(body.id);
    if (body.id.endsWith(':b')) {
      h.auto.recordSwitchQuota(h.entries[1].payload, { status: 'error', errorKind: 'rate_limit', retryAfterMs: 20 * minute });
      throw new AccountSwitchError('preflight failed');
    }
    return null;
  });
  await h.auto.tick();
  assert.deepEqual(attempted, ['openai-codex:b', 'openai-codex:c']);
  attempted.length = 0; h.calls.length = 0;
  h.auto.invalidateSchedule(); h.advance(minute); await h.auto.tick();
  assert.deepEqual(attempted, ['openai-codex:c']);
  assert.ok(!h.calls.includes('b'));
});

test('external active change invalidates schedules and preserves preflight Retry-After', async (t) => {
  const h = await setup(t);
  await h.auto.tick();
  h.entries[0].account.active = false;
  h.entries[1].account.active = true;
  h.replies.b = quota('plus', 95, h.now() + 3 * 3600000);
  const attempted = [];
  h.switcher(async (body) => {
    attempted.push(body.id);
    if (body.id.endsWith(':a')) {
      h.auto.recordSwitchQuota(h.entries[0].payload, { status: 'error', errorKind: 'rate_limit', retryAfterMs: 20 * minute });
      throw new AccountSwitchError('preflight failed');
    }
    return null;
  });
  await h.auto.tick();
  assert.deepEqual(attempted, ['openai-codex:a', 'openai-codex:c']);
  attempted.length = 0; h.calls.length = 0;
  h.auto.invalidateSchedule(); h.advance(minute); await h.auto.tick();
  assert.deepEqual(attempted, ['openai-codex:c']);
  assert.ok(!h.calls.includes('a'));
});

test('weekly scan rejects low weekly Plus and Pro Lite and backs off without missing reset', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[0].usedPercent = 79;
  h.replies.a.windows[1].usedPercent = 95;
  h.replies.b.windows[1].usedPercent = 95;
  let attempts = 0;
  h.switcher(async () => { attempts++; return null; });
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b']);
  assert.equal(attempts, 0);
  assert.ok(h.events.some((e) => e.reason === 'weekly-threshold'));
  assert.ok(h.events.some((e) => e.reason === 'weekly-requires-plus'));
  h.calls.length = 0;
  for (let i = 0; i < 4; i++) { h.advance(minute); await h.auto.tick(); }
  assert.deepEqual(h.calls, []);
  h.replies.b.windows[1].usedPercent = 0;
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b']);
  assert.equal(attempts, 1);
  assert.ok(h.events.some((e) => e.type === 'switch-attempt' && e.intent === 'weekly'));
});

test('open weekly 100 percent is weekly, not exhausted or Pro Lite fallback', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[1].usedPercent = 100;
  h.replies.b.windows[1].usedPercent = 95;
  let attempts = 0;
  h.switcher(async () => { attempts++; return null; });
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b']);
  assert.equal(attempts, 0);
  assert.ok(h.events.some((e) => e.reason === 'weekly-threshold'));
  assert.ok(h.events.some((e) => e.reason === 'weekly-requires-plus'));
  assert.equal(h.events.at(-1).outcome, 'no-target');
  h.auto.invalidateSchedule();
  h.replies.b.windows[1].usedPercent = 94;
  h.switcher(async (body) => {
    attempts++;
    await body.validateTarget(h.entries[1].payload, h.replies.b);
    body.beforeCommit(h.entries[0].payload);
    return {};
  });
  await h.auto.tick();
  assert.equal(attempts, 1);
  assert.ok(h.events.some((e) => e.type === 'switch-attempt' && e.intent === 'weekly'));
  assert.equal(h.events.at(-1).outcome, 'switched');
});

test('weekly target over 5% passes fresh source, target and commit checks', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[1].usedPercent = 95;
  h.replies.b.windows[1].usedPercent = 94.99;
  let committed = false;
  h.switcher(async (body) => {
    await body.validateTarget(h.entries[1].payload, h.replies.b);
    body.beforeCommit(h.entries[0].payload);
    committed = true;
    return {};
  });
  await h.auto.tick();
  assert.equal(committed, true);
  assert.deepEqual(h.calls, ['a', 'b', 'a']);
  assert.equal(h.events.at(-1).outcome, 'switched');
});

test('weekly target crossing 5% during final quota check never commits', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[1].usedPercent = 95;
  let committed = false;
  h.switcher(async (body) => {
    const fresh = structuredClone(h.replies.b);
    fresh.windows[1].usedPercent = 95;
    await body.validateTarget(h.entries[1].payload, fresh);
    body.beforeCommit(h.entries[0].payload);
    committed = true;
    return {};
  });
  await h.auto.tick();
  assert.equal(committed, false);
  assert.ok(h.events.some((e) => e.reason === 'weekly-threshold' && e.phase === 'validate-target'));
});

test('weekly source changing intent before commit aborts and next scan re-evaluates', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[1].usedPercent = 95;
  let committed = false, attempts = 0;
  h.switcher(async (body) => {
    attempts++;
    h.replies.a.windows[0].usedPercent = 100;
    await body.validateTarget(h.entries[1].payload, h.replies.b);
    body.beforeCommit(h.entries[0].payload);
    committed = true;
    return {};
  });
  await h.auto.tick();
  assert.equal(committed, false);
  assert.ok(h.events.some((e) => e.reason === 'source-changed'));
  h.advance(10 * minute);
  h.switcher(async () => { attempts++; return null; });
  await h.auto.tick();
  assert.equal(attempts, 2);
  assert.ok(h.events.some((e) => e.type === 'switch-attempt' && e.intent === 'threshold'));
});

test('exhausted weekly source may use existing Pro Lite fallback', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'prolite'] });
  h.replies.a.windows[1].usedPercent = 100;
  h.replies.a.allowed = false; h.replies.a.limitReached = true;
  h.replies.b.windows[0].usedPercent = 95;
  const attempted = [];
  h.switcher(async (body) => { attempted.push(body.id); return null; });
  await h.auto.tick();
  assert.deepEqual(attempted, ['openai-codex:c']);
  assert.ok(h.events.some((e) => e.type === 'switch-attempt' && e.intent === 'exhausted'));
});

test('in-flight 429 survives refresh invalidation without installing stale quota', async (t) => {
  const h = await setup(t);
  let release, started;
  const pending = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  h.query(async () => { started(); await pending; return { status: 'error', errorKind: 'rate_limit', retryAfterMs: 2 * minute }; });
  const flight = h.auto.tick(); await entered;
  h.auto.invalidateSchedule(); release(); await flight;
  h.query(async (payload) => h.replies[payload.accountId]);
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);
  h.advance(minute); await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'a']);
});

test('threshold and exhausted scans skip cooling Plus candidates until reset and recheck after reset or refresh', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus', 'plus', 'plus'] });
  const resetB = h.now() + 30 * minute;
  h.replies.a = quota('plus', 90, h.now() + 3 * 3600000);
  h.replies.b = quota('plus', 95, resetB);
  h.replies.c = quota('plus', 90, h.now() + 3 * 3600000);
  h.replies.c.windows[0].resetAt = null; // unknown reset must NOT be skipped as definite cooling
  h.replies.d = quota('plus', 10, h.now() + 4 * 3600000);

  // First switch: a -> d. b is recorded as definite candidate-wait until resetB; c has unknown reset.
  h.switcher(async (body) => {
    const target = h.entries.find((e) => e.id === body.id);
    await body.validateTarget(target.payload, h.replies[target.payload.accountId]);
    body.beforeCommit(h.entries[0].payload);
    h.entries[0].account.active = false;
    target.account.active = true;
    return {};
  });
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a', 'b', 'c', 'd', 'a']);

  // Advance 5m: d hits 100% exhausted; a (just switched off at 90%) and b (95% until +30m) are both cooling.
  // Neither a nor b should be queried; c (unknown reset) is still queried.
  h.calls.length = 0;
  h.events.length = 0;
  h.advance(5 * minute);
  h.replies.d = quota('plus', 100, h.now() + 3 * 3600000);
  h.replies.d.allowed = false; h.replies.d.limitReached = true;
  h.switcher(async () => null);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['d', 'c']);
  assert.equal(h.events.filter((e) => e.type === 'candidate-excluded' && e.reason === 'candidate-wait').length, 2);

  // Advance past resetB: b is no longer cooling and gets queried again; a is still cooling.
  h.calls.length = 0;
  h.advance(25 * minute);
  h.replies.b = quota('plus', 0, h.now() + 5 * 3600000);
  const attempted = [];
  h.switcher(async (body) => { attempted.push(body.id); return null; });
  await h.auto.tick();
  assert.deepEqual(h.calls, ['d', 'b', 'c']);
  assert.deepEqual(attempted, ['openai-codex:b']);

  // Manual refresh invalidation clears cooling so even a is queried again.
  h.calls.length = 0;
  h.auto.invalidateSchedule();
  await h.auto.tick();
  assert.deepEqual(h.calls, ['d', 'a', 'b', 'c']);
});

test('high burn rate on switched-out Plus carries into new active Plus cold-start probe', async (t) => {
  const h = await setup(t, { plans: ['plus', 'plus'] });
  const resetA = h.now() + 4 * 3600000;
  h.replies.a = quota('plus', 20, resetA);
  h.replies.b = quota('plus', 10, h.now() + 4 * 3600000);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['a']);

  // 2 minutes later a surges from 20% to 85% (32.5%/min) and switches to b.
  h.advance(2 * minute);
  h.replies.a = quota('plus', 85, resetA);
  h.switcher(async (body) => {
    await body.validateTarget(h.entries[1].payload, h.replies.b);
    body.beforeCommit(h.entries[0].payload);
    h.entries[0].account.active = false;
    h.entries[1].account.active = true;
    return {};
  });
  await h.auto.tick();

  // First active check on b at 10% carries a's 32.5%/min rate: (75-10)/32.5/2 = 1m (instead of 2m/5m).
  h.calls.length = 0;
  h.events.length = 0;
  h.advance(minute);
  await h.auto.tick();
  assert.deepEqual(h.calls, ['b']);
  const sched = h.events.find((e) => e.type === 'schedule' && e.reason === 'usage');
  assert.equal(sched.nextAt, h.now() + minute);
});
