import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = (await readFile(new URL('./client.js', import.meta.url), 'utf8'))
  .replace('exports.apply = apply;', 'Object.assign(exports, { QuotaSection, quotaInventory, reserveRows });');
const now = Date.UTC(2026, 4, 1);
const meter = (windowSeconds, usedPercent) => ({ windowSeconds, usedPercent, resetAt: now + 600_000 });
function card(label, five = 21, week = 32, extra = {}) {
  const full = five === 100 || week === 100;
  return {
    id: `openai-codex:${label}`, providerId: 'openai-codex', accountTag: `tag-${label}`,
    account: { label, active: label === 'current', switchable: true }, lastSuccessAt: now - 1000,
    status: 'ok', complete: true, plan: 'plus', allowed: !full, limitReached: full,
    windows: [meter(18000, five), meter(604800, week)], ...extra,
  };
}
const roster = (...cards) => ({ supported: true, mode: 'on', accountIds: cards.map(c => c.id) });

// Only mount the inventory component. Its action components are independently covered by
// the renewal, switch and auto-switch suites. Viewing a sheet must not dispatch requests.
function setup(providers = [], autoSwitch) {
  let client, time = now, state = { data: { providers, autoSwitch }, switching: null, busy: false };
  const effects = [], timers = new Map(), requests = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: () => [state, update => { state = update(state); }],
    useRef: current => ({ current }), useEffect: fn => effects.push(fn),
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
    Date: class extends Date { static now() { return time; } },
    fetch: (...args) => requests.push(args),
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms; }, clearTimeout: id => timers.delete(id),
  });
  return {
    render() { effects.length = 0; return client.QuotaSection(); },
    inventory: (cards, auto) => client.quotaInventory(client.reserveRows(cards, auto, time), auto, time),
    tick(ms) { time += ms; timers.get(ms)(); },
    effects, timers, requests,
  };
}
function nodes(tree, match) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(v => nodes(v, match));
  return [...(match(tree) ? [tree] : []), ...nodes(tree.children, match)];
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'object' ? text(tree.children) : String(tree);
}
const rows = tree => nodes(tree, n => n.props?.['aria-haspopup'] === 'dialog');
const details = tree => nodes(tree, n => n.props?.role === 'listitem');

test('dark surface and backdrop cover every inventory dialog, not just vendor rows', () => {
  const tree = setup([card('current'), { id: 'zai-coding-cn' }, { id: 'minimax-cn' }]).render();
  const dialogs = nodes(tree, n => n.type === 'dialog');
  assert.equal(dialogs.length, 3);
  assert.ok(dialogs.every(n => n.props.className === 'uli-dialog'));
  const styles = text(nodes(tree, n => n.type === 'style'));
  assert.match(styles, /\[data-ds-dark-theme\] \.ul-inventory \.uli-dialog\s*\{[^}]*var\(--ul-surface\)/);
  assert.match(styles, /\[data-ds-dark-theme\] \.ul-inventory \.uli-dialog::backdrop\s*\{[^}]*var\(--ul-mask\)/);
});

test('counts unique participating accounts; current has no early cooldown, weekly exhaustion takes priority', () => {
  const { inventory } = setup();
  const current = card('current', 90), cool = card('warm', 80), weekly = card('week', 100, 100);
  const duplicate = card('alias', 0, 0, { accountTag: current.accountTag });
  const cards = [card('outside'), duplicate, current, cool, cool, weekly];
  const auto = roster(current, cool, duplicate, weekly, weekly);
  const pool = inventory(cards, auto);
  assert.deepEqual({ ...pool.counts }, { ready: 1, cooling: 1, weekly: 1, unknown: 0 });
  assert.equal(pool.items[0].name, 'current');
  assert.equal(pool.items[0].five, 10);
  assert.equal(pool.items.find(i => i.status === 'weekly').week, 0);
  for (const mode of [undefined, { ...auto, mode: 'off' }, roster()]) {
    assert.equal(inventory(cards, mode).items.length, 4);
  }
  const empty = card('current', 0, 0, { accountTag: null, account: { label: 'placeholder', active: false, switchable: false } });
  assert.equal(inventory([empty]).items.length, 0);
});

test('unverified reads, broken credentials, invalid windows and unexplained denials remain unknown', () => {
  const { inventory } = setup();
  const bad = [
    { status: 'stale' }, { status: 'pending' }, { authBlocked: true }, { unauthorized: true },
    { complete: false }, { allowed: null }, { limitReached: true }, { accountTag: null },
    { lastSuccessAt: now + 1 }, { allowed: false, limitReached: true, windows: [{ ...meter(18000, 8), resetAt: now }, meter(604800, 0)] },
    { lastSuccessAt: now - 600_000, windows: [{ windowSeconds: 18000, usedPercent: 90 }, meter(604800, 0)] },
    { windows: [meter(604800, 12)] }, { windows: [meter(18000, null), meter(604800, 0)] },
    { windows: [meter(18000, 12), meter(604800, 0), meter(18000, 0)] },
    { windows: [meter(18000, 12), { ...meter(604800, 0), resetAt: now - 1000 }] },
  ].map((extra, i) => card(`unknown-${i}`, 0, 0, extra));
  const pool = inventory(bad);
  assert.equal(pool.counts.unknown, bad.length);
  assert.equal(pool.items[0].cached, true);
  assert.equal(pool.items[0].five, 100);
  assert.equal(pool.items[1].five, null);
});

test('fresh and cached balances share one green category, independently of standby checks', () => {
  const { inventory } = setup();
  const plus = card('plus', 0, 0, { lastSuccessAt: now - 3 * 3600_000 }), lite = card('lite', 0, 0, { plan: 'prolite', windows: [meter(604800, 0)] });
  const auto = { ...roster(plus, lite), reserve: { [plus.id]: { status: 'unavailable' }, [lite.id]: { status: 'other-plan' } } };
  const pool = inventory([plus, lite], auto);
  assert.deepEqual({ ...pool.counts }, { ready: 2, cooling: 0, weekly: 0, unknown: 0 });
  assert.equal(pool.items.find(item => item.id === plus.id).cached, true);
  assert.equal(pool.items.find(item => item.id === lite.id).cached, false);
  auto.reserve[plus.id] = { status: 'ready', validUntil: now };
  assert.equal(inventory([plus], auto).counts.ready, 1);
  plus.windows[0].resetAt = now;
  assert.equal(inventory([plus], auto).counts.ready, 1);
  delete plus.windows[0].resetAt;
  assert.equal(inventory([plus], auto).counts.ready, 1);
});

test('project only elapsed windows, keeping the other limit and the original observation intact', () => {
  const { inventory } = setup();
  for (const [used, elapsed, status, left] of [
    [[0, 0], [true, true], 'ready', [100, 100]],
    [[85, 16], [true, false], 'ready', [100, 84]],
    [[100, 100], [true, false], 'weekly', [100, 0]],
    [[100, 100], [false, true], 'cooling', [0, 100]],
    [[100, 100], [true, true], 'ready', [100, 100]],
    [[20, 100], [false, true], 'ready', [80, 100]],
  ]) {
    const p = card('reserve', ...used, { lastSuccessAt: now - 700_000 });
    p.windows.forEach((w, i) => { if (elapsed[i]) w.resetAt = now; });
    const original = structuredClone(p);
    const pool = inventory([p]);
    const item = pool.items[0];
    assert.equal(item.status, status);
    assert.deepEqual([item.five, item.week], left);
    assert.equal(pool.expires, elapsed.every(Boolean) ? Infinity : now + 600_000);
    assert.deepEqual(p, original);
  }
  const lite = card('lite', 0, 100, { plan: 'prolite', windows: [{ windowSeconds: 604800, usedPercent: 100, resetAfterSeconds: 1 }] });
  const item = inventory([lite]).items[0];
  assert.deepEqual([item.status, item.five, item.week], ['ready', null, 100]);
});

test('only a matching good observation can bridge a network error; authentication always wins', () => {
  const { inventory } = setup();
  const lastGood = card('offline', 100, 15);
  lastGood.windows[0].resetAt = now;
  const offline = { ...lastGood, status: 'stale', failureKind: 'network', lastGood };
  const item = inventory([offline]).items[0];
  assert.deepEqual([item.status, item.cached, item.five, item.week], ['ready', true, 100, 85]);
  for (const extra of [{ authBlocked: true }, { failureKind: 'auth' }, { lastSuccessAt: now - 5000 }, { lastGood: null }]) {
    assert.equal(inventory([{ ...offline, ...extra }]).counts.unknown, 1);
  }
});

test('crossing the ten-minute freshness boundary changes only the detail badge', () => {
  const spare = card('spare', 10, 10, { lastSuccessAt: now - 599_000 });
  const app = setup([spare], roster(spare));
  app.render();
  const dispose = app.effects.at(-1)();
  app.tick(1000);
  const pool = app.inventory([spare], roster(spare));
  assert.equal(pool.counts.ready, 1);
  assert.equal(pool.items[0].cached, true);
  assert.equal(pool.expires, now + 600_000);
  dispose();
  assert.equal(app.requests.length, 0);
});

test('a live cooldown recovers to a plain percentage without a tooltip, request or leaked timer', () => {
  const current = card('current', 100);
  current.windows[0].resetAt = now + 3000;
  const app = setup([current]);
  assert.match(text(rows(app.render())), /有余量0.*5 小时冷却1/);
  const dispose = app.effects.at(-1)();
  app.tick(3000);
  const overview = rows(app.render());
  assert.match(text(overview), /有余量1.*5 小时冷却0/);
  assert.doesNotMatch(text(overview), /待确认|推算|≈/);
  overview[0].props.onClick({ currentTarget: { nextElementSibling: { showModal() {} }, focus() {} } });
  const sheet = app.render();
  const row = details(sheet)[0];
  assert.equal(text(row), 'current当前100%68%');
  assert.equal(row.props.title, undefined);
  assert.match(row.props['aria-label'], /5 小时剩余 100%，7 天剩余 68%/);
  assert.doesNotMatch(text(sheet), /≈|推算/);
  dispose();
  assert.equal(app.timers.size, 0);
  assert.equal(app.requests.length, 0);
});

test('cached resets in both columns keep the cache badge without symbols or hover text', () => {
  const spare = card('spare', 100, 100, { lastSuccessAt: now - 700_000 });
  for (const window of spare.windows) window.resetAt = now;
  const app = setup([spare]);
  rows(app.render())[0].props.onClick({ currentTarget: { nextElementSibling: { showModal() {} }, focus() {} } });
  const sheet = app.render();
  const [row] = details(sheet);
  assert.equal(text(row), 'spare缓存100%100%');
  assert.equal(nodes(row, n => n.props?.title != null).length, 0);
  assert.doesNotMatch(text(sheet), /≈|推算/);
});

test('pool sheet filters remaining balances, keeps management separate, and handles Escape locally', () => {
  const old = { lastSuccessAt: now - 700_000 };
  const cards = [card('current'), card('spare', 85), card('other', 23, 100, old), card('unseen', 1, 5, { ...old, status: 'stale' })];
  const app = setup(cards, { ...roster(), mode: 'off' });
  const tree = app.render();
  assert.equal(details(tree).length, 0);
  assert.match(text(rows(tree)), /Codex 账号池当前有余量15 小时冷却1周额度耗尽1待确认1/);
  const events = [], manage = { open: true };
  const dialog = {
    open: false, showModal() { events.push('open'); this.open = true; },
    close() { events.push('close'); this.open = false; }, querySelector: () => manage,
  };
  rows(tree)[0].props.onClick({ currentTarget: { nextElementSibling: dialog, focus: () => events.push('focus') } });
  const opened = app.render();
  assert.equal(details(opened).length, 4);
  assert.match(text(details(opened)[0]), /current当前79%68%/);
  assert.equal(rows(tree)[0].props['data-four'], true);
  assert.match(text(details(opened)), /other缓存77%0%unseen缓存99%95%/);
  assert.equal(details(opened).filter(n => n.props['data-cached']).length, 2);
  const management = nodes(opened, n => n.props?.className === 'uli-manage')[0];
  assert.equal(management.type, 'details');
  assert.equal(management.props.open, undefined);
  assert.equal(nodes(management, n => n.type?.name === 'CodexAccountGroup')[0].props.cards.length, 4);
  assert.equal(nodes(management, n => n.type?.name === 'AutoSwitchControls').length, 1);
  nodes(opened, n => n.type === 'button' && text(n) === '5 小时冷却 1')[0].props.onClick();
  assert.equal(text(details(app.render())), 'spare68%');
  const sheet = nodes(opened, n => n.type === 'dialog')[0];
  sheet.props.onKeyDown({ key: 'Escape', currentTarget: dialog, preventDefault: () => events.push('prevent'), stopPropagation: () => events.push('stop') });
  sheet.props.onClose({ currentTarget: dialog });
  assert.deepEqual(events, ['focus', 'open', 'stop', 'prevent', 'close']);
  assert.equal(manage.open, false);
  assert.equal(details(app.render()).length, 0);
  assert.equal(app.requests.length, 0);
});

test('GLM and MiniMax display remaining percentages, exact reported points in details, and no fake balances', () => {
  const glm = { id: 'zai-coding-cn', label: '智谱 GLM Coding Pro', status: 'ok', windows: [
    { label: '5 小时窗口', usedPercent: 12.5, detail: '剩 91 / 104 积分', resetAt: now + 5400_000 },
    { label: '周窗口', usedPercent: 100 },
  ] };
  const mini = { id: 'minimax-cn', label: 'MiniMax M Plan', status: 'ok', windows: [{ label: '周窗口（7 天）', usedPercent: 0 }] };
  const tree = setup([glm, mini]).render();
  assert.deepEqual(rows(tree).map(text), ['GLM Coding Pro5 小时剩余87.5%7 天剩余0%', 'MiniMax M Plan7 天剩余100%']);
  assert.match(text(nodes(tree, n => n.type === 'dialog')[0]), /91 \/ 104 积分.*1\.5 小时后重置/);
  assert.equal(nodes(tree, n => n.type?.name === 'QuotaProviderCard' && n.props.p === glm).length, 1);
  assert.equal(text(rows(setup([{ ...glm, status: 'error' }]).render())), 'GLM Coding Pro查询失败');
  const old = setup([{ ...glm, lastSuccessAt: now - 600_000 }]).render();
  assert.match(text(rows(old)), /GLM Coding Pro缓存5 小时剩余87.5%/);
  assert.match(text(nodes(old, n => n.type === 'dialog')), /缓存额度可能已过期/);
});

test('cooldown uses the actual reset, not quota left or cache expiry, with nearest reset first', () => {
  const later = card('later', 85), soon = card('soon', 100), missing = card('missing', 90);
  later.windows[0].resetAt = now + 9_000_000;
  delete soon.windows[0].resetAt;
  soon.windows[0].resetAfterSeconds = 3601;
  delete missing.windows[0].resetAt;
  const app = setup([later, missing, soon]);
  rows(app.render())[0].props.onClick({ currentTarget: { nextElementSibling: { showModal() {} }, focus() {} } });
  nodes(app.render(), n => n.type === 'button' && text(n) === '5 小时冷却 3')[0].props.onClick();
  const list = details(app.render());
  assert.deepEqual(list.map(text), ['soon68%', 'later68%', 'missing—68%']);
  const bars = nodes(list, n => n.props?.className === 'uli-recovery');
  assert.deepEqual(bars.map(b => b.children[0].children[0].props.style.width), ['80%', '50%']);
  assert.equal(nodes(bars, n => n.type === 'svg').length, 2);
  const dispose = app.effects.at(-1)();
  app.tick(60_000);
  assert.notEqual(nodes(app.render(), n => n.props?.className === 'uli-recovery')[0].children[0].children[0].props.style.width, '80%');
  dispose();
  assert.equal(app.requests.length, 0);
});
