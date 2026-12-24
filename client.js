// ── dsh-usage-lite · Client half ────────────────────────────────────────────
// Web 设置面板里的「用量统计」页。手工编写的浏览器 bundle：
//   * 只 require 平台种子模块（react），不依赖任何需要构建链的包；
//   * 经 ctx.slots 把组件注册进 settings.section 槽位；
//   * 数据来自宿主半边的 GET /usage-lite/stats。
//
// dsh.client 声明见同目录 package.json（inject 等待 slots 服务先于本模块装载）。
window.__ModuleLoader__.load({
	id: "dsh-usage-lite",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const e = React.createElement;

		const STATS_URL = "/usage-lite/stats";
		const RANGES = [
			{ id: "all", label: "全部" },
			{ id: "today", label: "今天" },
			{ id: "7d", label: "近 7 天" },
			{ id: "30d", label: "近 30 天" },
		];
		const AUTO_SWITCH_POLL_MS = 30_000;
		const RENEWAL_POLL_MS = 400;
		const RENEWAL_POLL_LIMIT = 75; // at most 30 seconds of status polling at the nominal cadence

		// ── 纯函数：数字与日期 ────────────────────────────────────────────────
		function formatInt(value) {
			return Math.round(value).toLocaleString("en-US");
		}
		function formatCompact(value) {
			if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
			if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
			if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
			return String(Math.round(value));
		}
		function dayKey(ms) {
			const d = new Date(ms);
			const pad = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
		}
		function rangeStartMs(range) {
			const now = new Date();
			if (range === "today") {
				now.setHours(0, 0, 0, 0);
				return now.getTime();
			}
			const days = range === "7d" ? 7 : range === "30d" ? 30 : 0;
			if (days === 0) return null;
			const start = new Date();
			start.setHours(0, 0, 0, 0);
			return start.getTime() - (days - 1) * 86400000;
		}
		function rate(cacheRead, input) {
			const denom = cacheRead + input;
			return denom > 0 ? cacheRead / denom : null;
		}

		// ── 视图裁剪：从全量响应中切出所选时间窗 ─────────────────────────────
		function sliceByRange(data, range) {
			const startMs = rangeStartMs(range);
			if (startMs === null) {
				return {
					totals: data.totals,
					days: data.days ?? [],
					models: data.models ?? [],
					workspaces: data.workspaces ?? [],
				};
			}
			const startKey = dayKey(startMs);
			const days = (data.days ?? []).filter((d) => d.date >= startKey);
			const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0 };
			const byModel = new Map();
			for (const day of days) {
				totals.input += day.input; totals.output += day.output;
				totals.cacheRead += day.cacheRead; totals.cacheWrite += day.cacheWrite;
				totals.reasoning += day.reasoning; totals.calls += day.calls;
			}
			for (const cell of data.cells ?? []) {
				if (cell.date < startKey) continue;
				const key = `${cell.provider}\u0000${cell.model}`;
				let row = byModel.get(key);
				if (row === void 0) {
					row = { provider: cell.provider, model: cell.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, total: 0 };
					byModel.set(key, row);
				}
				row.input += cell.input; row.output += cell.output;
				row.cacheRead += cell.cacheRead; row.cacheWrite += cell.cacheWrite;
				row.reasoning += cell.reasoning; row.calls += cell.calls;
				row.total += cell.input + cell.output + cell.cacheRead + cell.cacheWrite;
			}
			const models = [...byModel.values()].sort((a, b) => b.total - a.total);
			return { totals, days, models, workspaces: data.workspaces ?? [] };
		}

		// ── 样式（走 dsw 设计变量，带回退值） ────────────────────────────────
		const quotaSurface = {
			borderRadius: 10,
			background: "var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1))",
			border: "1px solid var(--dsw-alias-border-subtle, var(--dsw-alias-border-l2))",
		};
		const css = {
			wrap: {
				containerType: "inline-size", width: "100%", minWidth: 0, overflowWrap: "anywhere",
				display: "flex", flexDirection: "column", gap: 18, fontSize: 13, color: "var(--dsw-alias-label-primary, inherit)", lineHeight: 1.5,
			},
			headRow: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
			title: { fontSize: 15, fontWeight: 600, margin: 0 },
			muted: { color: "var(--dsw-alias-label-secondary, #888)", fontSize: 12 },
			button: {
				border: "1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.35))",
				background: "var(--dsw-alias-interactive-bg, transparent)",
				color: "inherit", borderRadius: 8, padding: "4px 12px", cursor: "pointer", fontSize: 12,
			},
			rangeRow: { display: "flex", gap: 6, flexWrap: "wrap" },
			rangeBtn: (active) => ({
				// 文字永远继承正文色（深浅主题都可读）；选中态用半透明底+加粗区分，
				// 不用「品牌色底 + 白字」——暗色主题品牌变量偏浅，会白字白底隐身。
				border: "1px solid " + (active ? "var(--dsw-alias-border-strong, rgba(127,127,127,.65))" : "var(--dsw-alias-border-subtle, rgba(127,127,127,.35))"),
				background: active ? "var(--dsw-alias-interactive-bg-active, rgba(127,127,127,.28))" : "var(--dsw-alias-interactive-bg, rgba(127,127,127,.10))",
				color: "inherit",
				fontWeight: active ? 600 : 400,
				borderRadius: 999, padding: "3px 12px", cursor: "pointer", fontSize: 12,
			}),
			card: { ...quotaSurface, minWidth: 0, padding: "10px 12px" },
			cardLabel: { fontSize: 12, color: "var(--dsw-alias-label-secondary, #888)", marginBottom: 2 },
			cardValue: { fontSize: 18, fontWeight: 600, fontVariantNumeric: "tabular-nums" },
			chart: { display: "flex", alignItems: "flex-end", gap: 2, height: 96, padding: "6px 2px 0", borderRadius: 10, background: "var(--dsw-alias-bg-layer-3, rgba(127,127,127,.08))" },
			bar: (ratio, has) => ({
				flex: "1 1 0", minWidth: 0, height: has ? `${Math.max(3, Math.round(ratio * 100))}%` : "2px",
				background: has ? "var(--dsw-alias-brand-primary, #4b7bec)" : "var(--dsw-alias-border-subtle, rgba(127,127,127,.25))",
				borderRadius: 2,
			}),
			sectionTitle: { fontSize: 13, fontWeight: 600, margin: "4px 0 6px" },
			error: { color: "var(--dsw-alias-state-error-primary)", fontSize: 12 },
			quotaGrid: { display: "flex", gap: 10, flexWrap: "wrap" },
			providerCard: { ...quotaSurface, flex: "1 1 100%", minWidth: 0, padding: "14px 16px" },
			providerName: { fontWeight: 650, fontSize: 15 },
			buttonDisabled: { opacity: 0.6, cursor: "default" },
		};

		// Size to the settings pane, not the viewport. Names share the remaining space and can wrap.
		const statsStyles = `
			.ul-stats-cards { display: grid; gap: 10px; grid-template-columns: repeat(4, minmax(0, 1fr)); }
			.ul-stats-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
			.ul-stats-table tr { border-bottom: 1px solid var(--dsw-alias-border-l1); }
			.ul-stats-table th, .ul-stats-table td { padding: 6px 4px; text-align: right; white-space: normal; overflow-wrap: anywhere; }
			.ul-stats-table th { color: var(--dsw-alias-label-secondary); font-weight: 500; }
			.ul-stats-table th:not(:first-child) { width: 6.5em; }
			.ul-stats-table th:last-child { width: 8em; }
			.ul-stats-table :is(th, td):first-child { text-align: left; padding-left: 0; }
			.ul-stats-table :is(th, td):last-child { padding-right: 0; }
			.ul-stats-table td:last-child { font-weight: 600; }
			.ul-stats-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; }
			.ul-stats-name small, .ul-stats-label { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary); }
			.ul-stats-label { display: none; }
			@container (max-width: 529px) {
				.ul-stats-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
			}
			@container (max-width: 489px) {
				.ul-stats-table, .ul-stats-table tbody { display: block; }
				.ul-stats-table thead { display: none; }
				.ul-stats-table tr { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; padding: 8px 0; }
				.ul-stats-table td { padding: 0; text-align: left; }
				.ul-stats-table td:first-child { grid-column: 1 / -1; font-weight: 500; }
				.ul-stats-label { display: block; }
			}
			@container (max-width: 329px) {
				.ul-stats-table tr { grid-template-columns: repeat(2, minmax(0, 1fr)); }
			}
			@container (max-width: 249px) {
				.ul-stats-cards { grid-template-columns: minmax(0, 1fr); }
			}
		`;

		const quotaStyles = `
			.ul-quota {
				--muted: var(--dsw-alias-label-secondary); --line: var(--dsw-alias-border-l1);
				--wash: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
				font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; container-type: inline-size;
			}
			.ul-quota :is(.uq-head, .uq-tools, .uq-title, .uq-owner, .uq-data, .uq-actions) {
				display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px;
			}
			.ul-quota .uq-head, .ul-quota .uq-data { justify-content: space-between; }
			.ul-quota .uq-tools { color: var(--muted); margin-left: auto; font-size: 11px; }
			.ul-quota .uq-plan { font-size: 11px; font-weight: 500; padding: 1px 7px; border-radius: 5px; background: var(--wash); }
			.ul-quota .uq-action, .ul-quota .uq-extra summary {
				display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 12px; color: inherit;
				border: 0; cursor: pointer; border-radius: 6px; padding: 4px 8px; background: transparent;
			}
			.ul-quota .uq-refresh { color: var(--dsw-alias-label-primary); background: var(--wash); }
			.ul-quota .uq-action:enabled:hover, .ul-quota .uq-extra summary:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
			.ul-quota .uq-action:disabled { opacity: .55; cursor: default; }
			.ul-quota .uq-extra { color: var(--muted); }
			.ul-quota .uq-extra summary { list-style: none; margin-left: -7px; padding-inline: 7px; gap: 8px; color: var(--dsw-alias-label-primary); }
			.ul-quota .uq-extra summary::after { content: ''; width: 5px; height: 5px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-1px) rotate(45deg); }
			.ul-quota .uq-extra[open] summary::after { transform: translateY(1px) rotate(225deg); }
			.ul-quota .uq-extra[open] { width: 100%; }
			.ul-quota .uq-actions { padding: 8px; background: var(--wash); border-radius: 8px; }
			.ul-quota .uq-actions button { color: var(--dsw-alias-label-primary); }
			.ul-quota .uq-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 26px; margin-top: 12px; }
			.ul-quota .uq-pair > :only-child { grid-column: 1 / -1; }
			.ul-quota .uq-owner { flex-wrap: nowrap; min-width: 0; margin-top: 5px; color: var(--muted); }
			.ul-quota .uq-owner div { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 500; color: var(--dsw-alias-label-primary); }
			.ul-quota .uq-owner span { flex: none; }
			.ul-quota .uq-data { font-weight: 500; align-items: baseline; }
			.ul-quota .uq-data strong { font-weight: 600; font-size: 19px; letter-spacing: -.03em; line-height: 1.25; }
			.ul-quota .uq-track { overflow: hidden; height: 6px; margin: 7px 0; background: var(--dsw-alias-border-l1); border-radius: 6px; }
			.ul-quota .uq-track i { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); }
			.ul-quota [data-level=high] i { background: var(--dsw-alias-state-warn-primary); }
			.ul-quota [data-level=full] i { background: var(--dsw-alias-state-error-primary); }
			.ul-quota .uq-caption { color: var(--muted); font-size: 11px; }
			.ul-quota .uq-network {
				margin-bottom: 10px; padding: 6px 9px; border-radius: 6px;
				background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
				border-inline-start: 3px solid var(--dsw-alias-state-warn-primary);
			}
			.ul-quota [data-cached=true] :is(.ur-value, .uq-data) { color: var(--muted); }
			.ul-quota [data-cached=true] .uq-track i { background: var(--muted); }
			.ul-quota .ur-name small { flex: none; color: var(--muted); font-weight: 400; }
			/* Reserve the collapsed desktop cards, then let narrow or additional meters grow naturally. */
			.ul-preview .ul-quota { box-sizing: border-box; min-height: 146px; }
			.ul-preview .ul-quota[data-codex=true] { min-height: 246.5px; }
			@container (max-width: 440px) {
				.ul-preview .ul-quota { min-height: 236px; }
				.ul-preview .ul-quota[data-codex=true] { min-height: 319px; }
			}
			@container (max-width: 405px) {
				.ul-quota .uq-pair { grid-template-columns: minmax(0, 1fr); }
				.ul-quota .uq-tools { margin-left: 0; }
			}
		`;

		const reserveStyles = `
			.ul-reserve {
				--muted: var(--dsw-alias-label-secondary); --line: var(--dsw-alias-border-l1);
				--wash: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
				container-type: inline-size; min-width: 0;
				font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
			}
			.ul-reserve .ur-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding-bottom: 6px; }
			.ul-reserve .ur-detail-cell .ur-detail { padding-top: 10px; }
			.ul-reserve .ur-toggle, .ul-reserve .ur-name {
				font: inherit; color: inherit; background: transparent; border: 0; cursor: pointer; text-align: left; padding: 0;
			}
			.ul-reserve .ur-toggle { display: flex; align-items: center; gap: 8px; border: 0; padding: 4px 7px; border-radius: 6px; margin-left: auto; }
			.ul-reserve .ur-toggle::after, .ul-reserve .ur-name::before {
				content: ''; flex: none; width: 5px; height: 5px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-1px) rotate(45deg);
			}
			.ul-reserve .ur-toggle[aria-expanded=true]::after { transform: translateY(1px) rotate(225deg); }
			.ul-reserve .ur-name { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 0 8px 2px; }
			.ul-reserve .ur-name::before { color: var(--muted); transform: rotate(-45deg); }
			.ul-reserve .ur-name[aria-expanded=true]::before { transform: translateY(-1px) rotate(45deg); }
			.ul-reserve .ur-name span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
			.ul-reserve .ur-name::after { content: ''; position: absolute; inset: 0; }
			.ul-reserve .ur-toggle:enabled:hover, .ul-reserve .ur-row:hover, .ul-reserve .ur-row:focus-within, .ul-reserve .ur-open { background: var(--wash); }
			.ul-reserve .ur-toggle:disabled, .ul-reserve .ur-name:disabled { cursor: default; opacity: .6; }
			.ul-reserve table { table-layout: fixed; width: 100%; border-collapse: collapse; font: inherit; }
			.ul-reserve .ur-row { position: relative; border-top: 1px solid var(--line); }
			.ul-reserve th, .ul-reserve td { text-align: right; padding: 0; }
			.ul-reserve th { color: var(--muted); font-weight: 400; padding-block: 8px; white-space: nowrap; }
			.ul-reserve th:first-child, .ul-reserve td:first-child { text-align: left; }
			.ul-reserve .ur-window { width: 20%; }
			.ul-reserve .ur-status { width: 74px; color: var(--muted); }
			.ul-reserve [data-status=standby] .ur-status { color: var(--dsw-alias-state-success-primary); }
			.ul-reserve :is([data-status=cooling], [data-status=weekly]) .ur-status { color: var(--dsw-alias-state-warn-primary); }
			.ul-reserve [data-status=cooling] td:nth-child(2) i::before { background: var(--dsw-alias-state-warn-primary); }
			.ul-reserve [data-status=current] { font-weight: 600; }
			.ul-reserve [data-status=current] .ur-status { color: inherit; }
			.ul-reserve .ur-value { display: inline-flex; gap: 6px; align-items: center; justify-content: flex-end; }
			.ul-reserve .ur-value span { min-width: 4ch; }
			.ul-reserve .ur-value i { display: block; width: 36px; height: 4px; border-radius: 4px; overflow: hidden; background: var(--dsw-alias-border-l2); }
			.ul-reserve .ur-value i::before { content: ''; display: block; height: 100%; width: var(--pct); background: var(--muted); border-radius: inherit; }
			.ul-reserve .ur-detail-cell { padding: 2px 10px 12px; background: var(--wash); }
			@container (max-width: 475px) {
				.ul-reserve .ur-value i { display: none; }
				.ul-reserve .ur-window { width: 67px; }
				.ul-reserve .ur-status { width: 62px; }
			}
			@container (max-width: 390px) {
				.ul-reserve table { font-size: 11px; }
				.ul-reserve .ur-window { width: 60px; }
				.ul-reserve .ur-window + .ur-window { width: 54px; }
				.ul-reserve .ur-status { width: 52px; }
			}
			@container (max-width: 230px) {
				.ul-reserve th { white-space: normal; }
				.ul-reserve .ur-window, .ul-reserve .ur-window + .ur-window, .ul-reserve .ur-status { width: 22%; }
				.ul-reserve .ur-value { display: inline; }
				.ul-reserve .ur-name span { white-space: normal; }
			}
		`;

		// Scoped to this settings section. The panel width, not the window width, determines the layout.
		const autoStyles = `
			.ul-auto {
				--muted: var(--dsw-alias-label-secondary);
				--line: var(--dsw-alias-border-l1);
				--wash: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
				container-type: inline-size; margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--line); overflow-wrap: anywhere; font-size: 12px;
			}
			.ul-auto .ua-head, .ul-auto .ua-actions, .ul-auto .ua-title, .ul-auto .ua-meta, .ul-auto .ua-foot {
				display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px;
			}
			.ul-auto .ua-head, .ul-auto .ua-foot { justify-content: space-between; gap: 4px 8px; }
			.ul-auto .ua-actions { gap: 4px; margin-left: auto; }
			.ul-auto .ua-summary { flex: 1 1 225px; min-width: 0; }
			.ul-auto .ua-state { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); }
			.ul-auto .ua-state::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
			.ul-auto .ua-state[data-mode=on]::before { background: var(--dsw-alias-state-success-primary); }
			.ul-auto .ua-state[data-mode=paused]::before, .ul-auto .ua-state[data-mode=unavailable]::before { background: var(--dsw-alias-state-warn-primary); }
			.ul-auto .ua-meta { color: var(--muted); font-variant-numeric: tabular-nums; gap: 2px 12px; margin-top: 4px; }
			.ul-auto .ua-notice { margin-top: 6px; color: var(--dsw-alias-state-warn-primary); }
			.ul-auto .ua-issues { margin-top: 4px; max-height: min(160px, 30vh); overflow: auto; }
			.ul-auto .ua-issue { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 8px; min-height: 24px; padding-block: 3px; }
			.ul-auto .ua-issue .ua-reason { flex: 1 1 200px; }
			.ul-auto .ua-issue + .ua-issue { border-top: 1px solid var(--line); }
			.ul-auto .ua-reason { grid-column: 2 / -1; color: var(--dsw-alias-state-warn-primary); }
			.ul-auto .ua-reason[data-tone=auth] { color: var(--dsw-alias-state-error-primary); }
			.ul-auto .ua-reason[data-tone=renewing] { color: var(--dsw-alias-brand-primary); }
			.ul-auto .ua-reason[data-tone=standby] { color: var(--dsw-alias-state-success-primary); }
			.ul-auto .ua-reason[data-tone=muted] { color: var(--muted); }
			.ul-auto button {
				display: inline-flex; align-items: center; justify-content: center; gap: 8px; color: inherit; font: inherit;
				cursor: pointer; border: 0; padding: 4px 7px; background: transparent; border-radius: 6px;
			}
			.ul-auto button[aria-expanded]::after {
				content: ''; width: 5px; height: 5px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-1px) rotate(45deg);
			}
			.ul-auto button[aria-expanded=true]::after { transform: translateY(1px) rotate(225deg); }
			.ul-auto button.ua-quiet { color: var(--muted); border-color: transparent; padding-inline: 6px; margin-inline-start: -6px; }
			.ul-auto button.ua-save:enabled { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); border-color: transparent; }
			.ul-auto button:not(.ua-save):enabled:hover, .ul-auto .ua-row:hover { background: var(--wash); }
			.ul-auto button:disabled { opacity: .55; cursor: default; }
			.ul-auto .ua-editor { margin-top: 11px; border-top: 1px solid var(--line); padding-top: 10px; }
			.ul-auto fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
			.ul-auto legend { padding: 0; margin-bottom: 5px; color: var(--muted); }
			.ul-auto .ua-list { margin-inline: -6px; max-height: min(320px, 40vh); overflow-y: auto; }
			.ul-auto .ua-row {
				display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(88px, 24%) 58px;
				align-items: center; gap: 0 10px; padding: 7px 6px; border-radius: 6px; cursor: pointer;
			}
			.ul-auto .ua-row input { margin: 0; width: 14px; height: 14px; accent-color: var(--dsw-alias-label-primary); }
			.ul-auto .ua-snapshot, .ul-auto .ua-plan, .ul-auto details { color: var(--muted); }
			.ul-auto .ua-plan { text-align: right; }
			.ul-auto .ua-current { display: inline-block; margin-left: 8px; font-size: 11px; font-weight: 500; color: var(--dsw-alias-state-success-primary); }
			.ul-auto details { padding-top: 8px; }
			.ul-auto summary { cursor: pointer; width: fit-content; }
			.ul-auto summary:hover { color: var(--dsw-alias-label-primary); }
			.ul-auto ul { padding-inline-start: 18px; margin: 6px 0 0; display: grid; gap: 4px; }
			.ul-auto .ua-foot { margin-top: 10px; border-top: 1px solid var(--line); padding-top: 10px; }
			.ul-auto .ua-foot .ua-save { margin-inline-start: auto; }
			@container (max-width: 390px) {
				.ul-auto .ua-row { grid-template-columns: auto minmax(0, 1fr) 54px; }
				.ul-auto .ua-snapshot { grid-area: 2 / 2; font-size: 11px; }
				.ul-auto .ua-plan { grid-area: 1 / 3; }
			}
		`;

		// ── 组件 ─────────────────────────────────────────────────────────────
		function usageDetails({ input = 0, cacheRead = 0, cacheWrite = 0, output = 0, reasoning = 0 }) {
			return `未缓存输入 ${formatInt(input)} · 缓存读 ${formatInt(cacheRead)} · 缓存写 ${formatInt(cacheWrite)} · 输出 ${formatInt(output)}`
				+ (reasoning > 0 ? `（含推理 ${formatInt(reasoning)}）` : "");
		}

		function SummaryCard(label, value, title) {
			return e("div", { key: label, style: css.card, title },
				e("div", { style: css.cardLabel }, label),
				e("div", { style: css.cardValue }, value));
		}

		function SummaryCards({ totals }) {
			const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = totals;
			const grand = input + output + cacheRead + cacheWrite;
			const hit = rate(cacheRead, input);
			return e("div", { className: "ul-stats-cards" },
				SummaryCard("合计（含缓存）", formatCompact(grand), `合计 ${formatInt(grand)}\n${usageDetails(totals)}`),
				SummaryCard("未缓存输入", formatCompact(input), formatInt(input)),
				SummaryCard("输出", formatCompact(output), formatInt(output)),
				SummaryCard("缓存命中率", hit === null ? "—" : `${(hit * 100).toFixed(1)}%`, `缓存读 ${formatInt(cacheRead)} · 缓存写 ${formatInt(cacheWrite)}`));
		}

		function UsageTable({ rows, byModel }) {
			if (!rows.length) return byModel ? e("div", { style: css.muted }, "所选时间范围内没有模型调用记录。") : null;
			const headers = [byModel ? "模型" : "工作区", byModel ? "调用" : "会话", "未缓存输入", "输出", "合计（含缓存）"];
			const metric = (index, value, title) => e("td", { title }, e("span", { className: "ul-stats-label" }, headers[index]), value);
			return e("table", { className: "ul-stats-table", "aria-label": `按${headers[0]}统计用量` },
				e("thead", null, e("tr", null, headers.map((label) => e("th", { key: label, scope: "col" }, label)))),
				e("tbody", null, rows.slice(0, 40).map((row, i) => {
					const count = byModel ? row.calls : row.sessions;
					const name = byModel ? row.model : row.label;
					return e("tr", { key: `${name}\u0000${i}` },
						e("td", { title: byModel ? `${row.provider} / ${name}` : row.cwd },
							e("div", { className: "ul-stats-name" }, e("span", null, name), byModel ? e("small", null, row.provider) : null)),
						metric(1, count >= 1e6 ? formatCompact(count) : formatInt(count), formatInt(count)),
						metric(2, formatCompact(row.input), formatInt(row.input)),
						metric(3, formatCompact(row.output), formatInt(row.output)),
						metric(4, formatCompact(row.total), `合计 ${formatInt(row.total)}\n${usageDetails(row)}`));
				})));
		}

		function DailyChart({ days }) {
			const window = days.slice(-30);
			if (window.length === 0) return null;
			const max = Math.max(0, ...window.map((d) => d.total));
			return e("div", { style: css.chart },
				window.map((d) => e("div", {
					key: d.date,
					title: `${d.date} · 合计 ${formatInt(d.total)}\n${usageDetails(d)}`,
					style: css.bar(max > 0 ? d.total / max : 0, d.total > 0),
				})));
		}

		// ── 订阅额度（手动查询，展示宿主缓存的快照） ──────────────────────────
		function humanizeReset(seconds, resetAt) {
			let s = resetAt != null ? Math.round((resetAt - Date.now()) / 1000) : seconds;
			if (s == null || !(s > 0)) return null;
			let rel;
			if (s >= 86400) rel = `${(s / 86400).toFixed(s >= 10 * 86400 ? 0 : 1)} 天后重置`;
			else if (s >= 3600) rel = `${(s / 3600).toFixed(s >= 10 * 3600 ? 0 : 1)} 小时后重置`;
			else rel = `${Math.max(1, Math.round(s / 60))} 分钟后重置`;
			if (resetAt == null) return rel;
			const d = new Date(resetAt);
			const p2 = (n) => String(n).padStart(2, "0");
			const hhmm = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
			const abs = d.getFullYear() === new Date().getFullYear() ? hhmm : `${d.getFullYear()}-${hhmm}`;
			return `${rel} · ${abs}`;
		}

		// 权益截止与额度窗口重置是两个不同的时间；始终按浏览器本地时区展示。
		function formatLocalDateTime(value) {
			const d = new Date(value);
			if (!Number.isFinite(d.getTime())) return null;
			const p2 = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
		}

		function subscriptionText(subscription) {
			const status = subscription?.status;
			if (status === "pending" || subscription == null) return "权益有效至：尚未查询";
			if (status === "error") return "权益有效至：查询失败";
			if (status !== "ok" && status !== "stale") return "权益有效至：未知";
			const date = typeof subscription.activeUntil === "string" && subscription.activeUntil
				? formatLocalDateTime(subscription.activeUntil) : null;
			const cachedAt = Number.isFinite(subscription.lastSuccessAt) ? formatLocalDateTime(subscription.lastSuccessAt) : null;
			const staleWarning = subscription.reason === "unavailable" ? "本次未返回到期时间，旧数据可能过期" : subscription.reason === "error" ? "本次查询失败，旧数据可能过期" : "数据可能过期";
			const staleNote = status === "stale" ? ` · ${staleWarning}，${cachedAt ? `上次查询于 ${cachedAt}` : "上次查询时间未知"}` : "";
			return `权益有效至：${date ? `${date}（本地时间）` : "未知"}${staleNote}`;
		}

		function QuotaWindow({ w }) {
			const pct = Number.isFinite(w.usedPercent) ? Math.max(0, Math.min(100, w.usedPercent)) : null;
			const label = ({ "5 小时窗口": "5 小时", "周窗口（7 天）": "7 天", "周窗口": "7 天" })[w.label] ?? w.label;
			const reset = humanizeReset(w.resetAfterSeconds ?? null, w.resetAt ?? null);
			return e("div", { "data-level": pct === 100 ? "full" : pct >= 80 ? "high" : "normal" },
				e("div", { className: "uq-data" }, e("span", null, `${label}已用`), e("strong", null, pct === null ? "—" : `${pct}%`)),
				e("div", { className: "uq-track", "aria-hidden": true }, e("i", { style: { width: `${pct ?? 0}%` } })),
				w.detail ? e("div", null, w.detail) : null,
				reset || w.resetAt != null ? e("div", { className: "uq-caption" }, reset ?? "已到重置时间，请刷新额度") : null);
		}

		// Keep the stable snapshot name visible even when multiple accounts share a display name.
		function accountName(account) {
			if (!account) return "无法确认的账号";
			return account.displayName && account.displayName !== account.label
				? `${account.displayName}（快照：${account.label}）` : account.label;
		}

		function cacheTime(at) {
			if (!Number.isFinite(at) || at <= 0) return "时间未知";
			const text = formatLocalDateTime(at);
			if (!text) return "时间未知";
			return dayKey(at) === dayKey(Date.now()) ? text.slice(11) : text;
		}

		function QuotaProviderCard({ p, onSwitch, switching = null, disabled = false, canSwitch = true, embedded = false,
			switchError = null, onQuery, querying, queryDisabled, onRenew, manage }) {
			const account = p.account;
			const windows = p.windows ?? [];
			const stale = p.status === "stale";
			const codex = p.providerId === "openai-codex";
			const transient = codex && ["network", "timeout", "server", "rate_limit"].includes(p.failureKind);
			const lastSuccess = p.lastSuccessAt ?? p.staleAt;
			const failedAt = codex && Number.isFinite(p.lastFailureAt) ? `最近失败于 ${new Date(p.lastFailureAt).toLocaleString("zh-CN", { hour12: false })} · ` : "";
			// Preserve the current account's existing renewal instructions when no repair is in progress.
			const auth = codex && (!account?.active || p.authRecovery) && authIssue(p);
			const failure = auth?.message || p.error || ({ network: "网络请求失败", timeout: "请求超时", server: "服务暂不可用",
				rate_limit: "请求受限", blocked: "访问受阻", auth: "登录认证失败" })[p.failureKind] || "查询失败。";
			const name = codex ? accountName(account) : p.label ?? p.id;
			const plan = ({ plus: "Plus", prolite: "Pro Lite", pro: "Pro" })[p.plan] ?? p.plan;
			const action = (label, handler, blocked, busy, refresh = false) => handler ? e("button", {
				type: "button", disabled: blocked, onClick: handler, "aria-label": `${label} ${name}`,
				className: refresh ? "uq-action uq-refresh" : "uq-action", "aria-busy": !!busy,
			}, ...(refresh ? [e("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				e("path", { d: "M21 4v6h-6 M3 20v-6h6 M21 10a9 9 0 0 0-16-3 M3 14a9 9 0 0 0 16 3" }))] : []), busy ? "查询中…" : label) : null;
			return e("div", embedded ? { className: "ur-detail" } : { className: "ul-quota", style: css.providerCard },
				e("div", { className: "uq-head" },
					e("div", { className: "uq-title" },
						e("span", { style: css.providerName }, codex ? "Codex" : name),
						plan ? e("span", { className: "uq-plan" }, plan) : null),
					e("div", { className: "uq-tools" },
						p.status === "ok" ? e("span", null, `额度缓存 · ${cacheTime(p.lastSuccessAt)}`) : null,
						action("刷新额度", onQuery && (() => onQuery("quota")), queryDisabled, querying === "quota", true))),
				account ? e("div", { className: "uq-owner", title: name },
					e("span", null, account.active ? "当前" : "账号"), e("div", null, name)) : null,
				switchError ? e("div", { role: "alert", style: { ...css.error, marginTop: 6, overflowWrap: "anywhere" } },
					`切换到 ${accountName(account)}：${switchError}`) : null,
				awaitingNetwork(p) ? (stale ? null : e("div", { style: css.muted }, "额度待更新"))
					: auth || stale || p.status === "error" ? e("div", { style: { ...((auth ? autoRepairing(p) : transient) ? css.muted : css.error), marginTop: 6 } }, `${failedAt}${failure}`) : null,
				stale && Number.isFinite(lastSuccess) ? e("div", { style: { ...css.muted, marginTop: 6 } },
					`上次成功于 ${new Date(lastSuccess).toLocaleString("zh-CN", { hour12: false })} · 缓存数据`) : null,
				p.status === "ok" || stale
					? [
						windows.length ? e("div", { className: "uq-pair", key: "windows", "data-cached": codex && stale }, windows.map((w, i) => e(QuotaWindow, { key: `${p.id}\u0000${i}`, w }))) : null,
						p.note ? e("div", { style: { ...css.muted, marginTop: 6 } }, p.note) : null,
						p.status === "ok" && windows.length === 0 && !p.note ? e("div", { style: { ...css.muted, marginTop: 6 } }, "接口没有返回窗口额度。") : null,
					]
					: null,
				p.status === "pending" ? e("div", { style: { ...css.muted, marginTop: 6 } }, "尚未查询。") : null,
				p.status === "unconfigured" ? e("div", { style: { ...css.muted, marginTop: 6 } }, p.error ?? "未找到该 provider 的凭据。") : null,
				codex ? e("div", { className: "uq-head", style: { marginTop: 10 } },
					e("details", { className: "uq-extra" },
						e("summary", null, onRenew ? "权益与续期" : "订阅权益"),
						e("div", { className: "uq-actions" },
							e("span", { title: `权益缓存：${cacheTime(p.subscription?.lastSuccessAt)}` }, subscriptionText(p.subscription)),
							action("查询权益", onQuery && (() => onQuery("subscription")), queryDisabled, querying === "subscription"),
							action("续期当前账号", onRenew, disabled))),
					manage,
					canSwitch !== false && account?.switchable === true && !account.active
						? e("button", { type: "button", style: css.button, disabled, "aria-label": `切换使用 ${name}`,
							onClick: () => { void onSwitch?.(p); } }, switching === p.id ? "切换中…" : "切换使用") : null) : null);
		}

		function activeCodex(data) {
			return data?.providers?.find((p) => p.providerId === "openai-codex" && p.account?.active === true);
		}

		const reserveLabels = {
			current: "当前", standby: "热备", ready: "候选", cooling: "冷却中", weekly: "周耗尽",
			unavailable: "待确认", outside: "未参与", "other-plan": "非 Plus", unknown: "—",
		};

		function reserveRows(cards, auto, now) {
			const names = cards.map((p) => p.account?.displayName || p.account?.label);
			const standby = auto?.standby;
			const ready = auto?.supported && auto.mode === "on" && Number.isFinite(standby?.checkedAt)
				&& standby.checkedAt > 0 && standby.checkedAt <= now && Number.isFinite(standby.validUntil) && standby.validUntil > now;
			return cards.map((p, i) => {
				const sample = auto?.reserve?.[p.id];
				const status = p.account?.active ? "current" : !auto ? "unknown"
					: !auto.accountIds.includes(p.id) ? "outside"
					: authIssue(p) ? "unavailable"
					: ready && standby.id === p.id ? "standby"
					: !["cooling", "weekly", "ready", "other-plan"].includes(sample?.status) || sample.validUntil <= now ? "unavailable" : sample.status;
				const name = names[i] && names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : accountName(p.account);
				const rank = { current: 0, standby: 1, ready: 2, cooling: 3, outside: 5 }[status] ?? 4;
				const resetAt = status === "cooling" && Number.isFinite(sample.resetAt) ? sample.resetAt : Infinity;
				return { p, name, rank, status, resetAt };
			}).sort((a, b) => a.rank - b.rank || a.resetAt - b.resetAt);
		}

		function reserveReason({ p, status, resetAt }) {
			if (status === "weekly") return "7 天额度已用尽，重置后重新校验。";
			if (status !== "cooling") return null;
			const used = p.windows?.find((w) => w.windowSeconds === 18000)?.usedPercent;
			const reason = Number.isFinite(used) ? `5 小时已用 ${used}% ≥ 80%` : "5 小时额度冷却中";
			const until = Number.isFinite(resetAt) ? ` · ${cacheTime(resetAt)} 重置` : "";
			return `${reason}${until}，重新校验前不参与自动接力。`;
		}

		function hasCachedQuota(p) {
			const at = p.lastSuccessAt ?? p.staleAt;
			return p.status === "stale" && Number.isFinite(at) && at > 0;
		}

		function reserveWindow(p, seconds) {
			const used = p.windows?.find((w) => w?.windowSeconds === seconds)?.usedPercent;
			if ((p.status !== "ok" && !hasCachedQuota(p)) || !Number.isFinite(used) || used < 0 || used > 100) return "—";
			const pct = `${used}%`;
			return e("span", { className: "ur-value" }, e("i", { "aria-hidden": true, style: { "--pct": pct } }), e("span", null, pct));
		}

		// One comparison table replaces the active card. Only a selected row mounts its full details.
		function CodexAccountGroup({ cards, rows, switching = null, switchError = null, switchErrorTarget = null,
			disabled = false, canSwitch = true, auto, renderCard, queryAll, queryDisabled, queryingAll }) {
			const [expanded, setExpanded] = React.useState(false);
			const [detailId, setDetailId] = React.useState(null);
			const wasSwitching = React.useRef(false);
			React.useEffect(() => {
				if (switching !== null) wasSwitching.current = true;
				else if (wasSwitching.current) {
					wasSwitching.current = false;
					if (!switchError) { setExpanded(false); setDetailId(null); }
				}
			}, [switching, switchError]);
			const manualHint = canSwitch && cards.some((p) => p.account?.switchable && !p.account.active)
				? e("div", { style: css.muted }, "手动切换需确认，影响所有 GPT 会话的新请求。",
					auto?.mode === "on" ? "仅限已参与且额度可用的账号。" : null) : null;
			if (cards.length <= 1) return e("div", null, manualHint, cards.map((p) => renderCard(p, true)));
			const manage = e("button", { type: "button", className: "ur-toggle", disabled, "aria-expanded": expanded,
				onClick: () => { setExpanded((prev) => !prev); setDetailId(null); },
			}, expanded ? "收起明细" : `管理账号 · ${rows.length}`);
			const shownId = expanded ? detailId : rows[0].p.id;
			const hiddenErrorTarget = switchError && shownId !== switchErrorTarget ? cards.find((p) => p.id === switchErrorTarget) : null;
			return e("div", { className: "ul-reserve", "data-codex-group": expanded ? "expanded" : "collapsed" },
				e("style", null, reserveStyles),
				expanded ? e("div", { className: "ur-head" },
					e("span", { style: css.providerName }, "Codex"),
					e("span", { style: css.muted }, "额度缓存"),
					e("button", { type: "button", disabled: queryDisabled, onClick: queryAll,
						className: "uq-action uq-refresh",
					}, queryingAll ? "查询中…" : "刷新全部 Codex 额度"), manage) : null,
				expanded && auto?.mode === "on" ? e("div", { className: "uq-caption" }, "备用账号 5 小时已用 ≥ 80% 时冷却，重置后重新校验。") : null,
				hiddenErrorTarget ? e("div", { role: "alert", style: css.error },
					`切换到 ${accountName(hiddenErrorTarget.account)}：${switchError}`) : null,
				expanded ? e("table", { "aria-label": "Codex 全部账号额度" },
					e("thead", null, e("tr", null,
						e("th", { scope: "col" }, "账号"), e("th", { scope: "col", className: "ur-window" }, "5 小时已用"),
						e("th", { scope: "col", className: "ur-window", title: "当前 7 天额度窗口的已用比例" }, "本周已用"), e("th", { scope: "col", className: "ur-status" }, "状态"))),
					e("tbody", null, rows.map((row) => {
						const { p, name, status } = row;
						const reason = reserveReason(row);
						const auth = status === "unavailable" && authIssue(p);
						const open = p.id === detailId;
						return [
							e("tr", { key: p.id, className: open ? "ur-row ur-open" : "ur-row", "data-status": status, "data-cached": hasCachedQuota(p) },
								e("td", null, e("button", {
									type: "button", className: "ur-name", disabled, title: reason ?? `${accountName(p.account)} · 额度缓存：${cacheTime(p.lastSuccessAt ?? p.staleAt)}`,
									"aria-expanded": open, "aria-label": `${accountName(p.account)} 额度详情`,
									onClick: () => setDetailId(open ? null : p.id),
								}, e("span", null, name), hasCachedQuota(p) ? e("small", null, "缓存") : null)),
								e("td", null, reserveWindow(p, 18000)), e("td", null, reserveWindow(p, 604800)),
								e("td", { className: "ur-status", title: auth?.message }, auth ? issueGroups[auth.group].short : reserveLabels[status])),
							open ? e("tr", { key: `detail:${p.id}` }, e("td", { colSpan: 4, className: "ur-detail-cell" },
								reason ? e("div", { style: { paddingTop: 8, color: "var(--muted)" } }, reason) : null, renderCard(p, true),
								p.account?.switchable && !p.account.active && !autoRepairing(p) ? manualHint : null)) : null,
						];
					}))) : renderCard(rows[0].p, true, manage),
				!expanded && !rows[0].p.account?.active ? manualHint : null);
		}

		function autoSwitchState(data) {
			const auto = data?.autoSwitch;
			return typeof auto?.supported === "boolean" && ["off", "on", "paused"].includes(auto.mode)
				&& Array.isArray(auto.accountIds) && auto.accountIds.every((id) => typeof id === "string" && id) ? auto : null;
		}

		// The host decides whether repair is safe; a failed read alone is not evidence of a rejected renewal.
		function authIssue(card) {
			switch (card?.authRecovery) {
				case "queued": return { group: "repair", message: "登录失效，等待自动检查，尚未续期" };
				case "checking": return { group: "repair", message: "正在核实登录状态，确认是否需要续期" };
				case "renewing": return { group: "repair", message: "正在自动续期，随后将复核登录和额度" };
				case "verify": return { group: "verify", message: "已续期，等待自动复核登录和额度" };
				case "uncertain": return { group: "verify", message: "续期结果不明，将自动复核，不重复续期" };
				case "reauthorize": return { group: "manual", message: "自动续期被拒绝，请为该账号重新授权" };
				case "invalid": return { group: "manual", message: "尝试续期后复核仍未通过，请为该账号重新授权" };
				case "unavailable": return { group: "manual", message: "无法安全续期，请检查该账号的登录凭据" };
				case "paused": return { group: "manual", message: "自动修复未启用，请检查该账号的登录状态" };
				default: return card?.authBlocked || card?.failureKind === "auth"
					? { group: "manual", message: "登录失效，续期情况未知，请核实该账号" } : null;
			}
		}

		function autoRepairing(card) {
			const group = authIssue(card)?.group;
			return group === "repair" || group === "verify";
		}

		function awaitingNetwork(card) {
			return card?.providerId === "openai-codex" && card.status !== "ok" && !authIssue(card)
				&& ["network", "timeout"].includes(card.failureKind);
		}

		function eligibleAutoPlan(card) {
			if (card?.providerId !== "openai-codex" || card.account?.switchable !== true || card.status !== "ok" || authIssue(card)) return null;
			if (card.plan === "plus") return "Plus";
			if (card.plan === "prolite") return "Pro Lite";
			return null;
		}

		const autoRosterKey = (ids) => JSON.stringify([...ids].sort());
		const autoSwitchModes = { off: "未开启", on: "已开启", paused: "已暂停" };

		// A transient outage is one shared warning, not a batch of disqualified accounts.
		function rosterIssue(card) {
			if (!card) return "未找到账号快照";
			const auth = authIssue(card);
			if (auth) return auth.message;
			if (!card.account?.switchable) return "账号快照不可用";
			if (eligibleAutoPlan(card) || awaitingNetwork(card)) return null;
			if (card.status === "ok" && card.plan) return "套餐不符合条件（仅限 Plus / Pro Lite）";
			if (card.failureKind === "blocked") return "额度查询被拒绝";
			if (card.failureKind === "rate_limit") return "额度查询受限，请稍后重试";
			if (card.failureKind === "server") return "额度服务暂不可用";
			return "额度待确认";
		}

		const issueGroups = {
			manual: { label: "需要你处理", short: "需处理", tone: "auth" },
			repair: { label: "自动修复中", short: "修复中", tone: "renewing" },
			verify: { label: "待自动复核", short: "待复核", tone: "warning" },
			other: { label: "其他异常", tone: "warning" },
		};

		function rosterStatus(row) {
			const card = row?.p;
			const issue = rosterIssue(card);
			const badge = (text, tone) => e("span", { className: "ua-reason", "data-tone": tone }, text);
			if (issue) {
				const auth = authIssue(card);
				const attempted = auth && Number.isFinite(card.authAttemptAt) && card.authAttemptAt > 0
					? ` · 续期请求 ${cacheTime(card.authAttemptAt)}` : "";
				return badge(issue + attempted, issueGroups[auth?.group ?? "other"].tone);
			}
			if (awaitingNetwork(card)) return badge("网络异常，等待恢复", "muted");
			if (row.status === "standby") return badge("热备就绪", "standby");
			if (row.status === "weekly") return badge("周额度耗尽，冷却中", "muted");
			return row.status === "cooling" ? badge("冷却中", "muted") : null;
		}

		function AutoSwitchControls({ auto, offline, cards, rows, activeId, disabled, operation, onChange, onRecheck, checkingId }) {
			const standby = rows.find((row) => row.status === "standby");
			const cooling = rows.filter((row) => row.status === "cooling" || row.status === "weekly").length;
			const [draft, setDraft] = React.useState(null);
			const rosterKey = autoRosterKey(auto.accountIds);
			const from = `${auto.rosterTag}:${rosterKey}`;
			const editing = auto.supported && draft?.from === from;
			const chosen = editing ? draft.accountIds : auto.accountIds;
			const byId = new Map(rows.map((row) => [row.p.id, row]));
			const nameOf = (id) => byId.get(id)?.name ?? `快照 ${id.replace(/^openai-codex:/, "")}`;
			function issuesFor(ids) {
				const groups = { manual: [], repair: [], verify: [], other: [] };
				for (const id of ids) {
					const card = byId.get(id)?.p;
					if (rosterIssue(card)) groups[authIssue(card)?.group ?? "other"].push(id);
				}
				return groups;
			}
			// Never let unsaved edits change the live count or hide a failing account.
			const live = issuesFor(auto.accountIds);
			const issues = Object.values(live).flat();
			const recovered = auto.accountIds.map(id => byId.get(id)?.p)
				.filter(p => Number.isFinite(p?.authRecoveredAt) && p.authRecoveredAt > 0 && !authIssue(p))
				.sort((a, b) => b.authRecoveredAt - a.authRecoveredAt)[0];
			const recoveredHow = recovered?.authRecoveredVia === "renewal" ? "自动续期并复核通过"
				: recovered?.authRecoveredVia === "check" ? "自动复核通过" : "登录已自动恢复";
			const [checked, setChecked] = React.useState(null);
			const checkedCard = checked && byId.get(checked.id)?.p;
			const showCheck = checkedCard && auto.accountIds.includes(checked.id) && !checkingId
				&& ["accountTag", "lastFailureAt", "lastSuccessAt", "status", "failureKind", "authRecovery", "authAttemptAt", "authRecoveredAt"].every(k => checkedCard[k] === checked[k]);
			async function recheck(card) {
				setChecked(null);
				const result = await onRecheck(card);
				if (result) setChecked(result);
			}
			function checkMessage(card) {
				if (["network", "timeout"].includes(card.failureKind)) return "网络异常，未能确认登录状态";
				if (card.status !== "ok" && card.failureKind !== "auth") return "额度查询失败，状态待确认";
				if (card.failureKind === "auth") return "登录仍失效（本次仅检查，未续期）";
				return rosterIssue(card) ?? "已恢复";
			}
			const selected = editing ? issuesFor(chosen) : live;
			const selectedIssues = Object.values(selected).flat();
			const eligible = cards.filter(eligibleAutoPlan);
			const options = [...new Set([...selectedIssues, ...eligible.map((p) => p.id), ...chosen])];
			const engaged = auto.mode !== "off";
			const changed = rosterKey !== autoRosterKey(chosen);
			const modeLabel = auto.supported ? autoSwitchModes[auto.mode] : "不可用";
			const status = typeof auto.status === "string" ? auto.status.trim() : "";
			// Only known routine messages can be tucked away. New host warnings stay visible by default.
			const routine = auto.supported && (status === modeLabel || (auto.mode === "off" && status === "自动换号未开启")
				|| (auto.mode === "on" && ["等待后台检查", "热备就绪", "仍在使用当前 Plus，无需换号"].includes(status))
				|| (auto.mode === "paused" && status === "已暂停 · 手动恢复后继续"));
			const notice = routine ? "" : status || (auto.supported ? "" : "当前环境不支持自动换号。");
			const last = auto.lastSwitch;
			const lastAt = Number.isFinite(last?.at) ? formatLocalDateTime(last.at) : null;
			const historyName = (label) => rows.find((row) => row.p.account?.label === label)?.name ?? label;
			const reason = last?.reason === "auth" ? "登录失效" : last?.reason === "exhausted" ? "额度耗尽" : null;
			const lastSwitch = lastAt && typeof last.from === "string" && typeof last.to === "string"
				? e("div", { className: "ua-meta" },
					e("span", null, `上次切换  ${historyName(last.from)} → ${historyName(last.to)}`),
					e("time", { title: lastAt, dateTime: new Date(last.at).toISOString() },
						dayKey(last.at) === dayKey(Date.now()) ? `今天 ${lastAt.slice(11)}` : lastAt),
					reason ? e("span", null, reason) : null) : null;
			// Cached plans are display-only: never relax save or switch validation.
			const waiting = chosen.some((id) => awaitingNetwork(byId.get(id)?.p));
			const selectionHint = selected.manual.length || selected.other.length ? "请先处理名单顶部的异常账号，或取消勾选后再保存。"
				: selectedIssues.length ? "部分账号正在自动处理，请等待结果后再保存。"
				: waiting ? null : eligible.length < 2 || !eligible.some((p) => eligibleAutoPlan(p) === "Plus")
					? "可参与的账号不足。请先刷新账号额度；至少需要两个 Plus / Pro Lite 账号，其中至少一个是 Plus。"
					: chosen.length < 2 || !chosen.some((id) => eligibleAutoPlan(byId.get(id)?.p) === "Plus")
						? "请至少选择两个账号，其中至少一个是 Plus。" : null;
			const needsActive = !chosen.includes(activeId);
			const activeHint = "当前账号未参与；请先手动切到参与账号，再恢复自动换号。";
			const button = (text, onClick, props) => e("button", {
				type: "button", onClick, ...props, disabled: disabled || !!props?.disabled,
			}, text);
			async function applyChange(next, ids) {
				if (await onChange(next, ids)) setDraft(null);
			}
			return e("div", { className: "ul-auto", role: "group", "aria-label": "Codex 自动换号", "aria-busy": operation != null },
				e("style", null, autoStyles),
				e("div", { className: "ua-head" },
					e("div", { className: "ua-summary" },
						e("div", { className: "ua-title" },
							e("span", { className: "ua-state", role: "status", "data-mode": auto.supported ? auto.mode : "unavailable", title: routine ? undefined : status || undefined }, `自动换号${modeLabel}`),
							auto.accountIds.length ? e("span", { style: css.muted }, engaged
								? `${auto.accountIds.length} 个账号参与` : `已保存 ${auto.accountIds.length} 个账号`) : null,
							engaged && cooling ? e("span", { style: css.muted }, `${cooling} 个冷却中`) : null),
						auto.supported && auto.mode === "on" && !offline ? e("div", { className: "ua-meta" },
							standby ? e("span", { title: accountName(standby.p.account) }, `热备 ${standby.name} · 已就绪 · ${cacheTime(auto.standby.checkedAt)} 校验`)
								: "热备未就绪") : null,
						issues.length ? e("div", { className: "ua-meta", role: "status" },
							Object.entries(live).map(([group, ids]) => ids.length ? e("span", {
								key: group, className: "ua-reason", "data-tone": issueGroups[group].tone,
							}, `${ids.length} 个${issueGroups[group].label}`) : null)) : null,
						recovered ? e("div", { className: "ua-meta", role: "status" },
							`最近自动恢复：${nameOf(recovered.id)} · ${cacheTime(recovered.authRecoveredAt)} ${recoveredHow}`) : null,
						notice ? e("div", { role: "status", className: "ua-notice" }, notice) : null,
						!editing && auto.supported && auto.mode === "paused" && needsActive ? e("div", { style: css.muted }, activeHint) : null,
						editing ? lastSwitch : null),
					auto.supported ? e("div", { className: "ua-actions" },
						button(editing ? changed ? "取消编辑" : "收起" : engaged ? "参与名单" : "设置参与账号",
							() => setDraft(editing ? null : { from, accountIds: [...auto.accountIds] }), { "aria-expanded": editing }),
						auto.mode === "paused" && !changed ? button(operation === "resume" ? "恢复中…" : "恢复自动换号",
							() => applyChange("resume")) : null) : null),
				issues.length ? e("div", { className: "ua-issues" }, issues.map((id) => {
					const card = byId.get(id)?.p;
					const name = nameOf(id);
					const checking = checkingId === id;
					return e("div", { key: id, className: "ua-issue" },
						e("span", { title: accountName(card?.account) }, name),
						rosterStatus(byId.get(id)),
						autoRepairing(card) ? e("span", { style: css.muted }, "无需操作")
							: auto.supported && typeof card?.accountTag === "string" && card.accountTag
							? button(checking ? "检查中…" : "重新检查", () => recheck(card), {
								"aria-label": `重新检查 ${name}`, "aria-busy": checking, title: "仅验证现有登录凭据与额度，不续期、不切换账号。",
							}) : null);
				})) : null,
				showCheck ? e("div", { role: "status", className: "ua-meta" }, `${nameOf(checked.id)} · 已复查：${checkMessage(checkedCard)}`) : null,
				editing ? e("div", { className: "ua-editor" },
					e("fieldset", { disabled },
						e("legend", null, `已选 ${chosen.length} 个账号 · 新账号需手动加入`),
						e("div", { className: "ua-list" }, options.map((id) => {
							const row = byId.get(id);
							const card = row?.p;
							const account = card?.account;
							const plan = eligibleAutoPlan(card);
							const network = awaitingNetwork(card);
							const showSnapshot = account?.displayName && account.displayName !== account.label;
							return e("label", { key: id, className: "ua-row" },
								e("input", { type: "checkbox", checked: chosen.includes(id), onChange: (event) => {
									const checked = event.target.checked;
									setDraft((prev) => ({ ...prev, accountIds: checked
										? [...new Set([...prev.accountIds, id])] : prev.accountIds.filter((entry) => entry !== id) }));
								} }),
								e("span", null, account?.displayName || nameOf(id),
									id === activeId ? e("span", { className: "ua-current" }, "当前使用") : null),
								e("span", { className: "ua-snapshot" }, showSnapshot ? `快照 ${account.label}` : null),
								e("span", { className: "ua-plan" }, plan ?? (network ? ({ plus: "Plus", prolite: "Pro Lite" }[card.plan] ?? "待确认") : "—")),
								rosterStatus(row));
						}))),
					selectionHint || needsActive ? e("div", { role: "status", className: "ua-notice" }, selectionHint || activeHint) : null,
					e("details", null,
						e("summary", null, "换号规则"),
						e("ul", null,
							e("li", null, "只在已选账号间切换，影响所有 GPT 会话的新请求。不更改模型，不因网络错误换号。"),
							e("li", null, "仅在明确额度耗尽或登录失效时自动切换。每 5 分钟评估热备，优先选择周剩余额度多、重置时间近的账号。"),
							e("li", null, "当前账号登录失效时先接力。启用自动修复后，名单中此前已失效的备用账号也会自动检查，符合条件时在后台尝试续期一次。"),
							e("li", null, "续期结果不明时只复核，不重复续期。重新检查只验证现有登录凭据与额度，不续期、不切换账号。"),
							e("li", null, "备用账号 5 小时已用 ≥ 80% 时冷却，不参与自动接力。当前账号不提前切换。"),
							e("li", null, "手动切换不会暂停自动换号。切到名单外的账号前，请先加入参与名单或关闭自动换号。关闭后，手动切换不会开启它。"),
							e("li", null, "开启期间，目标账号套餐或额度无法确认时不能切换。"))),
					e("div", { className: "ua-foot" },
						engaged ? button(operation === "disable" ? "关闭中…" : "关闭自动换号",
							() => applyChange("disable"), { className: "ua-quiet" }) : null,
						button(operation === "enable" ? "保存中…" : auto.mode === "on" ? "保存参与账号"
							: auto.mode === "paused" ? "保存并恢复" : "开启自动换号",
							() => applyChange("enable", chosen), { className: "ua-save", disabled: waiting || selectionHint !== null || (engaged && !changed) }))) : null);
		}

		async function readQuotaSnapshot(signal) {
			const response = await fetch(`/usage-lite/quotas?t=${Date.now()}`, {
				headers: { accept: "application/json" }, mode: "same-origin", redirect: "error", cache: "no-store", signal,
			});
			if (!response.ok) throw new Error("quota snapshot unavailable");
			const data = await response.json();
			if (data?.ok !== true || !Array.isArray(data.providers)) throw new Error("invalid quota snapshot");
			return data;
		}

		function watchQuotaRenewal(onStatus) {
			const controller = new AbortController();
			let timer;
			let remaining = RENEWAL_POLL_LIMIT;
			async function poll() {
				if (controller.signal.aborted) return;
				remaining--;
				try {
					const response = await fetch("/usage-lite/quotas/renewal-status", {
						headers: { accept: "application/json" }, mode: "same-origin", cache: "no-store", redirect: "error",
						signal: controller.signal,
					});
					if (response.status === 401 || response.status === 403) return;
					if (response.ok) {
						const data = await response.json();
						if (!controller.signal.aborted && typeof data?.renewing === "boolean") onStatus(data.renewing);
					}
				} catch { /* Progress is advisory; the manual request owns the outcome. */ }
				if (!controller.signal.aborted && remaining > 0) timer = setTimeout(poll, RENEWAL_POLL_MS);
			}
			timer = setTimeout(poll, RENEWAL_POLL_MS);
			return () => {
				clearTimeout(timer);
				controller.abort();
			};
		}

		// A refresh returns a complete snapshot, but other providers may already have a newer result.
		// Keep concurrent GLM / MiniMax reads independent of the Codex lane and its roster state.
		function mergeQuery(data, fresh, lane) {
			if (lane === "openai-codex") {
				return { ...fresh, providers: fresh.providers.map((card) => card.providerId === lane ? card
					: data.providers.find((p) => p.id === card.id) ?? card) };
			}
			const card = fresh.providers.find((p) => p.id === lane);
			return { ...data, providers: data.providers.flatMap((p) => p.id === lane ? card ?? [] : p) };
		}

		// Only presentation data survives closing Settings. Never reuse an identity, roster,
		// refreshOnOpen flag or action until a new owner-authorized GET has completed.
		function quotaPreview(data) {
			const cards = [activeCodex(data), ...data.providers.filter(p => p.providerId !== "openai-codex")];
			return { at: Date.now(), cards: cards.filter(Boolean).map(p => ({
				codex: p.providerId === "openai-codex", title: p.providerId === "openai-codex" ? "Codex" : p.label,
				lastSuccessAt: p.lastSuccessAt,
				windows: p.status === "ok" ? (p.windows ?? []).map(({ label, usedPercent, resetAt, detail }) =>
					({ label, usedPercent, resetAt, detail })) : [],
			})) };
		}

		function QuotaPreview({ preview }) {
			const cards = preview && Date.now() - preview.at < 600_000 && preview.cards.length
				? preview.cards : [{ codex: true }, { codex: false }];
			const line = (width) => e("div", { style: { width, height: 10, borderRadius: 5, background: "var(--wash)" } });
			return e("div", { style: css.quotaGrid, "aria-busy": true, "aria-label": "正在核对订阅额度", className: "ul-preview" },
				cards.map(({ codex, title, windows, lastSuccessAt }, i) => e("div", { key: i, className: "ul-quota",
					style: css.providerCard, "data-codex": codex },
					e("div", { className: "uq-head", style: { minHeight: 26 } },
						title ? e("span", { style: css.providerName }, title) : line("22%"),
						e("span", { className: "uq-tools" }, windows?.length ? `上次额度 · ${cacheTime(lastSuccessAt)}` : "读取中…")),
					codex ? e("div", { className: "uq-owner", style: { minHeight: 18 } }, title ? "正在核对当前账号…" : line("40%")) : null,
					e("div", { className: "uq-pair", "data-cached": true }, windows?.length
						? windows.map((w, j) => e(QuotaWindow, { key: j, w }))
						: [0, 1].map(j => e("div", { key: j, style: { paddingTop: 8 } }, line("38%"), e("div", { className: "uq-track" }), line("64%")))),
					codex ? e("div", { style: { marginTop: 24 } }, line("45%")) : null)));
		}

		function QuotaSection(props) {
			const cache = props?.cache;
			const [state, setState] = React.useState({ data: null, busy: false, renewing: false, error: null, switching: null, notice: null });
			const operationLock = React.useRef(false);
			const queries = React.useRef(new Map());
			const requestVersion = React.useRef(0);
			const mounted = React.useRef(true);
			const renewalPoll = React.useRef(null);
			const query = async (lane, payload, silent = false) => {
				if (!mounted.current || operationLock.current || queries.current.has(lane)) return;
				const controller = new AbortController();
				queries.current.set(lane, controller);
				++requestVersion.current;
				const current = () => queries.current.get(lane) === controller;
				setState((prev) => ({ ...prev, querying: { ...prev.querying, [lane]: payload },
					...(silent ? {} : { error: null, notice: null, switchErrorTarget: null }) }));
				try {
					const response = await fetch("/usage-lite/quotas/refresh", {
						method: "POST", mode: "same-origin", redirect: "error", signal: controller.signal,
						headers: { accept: "application/json", "content-type": "application/json", "x-usage-lite-action": "refresh-quota" },
						body: JSON.stringify(payload),
					});
					if (!current()) return;
					if (response.status === 401 || response.status === 403) {
						setState((prev) => ({ ...prev, error: "未获授权，请重新登录或刷新当前 DSH 页面后再查询。" }));
						return;
					}
					const conflict = response.status === 409;
					if (!response.ok && !conflict) throw new Error("quota query failed");
					const data = conflict ? await readQuotaSnapshot(controller.signal) : await response.json();
					if (data?.ok !== true || !Array.isArray(data.providers)) throw new Error("invalid quota snapshot");
					if (current()) setState((prev) => ({ ...prev, data: mergeQuery(prev.data, data, lane),
						error: conflict && !silent ? "账号状态已变化，请确认后重新查询。" : prev.error }));
					if (!conflict && current() && payload.accountTag) return data.providers.find(p => p.id === payload.id && p.accountTag === payload.accountTag);
				} catch {
					if (current() && !silent) setState((prev) => ({ ...prev, error: "查询失败，请稍后重试。" }));
				} finally {
					if (current()) {
						queries.current.delete(lane);
						setState((prev) => {
							const querying = { ...prev.querying };
							delete querying[lane];
							return { ...prev, querying };
						});
					}
				}
			};
			const renewCurrent = async (renew) => {
				if (!mounted.current || operationLock.current || queries.current.size) return;
				operationLock.current = true;
				const version = ++requestVersion.current;
				const isCurrent = () => version === requestVersion.current;
				setState((prev) => ({ ...prev, busy: true, renewing: false, error: null, notice: null, switchErrorTarget: null }));
				let stopPolling = null;
				const stopProgress = () => {
					if (stopPolling === null) return;
					stopPolling();
					if (renewalPoll.current === stopPolling) renewalPoll.current = null;
					stopPolling = null;
				};
				try {
					stopPolling = renewalPoll.current = watchQuotaRenewal((renewing) => {
						if (isCurrent()) setState((prev) => prev.renewing === renewing ? prev : { ...prev, renewing });
					});
					const response = await fetch("/usage-lite/quotas/renew", {
						method: "POST", mode: "same-origin", redirect: "error",
						headers: { accept: "application/json", "content-type": "application/json", "x-usage-lite-action": "renew-codex" },
						body: JSON.stringify(renew),
					});
					stopProgress();
					if (!isCurrent()) return;
					if (response.status === 401 || response.status === 403) {
						setState((prev) => ({ ...prev, error: "未获授权，请重新登录或刷新当前 DSH 页面后再查询。" }));
						return;
					}
					if (response.status === 409) {
						// The authorized conflict may include a fresh snapshot. If not, only reconcile by GET.
						const conflict = await response.json().catch(() => null);
						if (!isCurrent()) return;
						const data = Array.isArray(conflict?.providers) ? conflict : await readQuotaSnapshot().catch(() => null);
						if (isCurrent()) setState((prev) => ({
							...prev, data: data ?? prev.data,
							error: "当前账号状态已变化，或已有操作正在进行。请核对「DSH 当前使用」标记；未自动重试续期。",
						}));
						return;
					}
					if (!response.ok) throw new Error("quota query failed");
					const data = await response.json();
					if (data?.ok !== true || !Array.isArray(data.providers)) throw new Error("invalid quota snapshot");
					if (activeCodex(data)?.id !== renew.expectedActiveId
						|| data.activeAccountTag !== renew.expectedActiveAccountTag) {
						throw new Error("active account changed");
					}
					if (isCurrent()) setState((prev) => ({
						...prev, data, notice: typeof data.message === "string" && data.message ? data.message : null,
					}));
				} catch {
					stopProgress();
					if (!isCurrent()) return;
					// A failed manual request may already have written credentials. Never repeat it or POST a fallback.
					setState((prev) => ({ ...prev, renewing: false }));
					const data = await readQuotaSnapshot().catch(() => null);
					if (isCurrent()) setState((prev) => ({
						...prev, data: data ?? prev.data,
						error: "无法确认本次续期结果。请核对当前账号和额度；未自动重试续期。",
					}));
				} finally {
					stopProgress();
					if (isCurrent()) {
						operationLock.current = false;
						setState((prev) => ({ ...prev, busy: false, renewing: false }));
					}
				}
			};
			const switchAccount = async (target) => {
				if (!mounted.current || operationLock.current || queries.current.size || state.data?.canSwitch === false
					|| target.providerId !== "openai-codex" || target.account?.switchable !== true || target.account.active === true) return;
				const active = activeCodex(state.data);
				const activeTag = active ? state.data.activeAccountTag : null;
				if (active && (typeof activeTag !== "string" || !activeTag)) {
					setState((prev) => ({ ...prev, notice: null, switchErrorTarget: target.id, switchErrorTargetName: accountName(target.account), error: "无法确认当前账号，请刷新页面后再切换。" }));
					return;
				}
				// Only this explicit confirmation can dispatch the write request.
				const manualPolicy = state.data?.autoSwitch?.mode === "on"
					? "自动换号将继续运行。目标须在参与名单中，套餐须确认且未变化。额度耗尽或额度无法确认时不能切换。目标不在名单中时，请先加入参与名单或关闭自动换号。"
					: state.data?.autoSwitch?.mode === "off" ? "自动换号当前关闭，手动切换不会开启它。" : "";
				if (!window.confirm(`确认全局切换 GPT 订阅？\n\n从：${active ? accountName(active.account) : "未连接"}\n切换到：${accountName(target.account)}\n\n此后所有 GPT 会话的新模型请求（含后续自动执行）都会使用这个账号，不只是当前对话。不会清空对话或重启 DSH；已发出的请求不主动中断。${manualPolicy ? `\n\n${manualPolicy}` : ""}`)) return;
				operationLock.current = true;
				const version = ++requestVersion.current;
				const isCurrent = () => version === requestVersion.current;
				setState((prev) => ({ ...prev, switching: target.id, switchErrorTarget: target.id, switchErrorTargetName: accountName(target.account), error: null, notice: null }));
				try {
					const response = await fetch("/usage-lite/accounts/switch", {
						method: "POST",
						headers: { accept: "application/json", "content-type": "application/json", "x-usage-lite-action": "switch-account" },
						body: JSON.stringify({ id: target.id, expectedActiveId: active?.id ?? null, expectedActiveAccountTag: activeTag, confirmed: true }),
					});
					if (!isCurrent()) return;
					if (response.status === 401 || response.status === 403) {
						setState((prev) => ({ ...prev, error: "未获授权，请重新登录或从当前 DSH 页面切换账号。" }));
						return;
					}
					const data = await response.json();
					if (!response.ok && data?.ok === false && typeof data.error === "string" && data.error.trim()) {
						const rejected = (response.status === 422 && ["AUTO_TARGET_NOT_ENROLLED", "AUTO_TARGET_QUOTA_UNAVAILABLE", "AUTO_TARGET_FIVE_HOUR_LIMIT", "AUTO_TARGET_WEEKLY_RESERVE"].includes(data.code))
							|| (response.status === 409 && data.code === "AUTO_STATE_CHANGED")
							|| (response.status === 503 && data.code === "AUTO_STATE_UNAVAILABLE");
						const updated = await readQuotaSnapshot().catch(() => null);
						if (isCurrent()) setState((prev) => ({
							...prev, data: updated ?? prev.data,
							error: rejected ? data.error : `${data.error} 切换结果未确认，请核对「DSH 当前使用」标记；未自动重试切换。`,
						}));
						return;
					}
					if (!response.ok || data?.ok !== true || activeCodex(data)?.id !== target.id) throw new Error("switch outcome not confirmed");
					if (isCurrent()) setState((prev) => ({
						...prev, data, notice: `已全局切换到 ${accountName(target.account)}，之后所有 GPT 新请求使用此账号。`,
					}));
				} catch {
					if (!isCurrent()) return;
					const data = await readQuotaSnapshot().catch(() => null);
					if (isCurrent()) setState((prev) => ({
						...prev, data: data ?? prev.data, error: "切换结果未确认。请核对「DSH 当前使用」标记；未自动重试切换。",
					}));
				} finally {
					if (isCurrent()) {
						operationLock.current = false;
						setState((prev) => ({ ...prev, switching: null }));
					}
				}
			};
			const auto = autoSwitchState(state.data);
			const configureAutoSwitch = async (operation, accountIds) => {
				if (!mounted.current || operationLock.current || queries.current.size || auto?.supported !== true) return false;
				if (operation === "enable") {
					if (!/^[a-f0-9]{64}$/.test(auto.rosterTag ?? "") || !Array.isArray(accountIds) || accountIds.length < 2 || new Set(accountIds).size !== accountIds.length) return false;
					const selected = accountIds.map((id) => state.data.providers.find((p) => p.id === id));
					if (!selected.every(eligibleAutoPlan) || !selected.some((p) => eligibleAutoPlan(p) === "Plus")) return false;
					if (auto.mode !== "off" && autoRosterKey(accountIds) === autoRosterKey(auto.accountIds)) return false;
					if (auto.mode !== "on" && !window.confirm(`确认开启 Codex 自动换号？\n\n参与账号：${selected.map((p) => accountName(p.account)).join("、")}\n\n此功能只会在选中的账号之间自动切换，影响所有 GPT 会话后续的新请求。你可以在这里随时关闭。`)) return false;
				} else if (operation === "resume") {
					if (auto.mode !== "paused") return false;
				} else if (operation !== "disable" || auto.mode === "off") return false;
				operationLock.current = true;
				const version = ++requestVersion.current;
				const isCurrent = () => version === requestVersion.current;
				setState((prev) => ({ ...prev, autoOperation: operation, error: null, notice: null, switchErrorTarget: null }));
				try {
					const response = await fetch("/usage-lite/accounts/auto-switch", {
						method: "POST", mode: "same-origin", redirect: "error",
						headers: { accept: "application/json", "content-type": "application/json", "x-usage-lite-action": "auto-switch" },
						body: JSON.stringify(operation === "enable" ? { operation, accountIds, rosterTag: auto.rosterTag } : { operation }),
					});
					if (!isCurrent()) return false;
					if (response.status === 401 || response.status === 403) {
						setState((prev) => ({ ...prev, error: "未获授权，请重新登录或刷新当前 DSH 页面后再设置自动换号。" }));
						return false;
					}
					const data = await response.json();
					if (!isCurrent()) return false;
					if (!response.ok && [400, 409, 422].includes(response.status) && typeof data?.error === "string" && data.error.trim()) {
						// A validation rejection can still update the host's view of eligibility.
						const updated = response.status === 409 || response.status === 422 ? await readQuotaSnapshot().catch(() => null) : null;
						if (isCurrent()) setState((prev) => ({ ...prev, data: updated ?? prev.data, error: data.error }));
						return false;
					}
					const updated = autoSwitchState(data);
					const applied = operation === "disable" ? updated?.mode === "off"
						: updated?.mode !== "off" && (operation === "resume" || autoRosterKey(updated?.accountIds ?? []) === autoRosterKey(accountIds));
					if (!response.ok || data?.ok !== true || !Array.isArray(data.providers) || !updated || !applied) throw new Error("auto-switch outcome not confirmed");
					setState((prev) => ({ ...prev, data }));
					return true;
				} catch {
					if (!isCurrent()) return false;
					const data = await readQuotaSnapshot().catch(() => null);
					if (isCurrent()) setState((prev) => ({
						...prev, data: data ?? prev.data, error: "无法确认自动换号设置是否保存。请核对当前状态；未自动重试。",
					}));
					return false;
				} finally {
					if (isCurrent()) {
						operationLock.current = false;
						setState((prev) => ({ ...prev, autoOperation: null }));
					}
				}
			};
			React.useEffect(() => {
				mounted.current = true;
				const version = ++requestVersion.current;
				const initial = new AbortController();
				void (async () => {
					try {
						const data = await readQuotaSnapshot(initial.signal);
						if (version !== requestVersion.current) return;
						setState((prev) => ({ ...prev, data, error: null }));
						// Only the initial snapshot may start upstream reads, never a status poll or re-render.
						const active = activeCodex(data);
						if (active?.refreshOnOpen && active.accountTag && active.accountTag === data.activeAccountTag) {
							void query("openai-codex", { id: active.id, accountTag: active.accountTag, scope: "quota", onOpen: true });
						}
						const glm = data.providers.find((p) => p.id === "zai-coding-cn");
						if (glm?.refreshOnOpen) void query(glm.id, { id: glm.id, scope: "quota", onOpen: true });
					} catch {
						if (version !== requestVersion.current) return;
						if (cache) cache.preview = null;
						setState((prev) => ({ ...prev, error: "读取额度缓存失败，请刷新页面后重试。" }));
					}
				})();
				return () => {
					mounted.current = false;
					++requestVersion.current;
					initial.abort();
					operationLock.current = false;
					for (const controller of queries.current.values()) controller.abort();
					queries.current.clear();
					renewalPoll.current?.();
					renewalPoll.current = null;
				};
			}, [cache]);
			React.useEffect(() => {
				if (cache && state.data) cache.preview = quotaPreview(state.data);
			}, [cache, state.data]);
			// A visible panel can recover even with automatic switching disabled.
			const currentCard = activeCodex(state.data);
			const activeProbe = currentCard?.accountTag === state.data?.activeAccountTag && !authIssue(currentCard)
				&& (awaitingNetwork(currentCard) || state.data?.networkUnavailable);
			// Once reachable, drain only unresolved roster reads, oldest first. No bulk replay.
			const probe = activeProbe ? currentCard : auto?.mode === "on" && !state.data.networkUnavailable
				? state.data.providers.filter(p => awaitingNetwork(p) && auto.accountIds.includes(p.id) && !p.account?.active)
					.sort((a, b) => a.lastFailureAt - b.lastFailureAt)[0] : null;
			React.useEffect(() => {
				if (!probe?.accountTag) return;
				const retry = () => {
					if (document.visibilityState !== "visible" || operationLock.current || queries.current.size) return;
					void query("openai-codex", { id: probe.id, accountTag: probe.accountTag, scope: "quota" }, true);
				};
				const timer = setInterval(retry, 60_000);
				window.addEventListener("online", retry);
				return () => { clearInterval(timer); window.removeEventListener("online", retry); };
			}, [probe?.id, probe?.accountTag]);
			const pollAutoSwitch = auto?.supported === true && auto.mode !== "off";
			React.useEffect(() => {
				if (!pollAutoSwitch || typeof document === "undefined") return;
				let disposed = false;
				let timer = null;
				let inFlight = null;
				const visible = () => document.visibilityState === "visible";
				const schedule = (delay = AUTO_SWITCH_POLL_MS) => {
					if (!disposed && visible()) timer = setTimeout(poll, delay);
				};
				async function poll() {
					timer = null;
					if (disposed || !visible()) return;
					if (operationLock.current || queries.current.size) { schedule(); return; }
					const version = requestVersion.current;
					const controller = inFlight = new AbortController();
					try {
						const data = await readQuotaSnapshot(controller.signal);
						// An older status GET cannot override any foreground quota operation or notice.
						const fresh = () => !controller.signal.aborted && version === requestVersion.current && !operationLock.current;
						if (fresh()) setState((prev) => fresh() ? { ...prev, data } : prev);
					} catch { /* Status polling never mutates credentials or surfaces transient errors. */ }
					finally {
						if (inFlight === controller) { inFlight = null; schedule(); }
					}
				}
				const clear = () => {
					clearTimeout(timer);
					timer = null;
					inFlight?.abort();
					inFlight = null;
				};
				const onVisibility = () => {
					if (!visible()) clear();
					else if (timer === null && inFlight === null) schedule(0);
				};
				document.addEventListener("visibilitychange", onVisibility);
				schedule();
				return () => {
					disposed = true;
					document.removeEventListener("visibilitychange", onVisibility);
					clear();
				};
			}, [pollAutoSwitch]);
			// Expire the badge locally even if a slow refresh or a failed snapshot GET blocks status updates.
			const now = Date.now();
			const standbyUntil = auto?.mode === "on" && auto.standby?.validUntil > now ? auto.standby.validUntil : null;
			React.useEffect(() => {
				if (!Number.isFinite(standbyUntil)) return;
				const timer = setTimeout(() => setState((prev) => ({ ...prev })), Math.max(0, standbyUntil - Date.now()));
				return () => clearTimeout(timer);
			}, [standbyUntil]);
			const writing = state.busy || state.switching !== null || state.autoOperation != null;
			const disabled = writing || Object.keys(state.querying ?? {}).length > 0;
			const canSwitch = state.data?.canSwitch !== false;
			const active = activeCodex(state.data);
			const tag = state.data?.activeAccountTag;
			const renderCard = (p, embedded = false, manage = null) => {
				const codex = p.providerId === "openai-codex";
				const lane = codex ? p.providerId : p.id;
				const pending = state.querying?.[lane];
				const hasTag = typeof p.accountTag === "string" && p.accountTag;
				const repairing = codex && autoRepairing(p);
				return e(QuotaProviderCard, {
					key: p.id, p, onSwitch: switchAccount, switching: state.switching, disabled, canSwitch: canSwitch && !repairing, embedded, manage,
					switchError: p.id === state.switchErrorTarget ? state.error : null,
					queryDisabled: writing || !!pending, querying: pending?.id === p.id ? pending.scope : null,
					onQuery: repairing || (codex && !hasTag) ? null : (scope) => query(lane, { id: p.id, scope, ...(codex ? { accountTag: p.accountTag } : {}) }),
					onRenew: !repairing && p === active && state.data.canRenew === true && typeof p.id === "string" && p.id && typeof tag === "string" && tag
						? () => renewCurrent({ expectedActiveId: p.id, expectedActiveAccountTag: tag }) : null,
				});
			};
			const codexCards = (state.data?.providers ?? []).filter((p) => p.providerId === "openai-codex");
			const rows = reserveRows(codexCards, auto, now);
			const pending = state.querying?.["openai-codex"];
			return e("div", null,
				e("style", null, quotaStyles),
				e("div", { style: css.sectionTitle }, "订阅额度"),
				!state.data && !state.error ? e(QuotaPreview, { preview: cache?.preview }) : null,
				state.renewing ? e("div", { role: "status", style: css.muted }, "正在续期当前账号…") : null,
				state.notice === null ? null : e("div", { role: "status", style: css.muted }, state.notice),
				state.error === null || codexCards.some((p) => p.id === state.switchErrorTarget) ? null : e("div", { role: "alert", style: css.error },
					state.switchErrorTarget ? `切换到 ${state.switchErrorTargetName}：${state.error}` : state.error),
				e("div", { style: css.quotaGrid },
					auto || codexCards.length ? e("div", { className: "ul-quota", style: css.providerCard },
						state.data?.networkUnavailable === true ? e("div", { className: "uq-network", role: "status" }, "网络暂不可用，额度显示上次成功记录。") : null,
						e(CodexAccountGroup, { cards: codexCards, rows, switching: state.switching, switchError: state.error,
							switchErrorTarget: state.switchErrorTarget, disabled: writing, canSwitch, auto, renderCard,
							queryAll: () => query("openai-codex", { id: "codex-all", scope: "quota" }),
							queryDisabled: writing || !!pending, queryingAll: pending?.id === "codex-all" }),
						auto ? e(AutoSwitchControls, { auto, offline: state.data.networkUnavailable, cards: codexCards, rows, activeId: active?.id, disabled,
							operation: state.autoOperation, onChange: configureAutoSwitch, checkingId: pending?.scope === "quota" ? pending.id : null,
							onRecheck: (p) => query("openai-codex", { id: p.id, accountTag: p.accountTag, scope: "quota" }) }) : null) : null,
					(state.data?.providers ?? []).filter((p) => p.providerId !== "openai-codex").map((p) => renderCard(p))));
		}

		function StatsPage({ cache }) {
			// Mount both readers on the first commit, even when statistics fail or are still loading.
			const quota = React.useMemo(() => e(QuotaSection, { cache }), [cache]);
			const [state, setState] = React.useState({ status: "loading", data: null, error: null, range: "all" });
			const load = React.useCallback(async () => {
				setState((prev) => ({ ...prev, status: prev.data === null ? "loading" : "refreshing", error: null }));
				try {
					const response = await fetch(`${STATS_URL}?t=${Date.now()}`, { headers: { accept: "application/json" } });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const data = await response.json();
					if (data?.ok !== true) throw new Error("unexpected payload");
					setState((prev) => ({ ...prev, status: "ok", data }));
				} catch (error) {
					setState((prev) => ({ ...prev, status: prev.data === null ? "error" : "ok", error: String(error?.message ?? error) }));
				}
			}, []);
			React.useEffect(() => { void load(); }, [load]);
			React.useEffect(() => {
				const timer = setInterval(() => { void load(); }, 60000);
				return () => clearInterval(timer);
			}, [load]);

			const view = state.data && sliceByRange(state.data, state.range);
			const t = view?.totals;
			const updated = state.data && new Date(state.data.generatedAt).toLocaleTimeString("zh-CN", { hour12: false });
			const loading = state.status === "loading" || state.status === "refreshing";
			const offline = typeof location !== "undefined" && !/^https?:$/.test(location.protocol);

			return e("div", { style: css.wrap },
				e("style", null, statsStyles),
				e("div", { style: css.headRow },
					e("div", { style: { flex: 1 } },
						e("div", { style: css.title }, "Token 用量总览"),
						state.error ? e("div", { style: css.error, role: "alert" }, offline ? "请在浏览器版 Web GUI 打开本页。" : `读取用量数据失败：${state.error}`)
							: e("div", { style: css.muted }, !view ? "正在读取用量数据…" :
								`共 ${formatInt(state.data.sessions)} 个会话，其中 ${formatInt(state.data.sessionsWithUsage)} 个有模型调用；`
								+ `累计 ${formatInt(t.calls ?? 0)} 次计费调用 · 更新于 ${updated}`)),
					e("button", { style: css.button, disabled: loading, onClick: () => { void load(); } },
						state.error ? "重试" : state.status === "refreshing" ? "刷新中…" : "刷新")),
				quota,
				view && e("div", { style: css.rangeRow },
					RANGES.map((r) => e("button", {
						key: r.id, style: css.rangeBtn(state.range === r.id),
						onClick: () => setState((prev) => ({ ...prev, range: r.id })),
					}, r.label))),
				view && e(SummaryCards, { totals: t }),
				view && e(DailyChart, { days: view.days }),
				view && e("div", null,
					e("div", { style: css.sectionTitle }, "按模型"),
					e(UsageTable, { rows: view.models, byModel: true })),
				view && e("div", null,
					e("div", { style: css.sectionTitle }, "按工作区（全部时间）"),
					e(UsageTable, { rows: view.workspaces.filter((w) => w.total > 0), byModel: false })));
		}

		// ── 注册 ─────────────────────────────────────────────────────────────
		function apply(ctx) {
			try {
				ctx.slots?.inject?.("settings.section", () => {
					const cache = { preview: null };
					return ctx.slots.register({
						name: "settings.section", id: "usage-lite", order: -20, label: "用量统计",
					}, () => e(StatsPage, { cache }));
				});
			} catch (error) {
				console.error("[dsh-usage-lite] failed to register settings section", error);
			}
		}

		const inject = ["slots"];

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
