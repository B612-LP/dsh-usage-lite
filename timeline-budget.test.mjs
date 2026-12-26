import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createTimelineBudget, registerTimelineBudget } from './timeline-budget.mjs';

const finish = { type: 'finish', reason: { kind: 'stop' } };
const question = 'Write a Timeline report for 2026-12-26T02:00:00Z to 2026-12-26T02:15:00Z.\nReporting focus:\nFocus on evidence.\nReturn only JSON.\nPrevious summary (for comparison only):\n{"progress":["已准备"]}';
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (id, text) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'offline' }, content: [{ type: 'text', text }] });
const report = (...prefix) => ({ purpose: 'timeline-report', provider: 'mock', model: 'offline', sessionId: 'session-a', messages: [...prefix, user(question)] });
const collect = async iterable => { const chunks = []; for await (const c of iterable) chunks.push(c); return chunks; };
const serialize = ({ system, messages }) => JSON.stringify({ system, messages });

function fixture(t) {
  const sent = [], listeners = new Map();
  let time = 1;
  const ctx = {
    get(name) { assert.equal(name, 'llm'); return runtime; },
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event); },
  };
  const budget = createTimelineBudget(ctx, { now: () => time });
  t.after(() => budget.dispose());
  const runtime = { stream(input) {
    return budget.wrap(input, () => { sent.push(input); return [finish]; });
  } };
  const emit = type => listeners.get('session/event')({ id: 'session-a' }, { type: `plugin:timeline/${type}`, data: { report: { level: 0 } } });
  return { sent, run: input => collect(runtime.stream(input)), start: runtime.stream, emit, budget, advance: ms => { time += ms; } };
}

test('main requests, other side requests, small reports and unknown envelopes pass through by identity', async t => {
  const f = fixture(t);
  const big = report(user('x'.repeat(100000)));
  for (const item of [{ ...big, purpose: undefined }, { ...big, purpose: 'compaction' }, { ...big, tools: [{}] },
    { ...big, messages: [user('x'.repeat(100000))] }, report(user('ok'))]) {
    assert.deepEqual(await f.run(Object.freeze(item)), [finish]);
    assert.equal(f.sent.at(-1), item);
  }
});

test('multi-million-token history becomes a bounded report; prior summary, tasks and recent evidence survive', async t => {
  const f = fixture(t);
  const old = assistant('1', 'already-covered');
  await f.run(report(old));
  f.emit('report');
  const task = { ...assistant('2', ''), content: [
    { type: 'tool-call', id: 'a', name: 'timeline_tasks', arguments: '{"tasks":[{"title":"检查恢复","status":"active"}]}' },
    { type: 'tool-call', id: 'b', name: 'bash', arguments: 'unsafe-shell' },
    { type: 'reasoning', text: 'hidden-reasoning' },
  ] };
  const request = report(user('修复目标'), old, task,
    { role: 'tool', toolCallId: 'a', content: [{ type: 'text', text: 'raw-output' + '文'.repeat(3_500_000) }] },
    { role: 'tool', toolCallId: 'b', isError: true, content: [{ type: 'image', attachment: { name: 'hidden-media' } }] },
    assistant('3', '最新进度'),
  );
  request.system = 'large-system'.repeat(50_000);
  request.maxTokens = 4096;
  request.reasoningEffort = 'high';
  request.messages.at(-2).source.replayState = { response: 'private-replay' };
  Object.freeze(request.messages);
  assert.deepEqual(await f.run(Object.freeze(request)), [finish]);
  const out = f.sent.at(-1), body = serialize(out);
  assert.equal(f.sent.length, 2);
  assert.notEqual(out, request);
  assert.equal(out.maxTokens, 4096);
  assert.equal(out.reasoningEffort, 'high');
  assert.ok(Buffer.byteLength(body) <= 32768);
  for (const s of ['修复目标', '检查恢复', '最新进度', '已准备', 'bash: error']) assert.ok(body.includes(s), s);
  for (const s of ['already-covered', 'raw-output', 'unsafe-shell', 'hidden-media', 'private-replay', 'hidden-reasoning', 'large-system']) assert.ok(!body.includes(s), s);
  assert.equal(request.messages.length, 7);
  assert.equal(out.messages.at(-1).content.at(-1).text, question);
});

test('escaped, multibyte and very long system/rollup/repair envelopes still fit', async t => {
  const f = fixture(t);
  const noise = '\u0000🌍\n"\\'.repeat(40000);
  for (const input of [report(user(noise), assistant('a', noise)),
    { ...report(), system: noise, messages: [user(question + ' Combine these completed child reports:\n' + noise)] },
    { ...report(), system: noise, messages: [user('Repair the draft to meet the format and writing rules. ' + noise)] }]) {
    await f.run(input);
    const result = f.sent.at(-1);
    assert.ok(Buffer.byteLength(serialize(result)) <= 32768);
    assert.ok(result.messages.at(-1).content.every(b => b.text.isWellFormed()));
  }
});

test('only committed successes reset failure backoff; a local cooldown does not prolong itself', async t => {
  const f = fixture(t);
  const input = report(user('a'));
  await f.run(input);
  f.emit('failure');
  await f.run(input);
  f.emit('failure');
  f.advance(60_000);
  const [blocked] = await f.run(input);
  assert.equal(blocked.reason.failure.code, 'TIMELINE_COOLDOWN');
  assert.equal(f.sent.length, 2);
  f.emit('failure');
  await f.run({ ...input, sessionId: 'session-b' });
  await f.run({ ...input, purpose: undefined });
  assert.equal(f.sent.length, 4);
  f.advance(60_000);
  assert.deepEqual(await f.run(input), [finish]);
  f.emit('report');
  f.emit('failure');
  assert.deepEqual(await f.run(input), [finish]);
});

test('cancellation and teardown are propagated before dispatch and in flight', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const input = { ...report(user('q'.repeat(90000))), signal: controller.signal };
  const delayed = f.start(input);
  controller.abort();
  assert.equal((await collect(delayed))[0].reason.kind, 'aborted');
  assert.equal((await f.run(input))[0].reason.kind, 'aborted');
  assert.equal(f.sent.length, 0);
  await f.run({ ...input, signal: undefined });
  assert.equal(f.sent[0].signal.aborted, false);
  f.budget.dispose();
  assert.equal(f.sent[0].signal.aborted, true);
});

// Desktop: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test timeline-budget.test.mjs
const install = process.env.DSH_INSTALL_DIR;
const skip = !install || !existsSync(join(install, '..', 'dsh-llm/lib/index.js')) ? 'Requires installed Desktop Electron' : false;
test('installed Cordis and LlmRuntime: prepared report reaches downstream middleware and adapter once', { skip }, async t => {
  const load = name => import(pathToFileURL(join(install, '..', name, 'lib/index.js')).href);
  const { Context } = await load('cordis');
  const { LlmRuntime, LlmAdapter } = await load('dsh-llm');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(LlmRuntime).await();
  const llm = ctx.get('llm');
  const seen = [], sent = [];
  class Offline extends LlmAdapter {
    async *stream(input) { sent.push(input); yield finish; }
  }
  llm.registerAdapter(['mock'], new Offline());
  ctx.on('llm/stream', (options, next) => { seen.push(options); return next(); });
  const dispose = registerTimelineBudget(ctx);
  const signal = new AbortController().signal;
  const call = await llm.prepareCall({ provider: 'mock', model: 'offline' }, signal);
  const original = Object.freeze({ ...report(user('large'.repeat(100000))), ...call.config, signal });
  assert.deepEqual(await collect(call.stream(original)), [finish]);
  assert.equal(seen.length, 1);
  assert.equal(sent.length, 1);
  assert.notEqual(seen[0], original);
  assert.ok(Buffer.byteLength(serialize(sent[0])) <= 32768);
  assert.equal(sent[0].purpose, 'timeline-report');
  assert.equal(serialize(sent[0]), serialize(seen[0]));
  dispose();
  await collect(llm.stream(original));
  assert.equal(seen[1], original);
});
