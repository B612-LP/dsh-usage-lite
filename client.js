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
			["5h", "最近 5 小时", "Last 5 hours"], ["24h", "最近 24 小时", "Last 24 hours"],
			["7d", "最近 7 天", "Last 7 days"], ["30d", "最近 30 天", "Last 30 days"],
			["today", "今天", "Today"], ["all", "全部历史", "All time"],
		];
		const zh = (cn) => cn;
		const en = (_, english) => english;
		const AUTO_SWITCH_POLL_MS = 30_000;
		const RENEWAL_POLL_MS = 400;
		const RENEWAL_POLL_LIMIT = 75; // at most 30 seconds of status polling at the nominal cadence

		// ── 纯函数：数字与日期 ────────────────────────────────────────────────
		function formatInt(value) {
			return Math.round(value).toLocaleString("en-US");
		}
		function dayKey(ms) {
			const d = new Date(ms);
			const pad = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
		}

		// ── 样式（走 dsw 设计变量，带回退值） ────────────────────────────────
		const quotaSurface = {
			borderRadius: 10,
			background: "var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1))",
			border: "1px solid var(--dsw-alias-border-subtle, var(--dsw-alias-border-l2))",
		};
		const css = {
			muted: { color: "var(--dsw-alias-label-secondary)", fontSize: 12 },
			button: {
				border: "1px solid var(--dsw-alias-border-l2)",
				background: "var(--dsw-alias-interactive-bg, transparent)",
				color: "inherit", borderRadius: 8, padding: "4px 12px", cursor: "pointer", fontSize: 12,
			},
			error: { color: "var(--dsw-alias-state-error-primary)", fontSize: 12 },
			quotaGrid: { display: "flex", gap: 10, flexWrap: "wrap" },
			providerCard: { ...quotaSurface, flex: "1 1 100%", minWidth: 0, padding: "14px 16px" },
			providerName: { fontWeight: 650, fontSize: 15 },
			buttonDisabled: { opacity: 0.6, cursor: "default" },
		};

		const statsStyles = `
			.ul-overview {
				--ul-ink:var(--dsw-alias-label-primary); --ul-muted:var(--dsw-alias-label-secondary);
				--ul-line:var(--dsw-alias-border-l1); --ul-soft:color-mix(in srgb,var(--ul-ink) 4%,transparent);
				--ul-track:color-mix(in srgb,var(--ul-ink) 7%,transparent);
				--ul-accent:var(--dsw-alias-brand-primary);
				container-type:inline-size; min-width:0; width:100%; color:var(--ul-ink); font-size:13px;
				line-height:1.45; overflow-wrap:anywhere; font-variant-numeric:tabular-nums;
				display:flex; flex-direction:column; gap:21px; padding-block:3px 10px;
			}
			@supports (color: oklch(from currentColor l c h)) {
				.ul-overview { --ul-accent:oklch(from var(--dsw-alias-brand-primary) clamp(.565,l,.78) .176 275); }
			}
			[data-ds-dark-theme] .ul-overview {
				--ul-surface:var(--dsw-alias-bg-layer-2);
				--ul-mask:var(--dsw-alias-bg-mask-1, var(--dsw-alias-bg-base));
				--ul-shadow:color-mix(in srgb,var(--ul-mask) 68%,transparent);
				--ul-meter:color-mix(in srgb,var(--ul-accent) 75%,transparent);
			}
			.ul-overview :is(.uv-head,.uv-summary,.uv-controls,.uv-metrics,.uv-pick,.uv-more,.uv-name,.uv-details,.uv-tip div,.uv-total,.uv-retry) { display:flex; align-items:center; }
			.ul-overview :is(.uv-head,.uv-summary,.uv-tip div,.uv-details,.uv-retry) { justify-content:space-between; }
			.ul-overview :is(.uv-head,.uv-controls,.uv-pick,.uv-more,.uv-name,.uv-retry) { gap:8px; }
			.ul-overview :is(.uv-head,.uv-details,.uv-summary) { flex-wrap:wrap; }
			.ul-overview :is(.uv-btn,.uv-pick select) { border:0; background:none; cursor:pointer; font:inherit; color:inherit; padding:0; }
			.ul-overview :is(.uv-btn,.uv-pick select,.uv-plot):focus-visible { outline:2px solid var(--ul-accent); outline-offset:2px; }
			.ul-overview .uv-icon { flex:none; width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.65; stroke-linecap:round; stroke-linejoin:round; }
			.ul-overview .uv-heading { font-size:19px; font-weight:650; letter-spacing:-.4px; }
			.ul-overview .uv-pick { position:relative; white-space:nowrap; font-weight:500; font-size:13px; }
			.ul-overview .uv-range { border:1px solid var(--dsw-alias-border-l2); border-radius:9px; padding:6px 10px; }
			.ul-overview .uv-pick select { position:absolute; inset:0; width:100%; height:100%; opacity:0; }
			.ul-overview .uv-pick:focus-within { outline:2px solid var(--ul-accent); outline-offset:2px; border-radius:8px; }
			.ul-overview .uv-pick .uv-chevron, .ul-overview .uv-more .uv-chevron { width:13px; height:13px; stroke-width:2; color:var(--ul-muted); }
			.ul-overview button.uv-refresh { display:grid; place-items:center; width:30px; height:30px; border-radius:8px; color:var(--ul-muted); }
			.ul-overview .uv-refresh:disabled { opacity:.6; cursor:wait; }
			.ul-overview :is(.uv-btn,.uv-range):hover { background:var(--ul-soft); color:var(--ul-ink); }
			.ul-overview .uv-summary { align-items:flex-end; gap:14px; padding-top:5px; }
			.ul-overview .uv-total { gap:9px; align-items:baseline; color:var(--ul-muted); font-size:15px; white-space:nowrap; }
			.ul-overview .uv-total strong { font-size:clamp(38px,7.4cqi,46px); font-weight:620; letter-spacing:-2px; color:var(--ul-ink); line-height:1.06; font-variant-numeric:normal; }
			.ul-overview .uv-metrics { gap:clamp(17px,5cqi,40px); align-items:flex-end; padding-bottom:2px; }
			.ul-overview .uv-metrics div { display:grid; gap:4px; color:var(--ul-muted); text-align:right; font-size:12px; white-space:nowrap; }
			.ul-overview .uv-metrics b { color:var(--ul-ink); font-weight:550; font-size:17px; line-height:1.2; letter-spacing:-.3px; }
			.ul-overview .uv-metrics div:last-child b { font-weight:640; font-size:19px; line-height:1.07; }
			.ul-overview .uv-plot { position:relative; touch-action:pan-y; cursor:crosshair; border-radius:6px; }
			.ul-overview .uv-plot svg { width:100%; height:140px; display:block; overflow:visible; }
			.ul-overview .uv-plot text { font-size:11px; fill:var(--ul-muted); }
			.ul-overview .uv-plot .uv-now { fill:var(--ul-accent); font-weight:600; }
			@media (prefers-reduced-motion:no-preference) {
				.ul-overview .uv-halo { transform-box:fill-box; transform-origin:center; animation:uv-breathe 4.2s ease-in-out infinite; }
				@keyframes uv-breathe { 0%,100% { transform:scale(.83); opacity:.10 } 50% { transform:scale(1.32); opacity:.19 } }
			}
			.ul-overview .uv-tip { position:absolute; z-index:2; top:1px; pointer-events:none; padding:11px 13px; width:min(184px,92%); box-sizing:border-box; font-size:12px;
				border-radius:12px; background:var(--ul-surface,var(--dsw-alias-bg-overlay)); border:1px solid var(--ul-line); box-shadow:0 6px 25px var(--ul-shadow,var(--ul-track)); color:var(--ul-muted); }
			.ul-overview .uv-tip time { display:block; font-size:11px; margin-bottom:6px; }
			.ul-overview .uv-tip div { gap:4px; margin-top:3px; }
			.ul-overview .uv-tip b { color:var(--ul-ink); font-weight:560; }
			.ul-overview .uv-grid { display:grid; grid-template-columns:minmax(110px,1.05fr) minmax(38px,1.5fr) 75px 80px; gap:clamp(10px,3cqi,20px); align-items:center; text-align:right; }
			.ul-overview .uv-columns { color:var(--ul-muted); font-size:12px; margin-bottom:7px; min-height:26px; }
			.ul-overview .uv-group { grid-column:1/3; display:flex; align-items:center; flex-wrap:wrap; gap:4px 12px; }
			.ul-overview .uv-columns .uv-pick { color:var(--ul-ink); justify-self:start; font-size:15px; font-weight:620; gap:5px; }
			.ul-overview .uv-project { width:100%; border-radius:8px; min-height:38px; font-size:13px; }
			.ul-overview .uv-name { min-width:0; text-align:left; font-weight:470; }
			.ul-overview .uv-name > span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
			.ul-overview .uv-name .uv-icon { width:17px; height:17px; color:color-mix(in srgb,var(--ul-muted) 74%,var(--ul-accent)); fill:var(--ul-soft); }
			.ul-overview .uv-bar { height:6px; border-radius:4px; background:var(--ul-track); overflow:hidden; }
			.ul-overview .uv-bar i { display:block; height:100%; border-radius:inherit; background:var(--ul-accent); opacity:.63; }
			.ul-overview .uv-project:is(:hover,[aria-expanded=true]) i { opacity:1; }
			.ul-overview .uv-project b { font-weight:550; }
			.ul-overview .uv-project[aria-expanded=true] { background:var(--ul-soft); border-radius:8px 8px 0 0; }
			.ul-overview .uv-details { background:var(--ul-soft); border-radius:0 0 8px 8px; color:var(--ul-muted); font-size:12px; margin-bottom:3px; padding:5px 12px 12px 25px; gap:8px; }
			.ul-overview .uv-details b { font-weight:550; color:var(--ul-ink); }
			.ul-overview .uv-project .uv-name .uv-chevron { width:12px; height:12px; fill:none; stroke-width:2; transform:rotate(-90deg); color:var(--ul-muted); }
			.ul-overview .uv-project[aria-expanded=true] .uv-chevron { transform:none; }
			.ul-overview .uv-more { gap:3px; padding:4px 5px; font-size:12px; border-radius:8px; color:var(--ul-muted); }
			.ul-overview .uv-more[aria-expanded=true] .uv-icon { transform:rotate(180deg); }
			.ul-overview .uv-note { color:var(--ul-muted); font-size:12px; }
			.ul-overview .uv-retry button { padding:4px 8px; border-radius:6px; flex:none; }
			.ul-overview .uv-loading { display:grid; gap:10px; min-height:160px; place-content:center; color:var(--ul-muted); }
			.ul-overview progress { height:5px; max-width:100%; accent-color:var(--ul-accent); }
			@container (max-width:540px) {
				.ul-overview .uv-metrics { gap:18px; }
				.ul-overview .uv-metrics b { font-size:15px; }
				.ul-overview .uv-metrics div:last-child b { font-size:17px; }
				.ul-overview .uv-grid { grid-template-columns:minmax(100px,1.25fr) minmax(32px,1fr) 65px 68px; gap:10px; }
			}
			@container (max-width:480px) {
				.ul-overview .uv-summary { padding:0; }
				.ul-overview .uv-metrics { width:100%; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:0; }
				.ul-overview .uv-metrics div { text-align:left; }
				.ul-overview .uv-heading { font-size:17px; }
				.ul-overview .uv-range { font-size:12px; padding:6px 8px; gap:6px; }
				.ul-overview .uv-range .uv-icon:first-child { display:none; }
				.ul-overview .uv-tip { top:-67px; }
				.ul-overview .uv-details { padding:4px 10px 10px; }
				.ul-overview .uv-columns { font-size:11px; }
			}
			@container (max-width:360px) {
				.ul-overview .uv-grid { grid-template-columns:minmax(0,1fr) 60px 63px; gap:6px; }
				.ul-overview .uv-group { grid-column:auto; gap:2px 5px; }
				.ul-overview .uv-columns .uv-pick { font-size:14px; }
				.ul-overview .uv-bar { display:none; }
				.ul-overview .uv-project { font-size:12px; }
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
		function usageDetails({ input = 0, cacheRead = 0, cacheWrite = 0, output = 0, reasoning = 0 }, t = zh) {
			if (t === en) return `Uncached ${formatInt(input)} · Cache read ${formatInt(cacheRead)} · Cache write ${formatInt(cacheWrite)} · Output ${formatInt(output)}` + (reasoning > 0 ? ` (incl. reasoning ${formatInt(reasoning)})` : "");
			return `未缓存输入 ${formatInt(input)} · 缓存读 ${formatInt(cacheRead)} · 缓存写 ${formatInt(cacheWrite)} · 输出 ${formatInt(output)}`
				+ (reasoning > 0 ? `（含推理 ${formatInt(reasoning)}）` : "");
		}

		function compact(value) {
			const [unit, suffix] = value >= 1e9 ? [1e9, "B"] : value >= 1e6 ? [1e6, "M"] : value >= 1e3 ? [1e3, "K"] : [1, ""];
			const n = value / unit;
			return Number(n.toFixed(n >= 10 ? 1 : 2)) + suffix;
		}
		function hitRate({ cacheRead = 0, input = 0 }) {
			return cacheRead + input ? `${(cacheRead / (cacheRead + input) * 100).toFixed(1)}%` : "—";
		}
		function usageIcon(name) {
			const paths = {
				chevron: "m6 9 6 6 6-6", clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.5 2",
				refresh: "M20 10a8 8 0 0 0-13.5-3L4 10m0-5v5h5m-5 4a8 8 0 0 0 13.5 3l2.5-3m0 5v-5h-5",
				folder: "M2.5 6q0-2 2-2h5l3 3h7q2 0 2 2v9q0 2-2 2h-15q-2 0-2-2ZM3 9h18",
				model: "m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10",
			};
			return e("svg", { className: `uv-icon uv-${name}`, viewBox: "0 0 24 24", "aria-hidden": true }, e("path", { d: paths[name] }));
		}
		function picker(options, value, onChange, label, t, range = false) {
			const [, cn, english] = options.find(([key]) => key === value);
			return e("label", { className: `uv-pick${range ? " uv-range" : ""}` }, range && usageIcon("clock"),
				t(cn, english), usageIcon("chevron"),
				e("select", { value, "aria-label": label, onChange: event => onChange(event.target.value) },
					options.map(([key, zhName, enName]) => e("option", { value: key, key }, t(zhName, enName)))));
		}
		function Summary({ totals, t = zh }) {
			const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, calls = 0 } = totals;
			const grand = input + output + cacheRead + cacheWrite;
			const metric = (label, value, title) => e("div", { title }, e("span", null, label), e("b", null, value));
			return e("div", { className: "uv-summary" },
				e("div", { className: "uv-total", title: `${formatInt(grand)} Tokens · ${formatInt(calls)} ${t("次调用", "calls")}\n${usageDetails(totals, t)}` },
					e("strong", null, compact(grand)), "Tokens"),
				e("div", { className: "uv-metrics" }, metric(t("未缓存输入", "Uncached"), compact(input), formatInt(input)),
					metric(t("输出", "Output"), compact(output), formatInt(output)),
					metric(t("缓存命中率", "Cache hit rate"), hitRate(totals), `${t("缓存读", "Cache read")} ${formatInt(cacheRead)} · ${t("缓存写", "Cache write")} ${formatInt(cacheWrite)}`)));
		}

		// Keep peaks at the sampled values. In particular, a zero-usage interval must never dip below the axis.
		function trendCurve(points) {
			const slopes = points.slice(1).map((p, i) => p.y - points[i].y);
			const tangent = i => {
				if (!i) return slopes[0];
				if (i === slopes.length) return slopes[i - 1];
				const a = slopes[i - 1], b = slopes[i];
				return a * b > 0 ? 2 * a * b / (a + b) : 0;
			};
			return points.reduce((path, p, i) => {
				if (!i) return `M${p.x},${p.y}`;
				const prev = points[i - 1], dx = (p.x - prev.x) / 3;
				return path + `C${prev.x + dx},${prev.y + tangent(i - 1) / 3} ${p.x - dx},${p.y - tangent(i) / 3} ${p.x},${p.y}`;
			}, "");
		}
		const hhmm = ms => {
			const d = new Date(ms);
			return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		};
		const monthDay = ms => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()}`;
		function periodLabel(bucket, daily) {
			if (daily && bucket.date) return bucket.date;
			const endDay = dayKey(bucket.from) === dayKey(bucket.to) ? "" : `${monthDay(bucket.to)} `;
			return `${monthDay(bucket.from)} ${hhmm(bucket.from)} – ${endDay}${hhmm(bucket.to)}`;
		}
		function UsageTrend({ view, t }) {
			const { range, days, stepMs, from, to } = view;
			const [width, setWidth] = React.useState(550);
			const [selected, select] = React.useState(null);
			const plot = React.useRef(null);
			const gradient = React.useId();
			React.useEffect(() => {
				const node = plot.current;
				if (!node) return;
				const measure = () => setWidth(Math.max(120, node.clientWidth));
				measure();
				const observer = new ResizeObserver(measure);
				observer.observe(node);
				return () => observer.disconnect();
			}, []);
			const n = days.length, daily = range === "all", today = range === "today";
			const small = width < 400, end = width - 44, base = 114;
			const max = Math.max(1, ...days.map(d => d.total));
			const scale = 10 ** Math.floor(Math.log10(max)) / 2;
			const ceiling = Math.ceil(max * 1.06 / scale) * scale;
			const x = i => 1 + (end - 1) * (n === 1 ? .5 : i / (n - 1));
			const dayLength = today ? (view.dayEnd ?? new Date(from).setHours(24, 0, 0, 0)) - from : 0;
			const dayX = ms => 1 + (end - 1) * (ms - from) / dayLength;
			const points = days.map((d, i) => ({
				x: today ? dayX(i === n - 1 ? to : (d.from + d.to) / 2) : x(i), y: base - 104 * d.total / ceiling,
			}));
			const curve = trendCurve(points), last = points[n - 1];
			const path = today ? `M1,${points[0].y}L${curve.slice(1)}` : curve;
			const split = today && n > 1 && to - days[n - 1].from < stepMs ? path.lastIndexOf("C") : -1;
			const index = Math.min(n - 1, selected ?? n - 1), point = points[index], sample = days[index];
			const period = today ? `${hhmm(sample.from)} – ${hhmm(sample.to)}${sample.to - sample.from < stepMs ? t(" · 进行中", " · In progress") : ""}` : periodLabel(sample, daily);
			const step = stepMs / 60000;
			const duration = daily ? t("每天", "Daily") : step < 60 ? t(`每 ${step} 分钟`, `Per ${step} min`) : t(`每 ${step / 60} 小时`, `Per ${step / 60} h`);
			const marks = Math.min(n - 1, small ? 3 : 4);
			const labels = today ? [] : Array.from({ length: marks + 1 }, (_, i) => {
				const frac = marks ? i / marks : .5;
				const ms = from + frac * (to - from);
				const text = daily ? monthDay(days[Math.round(frac * (n - 1))].from)
					: i === marks ? t("现在", "Now") : step >= 240 ? monthDay(ms)
					: (range === "24h" && !i && !small ? t("昨天 ", "Yesterday ") : "") + hhmm(ms);
				return e("text", { key: i, x: x(frac * (n - 1)), y: 138, textAnchor: !marks ? "middle" : !i ? "start" : i === marks ? "end" : "middle" }, text);
			});
			if (today) {
				for (let hour = 0; hour <= 24; hour += small ? 8 : 6) {
					const pos = dayX(new Date(from).setHours(hour, 0, 0, 0));
					if (Math.abs(pos - last.x) < (hour === 0 || hour === 24 ? 56 : 44)) continue;
					labels.push(e("text", { key: hour, x: pos, y: 138, textAnchor: !hour ? "start" : hour === 24 ? "end" : "middle" }, `${String(hour).padStart(2, "0")}:00`));
				}
				labels.push(e("text", { key: "now", className: "uv-now", x: Math.max(17, Math.min(end - 17, last.x)), y: 138, textAnchor: "middle" }, hhmm(to)));
			}
			const pointer = event => {
				const position = event.clientX - event.currentTarget.getBoundingClientRect().left;
				if (today && position > last.x + 4) return select(null);
				const fraction = (position - 1) / (end - 1);
				const bucket = today ? Math.floor(fraction * dayLength / stepMs) : Math.round(fraction * (n - 1));
				select(Math.max(0, Math.min(n - 1, bucket)));
			};
			const keyDown = event => {
				if (event.key === "Escape" && selected !== null) { event.stopPropagation(); select(null); return; }
				const next = { Home: 0, End: n - 1, ArrowLeft: index - 1, ArrowRight: index + 1, ArrowDown: index - 1, ArrowUp: index + 1 }[event.key];
				if (typeof next === "number") { event.preventDefault(); select(Math.max(0, Math.min(n - 1, next))); }
			};
			const dot = (p, r) => e("circle", { cx: p.x, cy: p.y, r, fill: "var(--ul-accent)", stroke: "var(--dsw-alias-bg-layer-1)", strokeWidth: 2 });
			const tipRow = (label, value) => e("div", null, label, e("b", null, value));
			return e("div", { className: "uv-plot", ref: plot, tabIndex: 0, role: "slider", "aria-label": t("分时用量，方向键查看", "Usage by time, use arrow keys"),
				"aria-valuemin": 1, "aria-valuemax": n, "aria-valuenow": index + 1,
				"aria-valuetext": `${period} · ${compact(sample.total)} Tokens · ${t("缓存命中率", "Cache hit rate")} ${hitRate(sample)}`,
				onPointerMove: pointer, onPointerDown: pointer, onPointerLeave: event => { if (event.pointerType !== "touch") select(null); },
				onPointerCancel: () => select(null), onBlur: () => select(null), onKeyDown: keyDown },
				e("svg", { viewBox: `0 0 ${width} 140`, "aria-hidden": true },
					e("defs", null, e("linearGradient", { id: gradient, x1: 0, x2: 0, y1: 0, y2: 1 },
						e("stop", { offset: "0%", stopColor: "var(--ul-accent)", stopOpacity: .25 }),
						e("stop", { offset: "100%", stopColor: "var(--ul-accent)", stopOpacity: .015 }))),
					e("text", { x: 1, y: 12 }, duration),
					[0, .5, 1].map(f => e("g", { key: f },
						e("line", { x1: f === 1 ? 70 : 1, x2: end + 4, y1: base - 104 * f, y2: base - 104 * f, stroke: "var(--ul-line)", strokeDasharray: "3 4" }),
						e("text", { x: width, y: base - 104 * f + 3, textAnchor: "end" }, compact(ceiling * f)))),
					(today || n > 1) && e("path", { d: `${path}L${last.x},${base}L1,${base}Z`, fill: `url(#${gradient})` }),
					e("path", { d: split < 0 ? path : path.slice(0, split), fill: "none", stroke: "var(--ul-accent)", strokeWidth: 2.4, strokeLinejoin: "round", strokeLinecap: "round" }),
					split >= 0 && e("path", { d: `M${points[n-2].x},${points[n-2].y}${path.slice(split)}`, fill: "none", stroke: "var(--ul-accent)", strokeWidth: 2.4, strokeLinecap: "round", strokeDasharray: "3 4" }),
					today && e("line", { x1: last.x, x2: last.x, y1: last.y + 4, y2: base + 5, stroke: "var(--ul-accent)", strokeDasharray: "2 3", opacity: .34 }),
					e("circle", { className: today ? "uv-halo" : undefined, cx: last.x, cy: last.y, r: today ? 8.5 : 7, fill: "var(--ul-accent)", opacity: .13 }), dot(last, 4.4), labels,
					selected !== null && e("g", null, e("line", { x1: point.x, x2: point.x, y1: 10, y2: base, stroke: "var(--ul-accent)", strokeDasharray: "3 3", opacity: .55 }), dot(point, 5))),
				selected !== null && e("div", { className: "uv-tip", role: "tooltip", style: { left: Math.max(0, Math.min(width - 184, point.x + (point.x < width / 2 ? 13 : -197))) } },
					e("time", null, period), tipRow("Tokens", compact(sample.total)),
					tipRow(t("未缓存输入", "Uncached"), compact(sample.input)), tipRow(t("缓存命中率", "Cache hit rate"), hitRate(sample))));
		}

		function UsageRanking({ view, t, by, setBy }) {
			const [all, setAll] = React.useState(false);
			const [expanded, setExpanded] = React.useState(null);
			const byModel = by === "model";
			const rows = (byModel ? view.models : view.workspaces).filter(row => row.total > 0);
			const categories = [["workspace", "工作区", "Workspaces"], ["model", "模型", "Models"]];
			const detail = (name, value) => e("span", null, name, " ", e("b", null, value));
			return e("section", { className: "uv-ranking", "aria-label": t("用量排行", "Usage ranking") },
				e("div", { className: "uv-columns uv-grid" },
					e("div", { className: "uv-group" },
						picker(categories, by, key => { setBy(key); setAll(false); setExpanded(null); }, t("按工作区或模型统计", "Group by workspace or model"), t),
						rows.length > 4 && e("button", { type: "button", className: "uv-more uv-btn", "aria-expanded": all, onClick: () => setAll(!all) },
							all ? t("收起", "Show less") : t(`查看全部 ${rows.length} 项`, `Show all ${rows.length}`), usageIcon("chevron"))),
					e("span", null, t("Token 用量", "Tokens")), e("span", null, t("缓存命中率", "Cache hits"))),
				!rows.length && e("div", { className: "uv-note" }, t("该时段没有用量记录。", "No recorded usage in this period.")),
				rows.slice(0, all ? rows.length : 4).map(row => {
					const label = byModel ? row.model : row.label;
					const key = byModel ? JSON.stringify([row.provider, row.model]) : row.cwd ?? "";
					const open = expanded === key;
					const full = byModel ? `${row.provider} / ${row.model}` : row.cwd || label;
					return e("div", { key },
						e("button", { type: "button", className: "uv-project uv-grid uv-btn", "aria-expanded": open, title: `${full}\n${usageDetails(row, t)}`,
							onClick: () => setExpanded(open ? null : key) },
							e("span", { className: "uv-name" }, usageIcon(byModel ? "model" : "folder"), e("span", null, label), usageIcon("chevron")),
							e("span", { className: "uv-bar", "aria-hidden": true }, e("i", { style: { width: `${row.total / rows[0].total * 100}%` } })),
							e("b", { title: formatInt(row.total) }, compact(row.total)), e("span", null, hitRate(row))),
						open && e("div", { className: "uv-details" },
							detail(t("用量占比", "Share"), `${(row.total / view.totals.total * 100).toFixed(1)}%`),
							detail(t("未缓存输入", "Uncached"), compact(row.input)), detail(t("输出", "Output"), compact(row.output)),
							byModel ? detail(t("调用", "Calls"), formatInt(row.calls)) : detail(t("会话", "Sessions"), formatInt(row.sessions)),
							e("span", { style: { flexBasis: "100%" } }, full)));
				}));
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
			return e("div", embedded ? { className: "ur-detail" } : { className: "ul-quota" },
				e("div", { className: "uq-head" },
					e("div", { className: "uq-title" },
						e("span", { style: embedded ? css.providerName : undefined }, codex ? "Codex" : name),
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

		// The pool is a view of quota observations, never permission to switch accounts.
		const poolLabels = { ready: "有余量", cooling: "5 小时冷却", weekly: "周额度耗尽", unknown: "待确认" };
		const quotaFreshMs = 10 * 60_000;
		const quotaLeft = (w) => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100
			? Math.round((100 - w.usedPercent) * 100) / 100 : null;

		function poolStatus(card, now) {
			const observed = card.lastSuccessAt;
			const unknown = { status: "unknown" };
			// A network failure can leave a complete, identity-bound observation. Use it only for display.
			const p = card.status === "stale" && ["network", "timeout"].includes(card.failureKind)
				&& card.lastGood?.lastSuccessAt === observed ? card.lastGood : card;
			if (typeof card.accountTag !== "string" || !card.accountTag || (card.account.active !== true && card.account.switchable !== true)
				|| authIssue(card) || card.unauthorized || p?.status !== "ok"
				|| p.complete !== true || !["plus", "prolite"].includes(p.plan) || !Array.isArray(p.windows)
				|| !Number.isSafeInteger(observed) || observed <= 0 || observed > now
				|| !(p.allowed === true && p.limitReached === false || p.allowed === false && p.limitReached === true)) return unknown;
			const windows = new Map();
			for (const w of p.windows) {
				const seconds = w?.windowSeconds;
				if (![18000, 604800].includes(seconds) || windows.has(seconds) || quotaLeft(w) == null) return unknown;
				if (w.resetAt == null && w.resetAfterSeconds != null && !Number.isFinite(w.resetAfterSeconds)) return unknown;
				const reset = w.resetAt ?? (w.resetAfterSeconds == null ? null : observed + Math.ceil(w.resetAfterSeconds * 1000));
				if (reset != null && (!Number.isSafeInteger(reset) || reset <= observed || reset - observed > seconds * 1000 + 300000)) return unknown;
				const projected = reset != null && reset <= now;
				windows.set(seconds, { used: w.usedPercent, left: projected ? 100 : quotaLeft(w), reset, projected });
			}
			const five = windows.get(18000), week = windows.get(604800);
			if (!week || (!five && p.plan === "plus")) return unknown;
			// Only a known reset can lift a limit. Never clear an unexplained provider denial.
			const weekly = week.used === 100 && !week.projected;
			const cooling = five && five.used >= (card.account.active ? 100 : 80) && !five.projected;
			const status = weekly ? "weekly" : cooling ? "cooling" : "ready";
			if (status === "ready" && !p.allowed && week.used !== 100 && five?.used !== 100) return unknown;
			// Refresh both columns independently, even while the other window still blocks use.
			const limit = weekly ? week : cooling ? five : null;
			let until = Infinity;
			if (limit && limit.reset == null) {
				until = observed + quotaFreshMs;
				if (until <= now) return unknown;
			}
			for (const { reset } of windows.values()) if (reset > now) until = Math.min(until, reset);
			return { status, until, resetAt: status === "cooling" ? five.reset : null, five, week };
		}

		function quotaInventory(rows, auto, now) {
			const roster = auto?.supported && auto.mode === "on" && auto.accountIds.length ? new Set(auto.accountIds) : null;
			const ids = new Set(), tags = new Set(), items = [];
			const counts = { ready: 0, cooling: 0, weekly: 0, unknown: 0 };
			let expires = Infinity;
			for (const { p, name } of rows) {
				if (!p.account || !p.id || ids.has(p.id) || (roster && !roster.has(p.id)) || (p.accountTag && tags.has(p.accountTag))
					|| (!p.accountTag && p.id === "openai-codex:current" && !p.account.active && !p.account.switchable)) continue;
				ids.add(p.id);
				if (p.accountTag) tags.add(p.accountTag);
				const view = poolStatus(p, now);
				const { status, until, resetAt } = view;
				const windows = (p.status === "ok" || hasCachedQuota(p)) && Array.isArray(p.windows) ? p.windows : null;
				const left = (seconds) => quotaLeft(windows?.find((w) => w?.windowSeconds === seconds));
				const at = p.lastSuccessAt ?? p.staleAt;
				const five = view.five?.left ?? left(18000), week = view.week?.left ?? left(604800);
				const cached = (five != null || week != null) && (status === "unknown" || p.status === "stale" || at + quotaFreshMs <= now);
				items.push({ id: p.id, name, active: p.account.active, status, five, week, cached, resetAt });
				counts[status]++;
				expires = Math.min(expires, until ?? Infinity, status !== "unknown" && !cached ? at + quotaFreshMs : Infinity);
			}
			return { items, counts, expires, now, roster: !!roster, keys: Object.keys(counts).filter(k => k !== "unknown" || counts[k]) };
		}

		const inventoryStyles = `
.ul-inventory{--uli-green:var(--dsw-alias-state-success-primary);--uli-gold:var(--dsw-alias-state-warn-primary);--uli-off:color-mix(in srgb,var(--ul-muted) 48%,var(--ul-track));--uli-bg:var(--dsw-alias-bg-base);padding:8px 0;border-block:1px solid var(--ul-line);font-variant-numeric:tabular-nums;color:var(--ul-ink)}
.ul-inventory :where(.uli-row,.uli-close,.uli-filter button){border:0;background:none;cursor:pointer;font:inherit;color:inherit;padding:0;margin:0;box-sizing:border-box}
.ul-inventory :is(.uli-row,.uli-close,.uli-filter button,summary):focus-visible{outline:2px solid var(--ul-accent);outline-offset:1px}
.ul-inventory .uli-row{display:grid;align-items:center;width:calc(100% + 18px);margin-inline:-9px;padding:0 9px;grid-template-columns:151px minmax(0,1fr) auto 14px;gap:16px;min-height:40px;text-align:left;font-size:13px;border-radius:9px}
.ul-inventory :is(.uli-row,.uli-close,.uli-filter button):hover{background:var(--ul-soft)}
.ul-inventory :is(.uli-brand,.uli-stats,.uli-stat,.uli-head,.uli-bar,.uli-name,.uli-balance){display:flex;align-items:center;min-width:0}
.ul-inventory .uli-brand{gap:9px;font-weight:560;font-size:13.5px;white-space:nowrap}
.ul-inventory .uli-brand small{font-size:11px;font-weight:400;color:var(--ul-muted);margin-left:-3px}
.ul-inventory .uli-brand svg{flex:none}
.ul-inventory .uli-arrow{color:var(--ul-muted)}
.ul-inventory .uli-row:hover .uli-arrow{color:var(--ul-ink);transform:translateX(2px)}
.ul-inventory .uli-segments{display:flex;gap:clamp(1px,0.4cqi,3px);height:14px;min-width:0;overflow:hidden}
.ul-inventory .uli-segments i{flex:1;border-radius:2px}
.ul-inventory .uli-stats{gap:15px;justify-content:flex-end;color:var(--ul-muted);font-size:12px;flex-wrap:wrap;row-gap:4px}
.ul-inventory .uli-stat{gap:4px;white-space:nowrap}
.ul-inventory .uli-stat b{font-size:13px;font-weight:570;color:var(--ul-ink)}
.ul-inventory .uli-dot{display:inline-block;flex:none;width:6px;height:6px;border-radius:50%;margin-right:2px}
.ul-inventory [data-pool=ready]{background:var(--uli-green)}
.ul-inventory [data-pool=cooling]{background:var(--uli-gold)}
.ul-inventory [data-pool=weekly]{background:var(--uli-off)}
.ul-inventory [data-pool=unknown]{background:var(--ul-track);box-shadow:inset 0 0 0 1px var(--ul-muted)}
.ul-inventory .uli-vendor .uli-stats{grid-column:2/4;gap:4px 22px}
.ul-inventory .uli-track{display:block;overflow:hidden;border-radius:4px;background:var(--ul-track);height:5px;min-width:0}
.ul-inventory .uli-track i{display:block;height:100%;border-radius:inherit;background:var(--ul-meter,var(--uli-green))}
.ul-inventory .uli-vendor .uli-track{width:56px;height:4px;margin:0 3px}
.ul-inventory .uli-vendor .uli-track i{background:var(--uli-off)}
.ul-inventory .uli-dialog{margin:auto;color:var(--ul-ink);background:var(--uli-bg);padding:0;border:1px solid var(--ul-line);border-radius:20px;width:min(540px,calc(100vw - 32px));max-height:calc(100svh - 42px);box-shadow:0 12px 44px color-mix(in srgb,var(--ul-ink) 12%,transparent);overflow:hidden;font-size:13px;line-height:1.5}
.ul-inventory .uli-dialog:not([open]){display:none}
.ul-inventory .uli-dialog[open]{display:flex;flex-direction:column}
.ul-inventory .uli-dialog::backdrop{background:color-mix(in srgb,var(--ul-ink) 20%,transparent);backdrop-filter:blur(3px)}
.ul-inventory .uli-head{padding:20px 22px 15px;gap:12px;justify-content:space-between;flex:none}
.ul-inventory .uli-head .uli-brand{font-size:17px;font-weight:620}
.ul-inventory .uli-close{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;color:var(--ul-muted)}
.ul-inventory .uli-body,.ul-inventory .uli-list{overflow-y:auto;overscroll-behavior:contain;min-height:0}
.ul-inventory .uli-filter{display:flex;gap:2px;padding:3px;background:var(--ul-soft);margin:0 22px 14px;border-radius:10px;flex-wrap:wrap}
.ul-inventory .uli-filter button{flex:1;white-space:nowrap;border-radius:7px;line-height:30px;font-size:12px;color:var(--ul-muted);padding-inline:4px}
.ul-inventory .uli-filter button[aria-pressed=true]{background:var(--uli-bg);color:var(--ul-ink);font-weight:550;box-shadow:0 1px 4px var(--ul-line)}
.ul-inventory .uli-list{max-height:min(48vh,410px);padding:0 22px}
.ul-inventory .uli-item{display:grid;grid-template-columns:minmax(0,1.1fr) repeat(2,minmax(0,1fr));align-items:center;gap:16px;text-align:right;min-height:46px;border-bottom:1px solid var(--ul-line)}
.ul-inventory .uli-top{margin:0 22px;min-height:33px;font-size:12px;color:var(--ul-muted)}
.ul-inventory .uli-top span:first-child{text-align:left}
.ul-inventory .uli-item:last-child{border:none}
.ul-inventory .uli-name{text-align:left;gap:5px;white-space:nowrap}
.ul-inventory .uli-name span{overflow:hidden;text-overflow:ellipsis}
.ul-inventory .uli-name small{font-size:10px;color:var(--ul-accent);background:var(--ul-soft);border-radius:4px;padding:1px 4px}
.ul-inventory .uli-bar{justify-content:flex-end;gap:8px}
.ul-inventory .uli-bar b{min-width:36px;font-weight:520}
.ul-inventory .uli-bar .uli-track{flex:1}
.ul-inventory .uli-low .uli-track i{background:var(--uli-gold)}
.ul-inventory :is(.uli-item,.uli-window)[data-cached=true] .uli-track i{background:var(--uli-off)}
.ul-inventory .uli-item[data-cached=true] :is(.uli-bar,.uli-cache){color:var(--ul-muted)}
.ul-inventory .uli-item .uli-bar:last-child .uli-track i{background:var(--uli-off)}
.ul-inventory .uli-recovery{display:flex;align-items:center;gap:12px;color:color-mix(in srgb,var(--uli-gold) 75%,var(--ul-muted))}
.ul-inventory .uli-recovery .uli-track{flex:1}
.ul-inventory .uli-item .uli-recovery .uli-track i{background:color-mix(in srgb,var(--uli-gold) 75%,var(--ul-track))}
.ul-inventory .uli-recovery .uv-clock{width:15px;height:15px;stroke-width:1.85}
.ul-inventory :is(.uli-caption,.uli-notice){font-size:12px;color:var(--ul-muted);overflow-wrap:anywhere}
.ul-inventory .uli-caption{padding:14px 22px;border-top:1px solid var(--ul-line)}
.ul-inventory .uli-notice{padding:4px 0}
.ul-inventory .uli-dialog .uli-notice{padding:0 22px 10px}
.ul-inventory .uli-manage{padding:0 22px 14px}
.ul-inventory .uli-manage>summary{font-size:13px;color:var(--ul-accent);cursor:pointer;padding:7px 0}
.ul-inventory .uli-manage[open]>summary{margin-bottom:8px}
.ul-inventory .uli-body:has(.uli-manage[open]) .uli-view{display:none}
.ul-inventory .uli-window{padding:8px 22px 18px}
.ul-inventory .uli-balance{justify-content:space-between;gap:6px;flex-wrap:wrap}
.ul-inventory .uli-window .uli-track{margin:10px 0 6px;height:7px}
.ul-inventory .uli-window small{color:var(--ul-muted);font-size:12px}
.ul-inventory .uli-provider{padding:0 22px 18px}
.ul-inventory :is(.uli-provider,.uli-manage) > .ul-quota{border-radius:${quotaSurface.borderRadius}px;background:${quotaSurface.background};border:${quotaSurface.border};padding:14px 16px}
.ul-inventory .uli-provider .uq-title{font-size:15px;font-weight:650}
/* All inventory sheets share a surface. Dark text tokens would brighten the backdrop. */
[data-ds-dark-theme] .ul-inventory .uli-dialog{
	background:var(--ul-surface);
	box-shadow:0 18px 60px var(--ul-shadow),var(--dsw-shadow-lv3,0 0 transparent);
}
[data-ds-dark-theme] .ul-inventory .uli-dialog::backdrop{background:color-mix(in srgb,var(--ul-mask) 76%,transparent);backdrop-filter:blur(1.5px)}
[data-ds-dark-theme] .ul-inventory .uli-filter{background:var(--dsw-alias-bg-layer-1)}
[data-ds-dark-theme] .ul-inventory .uli-filter button[aria-pressed=true]{background:color-mix(in srgb,var(--ul-ink) 10%,var(--ul-surface));box-shadow:none}
[data-ds-dark-theme] .ul-inventory .uli-balance span{color:var(--ul-muted)}
[data-ds-dark-theme] .ul-inventory .uli-balance b{font-weight:550}
[data-ds-dark-theme] .ul-inventory .uli-window .uli-track{height:6px}
[data-ds-dark-theme] .ul-inventory :is(.uli-provider,.uli-manage) > .ul-quota{background:none;border:0;border-top:1px solid var(--ul-line);border-radius:0;padding:14px 0 0}
[data-ds-dark-theme] .ul-inventory .uli-provider .uq-title{font-size:13px;font-weight:500}
[data-ds-dark-theme] .ul-inventory .uli-dialog .uq-refresh{border:1px solid var(--dsw-alias-border-l2)}
[data-ds-dark-theme] .ul-inventory .uli-dialog .uq-refresh:not(:hover){background:transparent}
[data-ds-dark-theme] .uli-manage .uq-pair[data-cached=false] [data-level=normal] .uq-track i{background:var(--ul-meter)}
[data-ds-dark-theme] .uli-manage .ua-row input{accent-color:var(--ul-accent)}
[data-ds-dark-theme] .uli-manage button.ua-save:enabled{background:var(--ul-accent);color:var(--dsw-alias-bg-base)}
.ul-inventory .uli-provider .uq-pair,.ul-inventory .uli-dialog:has(.uli-manage[open]) .uli-switch-report{display:none}
.ul-inventory .ul-preview{display:block!important}
.ul-inventory .ul-preview .ul-quota{display:flex;align-items:center;justify-content:space-between;min-height:40px;padding:0!important;border:none!important}
.ul-inventory .ul-preview .ul-quota>div:not(.uq-head,.uq-pair),.ul-inventory .ul-preview .uq-pair>div>div:not(.uq-data){display:none}
.ul-inventory .ul-preview .uq-pair{margin:0;font-size:11px;gap:8px}
.ul-inventory .ul-preview .uq-data strong{font-size:12px}
@container (max-width:650px){.ul-inventory .uli-row:where([data-four=true]){grid-template-columns:auto minmax(0,1fr) auto 14px;gap:9px}.ul-inventory .uli-row:where([data-four=true]) .uli-stats{gap:4px 9px;font-size:11px}.ul-inventory .uli-row:where([data-four=true]) .uli-stat{gap:3px}.ul-inventory .uli-row:where([data-four=true]) b{font-size:12px}.ul-inventory .uli-row:where([data-four=true]) .uli-segments{gap:1.5px}.ul-inventory .uli-vendor .uli-track{width:38px}.ul-inventory .uli-vendor .uli-stats{gap:4px 10px}}
@container (max-width:570px){.ul-inventory .uli-row{grid-template-columns:auto minmax(0,1fr) auto 14px;gap:10px}.ul-inventory .uli-row .uli-stats{gap:4px 9px}.ul-inventory .uli-brand small{font-size:10px}.ul-inventory .uli-segments{gap:1.5px;height:11px}}
@container (max-width:530px){.ul-inventory .uli-row{grid-template-columns:1fr auto 12px}.ul-inventory .uli-segments,.ul-inventory .uli-vendor .uli-track{display:none}.ul-inventory .uli-vendor .uli-stats{grid-column:auto}}
@container (max-width:475px){.ul-inventory .uli-row .uli-brand{font-size:13px;gap:7px}.ul-inventory .uli-row .uli-brand svg{width:16px;height:16px}.ul-inventory .uli-stat b{font-size:12px}}
@container (max-width:470px){.ul-inventory .uli-row:where([data-four=true]){grid-template-columns:minmax(0,1fr) 14px;gap:0 8px;padding-block:7px}.ul-inventory .uli-row:where([data-four=true]) .uli-stats{grid-area:2/1;justify-content:flex-start;margin:5px 0 0 23px}.ul-inventory .uli-row:where([data-four=true]) .uli-arrow{grid-area:1/2/3/3}}
@container (max-width:420px){.ul-inventory .uli-row{grid-template-columns:minmax(0,1fr) 14px;gap:0 8px;padding-block:7px}.ul-inventory .uli-row .uli-stats{grid-area:2/1;justify-content:flex-start;margin:5px 0 0 23px;gap:4px 15px}.ul-inventory .uli-arrow{grid-area:1/2/3/3}.ul-inventory .uli-stat{font-size:11px;gap:3px}}
@container (max-width:320px){.ul-inventory .uli-row .uli-stats{margin-left:0;gap:4px 8px}}
@media(max-width:480px){.ul-inventory .uli-item{gap:10px;font-size:12px;min-height:40px;grid-template-columns:minmax(0,1fr) minmax(72px,1fr) auto}.ul-inventory .uli-top{font-size:11px}.ul-inventory .uli-bar .uli-track{display:none}.ul-inventory .uli-bar{min-width:62px}.ul-inventory .uli-filter button{font-size:11px}.ul-inventory :is(.uli-list,.uli-head,.uli-caption,.uli-manage,.uli-provider,.uli-window){padding-inline:16px}.ul-inventory :is(.uli-top,.uli-filter){margin-inline:16px}}
`;

		function inventoryIcon(icon, size = 19) {
			const d = {
				pool: "m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5",
				glm: "M4 4.5h16v4L4 15.7v3.8h16M4 8.4h8.4M11.6 15.6H20",
				other: "M3 19V5l9 9 9-9v14", right: "m9 5 7 7-7 7", close: "m5 5 14 14M5 19 19 5",
			}[icon];
			return e("svg", { className: icon === "right" ? "uli-arrow" : undefined, width: size, height: size, viewBox: "0 0 24 24",
				stroke: "currentColor", fill: "none", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, e("path", { d }));
		}

		const leftText = (left) => left == null ? "—" : `${left}%`;
		const leftBar = (left) => e("span", { className: "uli-track", "aria-hidden": true }, e("i", { style: { width: `${left ?? 0}%` } }));
		const poolDot = (key) => e("i", { className: "uli-dot", "data-pool": key, "aria-hidden": true });

		function poolDetails(pool, filter, select) {
			const { counts, items, keys } = pool;
			const active = keys.includes(filter) ? filter : "all";
			const visible = items.filter(item => active === "all" || item.status === active);
			if (active === "cooling") visible.sort((a, b) => (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity));
			const recovery = item => {
				if (item.resetAt == null) return e("span", { title: "暂无重置时间" }, "—");
				const progress = Math.max(0, 1 - (item.resetAt - pool.now) / 18_000_000);
				const label = progress >= .9 ? "即将重置" : progress >= .5 ? "恢复进度已过半" : "冷却中";
				return e("span", { className: "uli-recovery", role: "img", "aria-label": label, title: label },
					leftBar(progress * 100), usageIcon("clock"));
			};
			const balance = left => e("span", { className: left != null && left <= 20 ? "uli-bar uli-low" : "uli-bar" },
				leftBar(left), e("b", null, leftText(left)));
			return e("div", { className: "uli-view" },
				e("div", { className: "uli-filter", role: "group", "aria-label": "按账号状态筛选" },
					["all", ...keys].map(k => e("button", { key: k, type: "button", "aria-pressed": active === k, onClick: () => select(k) },
						k === "all" ? `全部 ${items.length}` : `${poolLabels[k]} ${counts[k]}`))),
				e("div", { className: "uli-item uli-top" }, e("span", null, "账号"), e("span", null, active === "cooling" ? "5 小时冷却" : active === "all" ? "5 小时" : "5 小时剩余"), e("span", null, "7 天剩余")),
				e("div", { key: active, className: "uli-list", role: "list", "aria-label": "账号剩余额度" },
					visible.length ? visible.map(item => e("div", { key: item.id, className: "uli-item", role: "listitem", "data-cached": item.cached,
						"aria-label": `${item.name}${item.active ? "，当前" : ""}，${poolLabels[item.status]}${item.cached ? "，缓存" : ""}，5 小时剩余 ${leftText(item.five)}，7 天剩余 ${leftText(item.week)}` },
						e("span", { className: "uli-name" }, poolDot(item.status), e("span", null, item.name),
							item.active ? e("small", null, "当前") : null, item.cached ? e("small", { className: "uli-cache" }, "缓存") : null),
						item.status === "cooling" ? recovery(item) : balance(item.five), balance(item.week))) : e("div", { className: "uli-notice", role: "status" }, "暂无匹配账号")),
				e("div", { className: "uli-caption" }, active === "cooling"
					? "橙条越长，越接近重置。最先恢复的账号排在前面。"
					: active === "all" && counts.cooling ? "带时钟的橙条越长，越接近重置。" : null,
					pool.roster ? "仅统计参与名单。" : "统计全部账号。",
					active === "cooling" ? null : "有余量不代表已通过换号校验。备用账号 5 小时已用达 80% 时计入冷却。",
					counts.unknown ? "待确认的账号可在管理中刷新额度。" : null));
		}

		function vendorWindows(p) {
			if (p.status !== "ok" && !hasCachedQuota(p)) return [];
			return (p.windows ?? []).map(w => ({
				label: ({ "5 小时窗口": "5 小时", "周窗口（7 天）": "7 天", "周窗口": "7 天" })[w.label] ?? w.label,
				left: quotaLeft(w), detail: w.detail, reset: humanizeReset(w.resetAfterSeconds, w.resetAt) ?? (w.resetAt != null ? "已到重置时间，请刷新额度" : null),
			}));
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
			const now = Date.now();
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
			const pool = quotaInventory(rows, auto, now);
			const vendors = (state.data?.providers ?? []).filter(p => p.providerId !== "openai-codex");
			const vendorExpires = (p) => p.status === "ok" && Number.isFinite(p.lastSuccessAt)
				? Math.min(p.lastSuccessAt + quotaFreshMs, ...(p.windows ?? []).map(w => w.resetAt ?? Infinity)) : Infinity;
			// Expire inventory and standby badges locally even if the next GET is slow or fails.
			const standbyUntil = auto?.mode === "on" && auto.standby?.validUntil > now ? auto.standby.validUntil : Infinity;
			const progressTick = state.sheet === "pool" && pool.counts.cooling ? now + 60_000 : Infinity;
			const expires = Math.min(progressTick, pool.expires, Number.isFinite(standbyUntil) ? standbyUntil : Infinity,
				...vendors.map(vendorExpires).filter(at => at > now));
			React.useEffect(() => {
				if (!Number.isFinite(expires)) return;
				const timer = setTimeout(() => setState(prev => ({ ...prev })), Math.max(0, expires - Date.now()));
				return () => clearTimeout(timer);
			}, [expires]);
			const showPool = !!(auto || codexCards.length);
			const sheet = (state.sheet === "pool" ? showPool : vendors.some(p => p.id === state.sheet)) ? state.sheet : null;
			const targeted = codexCards.some(p => p.id === state.switchErrorTarget);
			const feedback = (state.renewing || state.notice || state.error || state.data?.networkUnavailable) ? e("div", { className: "uli-notice" },
				state.data?.networkUnavailable ? e("div", { className: "uq-network", role: "status" }, "网络暂不可用，额度基于上次成功查询。") : null,
				state.renewing ? e("div", { role: "status" }, "正在续期当前账号…") : null,
				state.notice ? e("div", { role: "status" }, state.notice) : null,
				state.error ? e("div", { role: targeted ? "status" : "alert", className: targeted ? "uli-switch-report" : undefined, style: css.error },
					state.switchErrorTarget ? `切换到 ${state.switchErrorTargetName}：${state.error}` : state.error) : null) : null;

			// Native dialogs keep focus inside the sheet and restore it to the opener when closed.
			// Keep the existing control trees mounted: closing a sheet must not cancel or repeat a write.
			function inventoryRow(id, title, icon, summary, content) {
				const codex = id === "pool";
				return e("div", { key: id },
					e("button", { type: "button", className: codex ? "uli-row" : "uli-row uli-vendor", "aria-haspopup": "dialog",
						"data-four": codex && pool.keys.length === 4,
						disabled: writing && sheet !== id, onClick: (event) => {
							if (writing) return;
							const dialog = event.currentTarget.nextElementSibling;
							if (dialog.open) return;
							// Safari doesn't always focus pointer-activated buttons before showModal().
							event.currentTarget.focus({ preventScroll: true });
							setState(prev => ({ ...prev, sheet: id, poolFilter: "all" }));
							dialog.showModal();
						} },
						e("span", { className: "uli-brand" }, inventoryIcon(icon), title, codex ? e("small", null, "当前") : null),
						codex ? e("span", { className: "uli-segments", "aria-hidden": true }, pool.keys.flatMap(k =>
							Array.from({ length: pool.counts[k] }, (_, i) => e("i", { key: `${k}:${i}`, "data-pool": k })))) : null,
						e("span", { className: "uli-stats" }, summary), inventoryIcon("right", 14)),
					e("dialog", { className: "uli-dialog", "aria-label": title,
						onKeyDown: (event) => {
							if (event.key !== "Escape") return;
							event.stopPropagation();
							event.preventDefault();
							event.currentTarget.close();
						},
						onClick: (event) => {
							const dialog = event.currentTarget;
							if (dialog !== event.target) return;
							const { left, right, top, bottom } = dialog.getBoundingClientRect();
							if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
						},
						onClose: (event) => {
							const dialog = event.currentTarget;
							if (dialog.open) return;
							const manage = dialog.querySelector(".uli-manage");
							if (manage) manage.open = false;
							setState(prev => prev.sheet === id ? { ...prev, sheet: null, poolFilter: "all" } : prev);
						} },
						e("div", { className: "uli-head" }, e("div", { className: "uli-brand" }, title),
							e("button", { type: "button", className: "uli-close", "aria-label": "关闭详情",
								onClick: (event) => event.currentTarget.closest("dialog").close() }, inventoryIcon("close", 18))),
						sheet === id ? feedback : null,
						e("div", { className: "uli-body" }, content)));
			}

			const poolRow = showPool ? inventoryRow("pool", "Codex 账号池", "pool",
				pool.items.length ? pool.keys.map(k => e("span", { key: k, className: "uli-stat" }, poolDot(k), poolLabels[k], e("b", null, pool.counts[k]))) : "暂无账号",
				[e("div", { key: "view", className: "uli-view" }, sheet === "pool"
					? poolDetails(pool, state.poolFilter, k => setState(prev => ({ ...prev, poolFilter: k }))) : null),
				e("details", { key: "manage", className: "uli-manage" },
					e("summary", null, auto ? "管理账号、权益与续期、自动换号" : "管理账号、权益与续期"),
					e("div", { className: "ul-quota" },
						e(CodexAccountGroup, { cards: codexCards, rows, switching: state.switching, switchError: state.error,
							switchErrorTarget: state.switchErrorTarget, disabled: writing, canSwitch, auto, renderCard,
							queryAll: () => query("openai-codex", { id: "codex-all", scope: "quota" }),
							queryDisabled: writing || !!pending, queryingAll: pending?.id === "codex-all" }),
						auto ? e(AutoSwitchControls, { auto, offline: state.data.networkUnavailable, cards: codexCards, rows, activeId: active?.id, disabled,
							operation: state.autoOperation, onChange: configureAutoSwitch, checkingId: pending?.scope === "quota" ? pending.id : null,
							onRecheck: (p) => query("openai-codex", { id: p.id, accountTag: p.accountTag, scope: "quota" }) }) : null))]) : null;

			return e("section", { className: "ul-inventory", "aria-label": "当前订阅状态，不受时间筛选影响" },
				e("style", null, quotaStyles + inventoryStyles),
				!state.data && !state.error ? e(QuotaPreview, { preview: cache?.preview }) : null,
				!sheet ? feedback : null, poolRow,
				vendors.map(p => {
					const glm = p.id === "zai-coding-cn";
					const windows = vendorWindows(p);
					const cached = p.status === "stale" || vendorExpires(p) <= now;
					const status = cached ? "缓存" : ({ error: "查询失败", pending: "尚未查询", unconfigured: "未配置" })[p.status];
					return inventoryRow(p.id, glm ? "GLM Coding Pro" : p.label ?? p.id, glm ? "glm" : "other",
						windows.length ? [status, ...windows.map(({ label, left }, i) => e("span", { key: i, className: "uli-stat" },
							`${label}剩余`, leftBar(left), e("b", null, leftText(left))))] : status ?? "暂无数据",
						e("div", null, cached ? e("div", { className: "uli-notice" }, "缓存额度可能已过期，请刷新后确认。") : null,
							windows.map(({ label, left, detail, reset }, i) => e("div", { key: i, className: "uli-window", "data-cached": cached },
							e("div", { className: "uli-balance" }, e("span", null, `${label}剩余`), e("b", null, detail ?? leftText(left))),
							leftBar(left), reset ? e("small", null, reset) : null)),
							e("div", { className: "uli-provider" }, renderCard(p))));
				}));
		}

		function StatsPage({ cache, t = zh }) {
			// Keep the quota tree mounted even while switching ranges or recovering from a failed stats request.
			const quota = React.useMemo(() => e(QuotaSection, { cache }), [cache]);
			const [state, setState] = React.useState({ status: "loading", view: null, error: null, range: "24h", by: "workspace" });
			const request = React.useRef(null);
			const range = state.range;
			const load = React.useCallback(async (manual = false) => {
				if (request.current && !manual) return;
				request.current?.abort();
				const controller = new AbortController();
				request.current = controller;
				setState(prev => ({ ...prev, status: prev.view ? "refreshing" : "loading", error: null }));
				try {
					const response = await fetch(`${STATS_URL}?range=${range}&viewOnly=1&t=${Date.now()}`, { headers: { accept: "application/json" }, signal: controller.signal });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const data = await response.json();
					const view = data?.view;
					if (!data?.ok || view?.range !== range || !view.totals || !Array.isArray(view.days) || !Array.isArray(view.workspaces) || !Array.isArray(view.models)) {
						throw new Error(t("统计服务尚未提供所选时间范围，请刷新后重试。", "The service did not return this range. Reload and try again."));
					}
					if (controller.signal.aborted) return;
					setState(prev => prev.range === range ? { ...prev, status: "ok", view, updated: data.generatedAt, error: null } : prev);
				} catch (error) {
					if (!controller.signal.aborted) setState(prev => prev.range === range ? { ...prev, status: "error", error: String(error?.message ?? error) } : prev);
				} finally {
					if (request.current === controller) request.current = null;
				}
			}, [range, t]);
			React.useEffect(() => {
				void load();
				return () => { request.current?.abort(); request.current = null; };
			}, [load]);
			const { view, updated, status, error } = state;
			const indexing = view?.indexing === true;
			React.useEffect(() => {
				const timer = setInterval(() => { if (typeof document === "undefined" || document.visibilityState !== "hidden") void load(); }, indexing ? 5000 : 60000);
				return () => clearInterval(timer);
			}, [load, indexing]);
			const changeRange = next => {
				if (next === range) return;
				request.current?.abort();
				setState(prev => ({ by: prev.by, range: next, view: null, status: "loading", error: null }));
			};
			const loading = status === "loading" || status === "refreshing";
			const refresh = t("刷新用量", "Refresh usage");
			const asOf = updated ? t(`更新于 ${hhmm(updated)}`, `Updated at ${hhmm(updated)}`) : "";
			const pending = indexing && !view.totals.calls;
			return e("div", { className: "ul-overview" },
				e("style", null, statsStyles),
				e("div", { className: "uv-head" }, e("div", { className: "uv-heading", role: "heading", "aria-level": 2 }, t("用量统计", "Usage")),
					e("div", { className: "uv-controls" },
						e("button", { type: "button", className: "uv-btn uv-refresh", disabled: loading, onClick: () => load(true), "aria-label": refresh,
							title: [refresh, asOf].filter(Boolean).join(" · ") }, usageIcon("refresh")),
						picker(RANGES, range, changeRange, t("统计时间范围", "Time range"), t, true))),
				error && e("div", { className: "uv-retry", style: css.error, role: "alert" },
					e("span", null, t("用量读取失败：", "Could not read usage: "), error, view && ` · ${asOf}`),
					e("button", { className: "uv-btn", type: "button", onClick: () => load(true) }, t("重试", "Retry"))),
				(status === "loading" || pending) && e("div", { className: "uv-loading", role: "status" },
					indexing ? t("正在汇总分时用量…", "Indexing usage…") : t("正在读取用量…", "Loading usage…"), e("progress")),
				view && !pending && e(Summary, { totals: view.totals, t }),
				view && !pending && (indexing || view.incomplete) && e("div", { className: "uv-note", role: "status" },
					indexing ? t("分时用量仍在汇总，当前显示部分数据。", "Indexing usage. Showing partial results.") : view.unreadableSessions
						? t(`${view.unreadableSessions} 个会话暂时无法读取，统计可能不完整。`, `Could not read ${view.unreadableSessions} session(s). Totals may be incomplete.`)
						: t("部分会话暂时无法读取，统计可能不完整。", "Some sessions could not be read. Totals may be incomplete.")),
				view && !pending && view.days.length > 0 && view.totals.total > 0 && e(UsageTrend, { key: range, view, t }),
				quota,
				view && !pending && e(UsageRanking, { key: `rank-${range}`, view, t, by: state.by, setBy: by => setState(prev => ({ ...prev, by })) }));
		}

		// ── 注册 ─────────────────────────────────────────────────────────────
		function apply(ctx) {
			try {
				ctx.slots?.inject?.("settings.section", () => {
					const cache = { preview: null };
					const translate = () => ctx.get?.("locale")?.getLocale?.().active?.startsWith("en") ? en : zh;
					return ctx.slots.register({
						name: "settings.section", id: "usage-lite", order: -20, label: () => translate()("用量统计", "Usage"),
					}, () => e(StatsPage, { cache, t: translate() }));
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
