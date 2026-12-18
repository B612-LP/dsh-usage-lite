# dsh-usage-lite · Token 用量统计插件

跨**全部会话**统计 DeepSeek Harness (DSH) 的 token 总使用量，在设置面板新增「用量统计」页。
无第三方依赖、无构建步骤。Token 统计来自本地会话日志；订阅额度查询和账号切换验证会调用对应官方服务。

A zero-dependency DSH plugin that aggregates token usage across **all sessions**
and renders it as a settings page (totals, daily trend, per-model and per-workspace breakdown).

## 功能

- 汇总卡片：合计（含缓存）/ 未缓存输入 / 输出 / 缓存命中率
- 时间范围切换：全部 / 今天 / 近 7 天 / 近 30 天（工作区排行始终统计全部时间）
- 按天用量柱状图、按模型排行、按工作区排行；窄面板自动分行，无需横向滚动。悬停合计或柱形可查看缓存读写及非零推理用量。
- 增量索引：首次全量扫描后只重读新增/变更的会话，快照持久化到 `~/.dsh/usage-lite/index.json`

## 安装

```bash
dsh plugin add github:ChrisLou-bioinfo/dsh-usage-lite
```

装好后打开 **Settings → 用量统计**。

适配 DSH `0.2.0-rc.2+`（desktop 与 web profile 均可）。手动挂载方式：
在对应 profile 的 `cordis.patch.yml` 末尾加 `- insert:` 条目指向本包，仓库根目录的
`cordis.patch.yml` 即为模板。

## 统计口径

- 数据源：`ctx.sessionQuery`（live 优先、持久化兜底），`readSession(id)` 读取全量事件。
- 只统计 `assistant/message` 事件上 `data.usage` 且 `data.message.source.kind === "model"` 的样本
  （流式 `assistant/attempt` 里的 usage 是过程值，忽略）。
- **跳过 `inheritedEventCount` 之前的事件**：fork/resume 会话继承的父会话事件不重复计数。
- `total = input + output + cacheRead + cacheWrite`；`reasoning` 属于输出明细，不重复计入合计。
- 缓存命中率 = `cacheRead / (cacheRead + input)`；分母为零时显示“—”。

## 数据流

1. 打开设置页 → 浏览器 `fetch /usage-lite/stats` → Host **立即返回内存中的聚合快照**（毫秒级），
   同时在后台做变更检测（stale-while-revalidate）；仅首次安装索引为空时同步等待。
2. 后台扫描（4s TTL 单飞行）：`listSessions()` 对比持久化日志 mtime，只重读新增/变更
   （live 会话每次都重读内存快照）。
3. 增量索引快照落盘 `~/.dsh/usage-lite/index.json`（10s 节流，原子写，版本化，坏文件从空开始）。
4. 响应聚合快照：`totals` / `days`（按天）/ `models`（按模型）/ `workspaces`（按工作区）/
   `cells`（按天×模型，供前端按时间范围重切）。

## 文件

| 文件 | 角色 |
|---|---|
| `index.mjs` | Host 半：折叠会话日志里的用量样本，维护增量索引，暴露 `GET /usage-lite/stats`（inject `webServer` + `sessionQuery`） |
| `client.js` | 浏览器半：Settings 面板的「用量统计」页（手工 bundle，只 require 平台种子模块 `react`；inject `slots` 服务，注册进 `settings.section` 槽位） |
| `cordis.patch.yml` | bundle 挂载模板（`- insert:` 条目） |
| `package.json` | `dsh.bundle.patch` + `dsh.client` 声明 |

## 维护注意

- 客户端 bundle **只能 require 平台种子模块**（`react`、`react-dom`、`@deepseek-ai/cordis`、
  `dsh-client-store`、`dsh-client-ui-slots`、`dsh-client-ui-primitives`、`dsh-client-ui-dockkit`）。
- client 的 `exports.inject` 必须是**服务名** `["slots"]`（不是包名）；写错会导致 web boot
  判定 "entry did not activate" 并拒绝启动，桌面版连续失败后会触发恢复流程重置 profile patch。
- 升级 DSH 版本后若设置页空白，先看 Settings → Plugins → Plugin list 的装载审计信息。
- 移除插件：`dsh plugin remove dsh-usage-lite`，或删掉 patch 里的 insert 行；
  `~/.dsh/usage-lite/` 索引可一并删除。

## License

[MIT](./LICENSE)

## Fork 定制：订阅额度面板（B612-LP）

本 fork 在上游基础上增加了「订阅额度」功能（设置 → 用量统计 → 订阅额度）：

- 查询 OpenAI Codex、智谱 GLM Coding 和 MiniMax M Plan 的窗口额度。仅在配置了 `MINIMAX_CN_API_KEY` 时显示和查询 MiniMax，删除配置后不再显示旧额度。
- Codex 额外按账号查询上游订阅接口的 `active_until`，在账号卡显示「权益有效至」（本地时间），与额度重置时间分开；上游未提供或查询失败时明确提示，已有的旧值标注可能过期及上次成功查询时间。该接口并非公开接口，时间随上游状态变化。
- 进入「用量统计」先显示缓存。当前 Codex 和 GLM 各自距上次成功查额满 10 分钟或无缓存时，并行补查各自额度，先返回的先更新。正常情况下不定时补查，也不联查备用账号、权益或 MiniMax。网络失败时保留上次成功结果，不把查询失败当作套餐不符；缓存不能授权切换。面板可见时，浏览器恢复联网或每隔一分钟尝试复核一项：优先当前账号，网络恢复且自动换号开启后，再逐个复核参与名单中因网络失败而待确认的账号。展开「管理账号」和 `GET /usage-lite/quotas`（包括旧 `?refresh=1`）仅读本机缓存和当前身份。手动「刷新额度」不受十分钟限制；Codex 可按账号「查询权益」，或显式「刷新全部 Codex 额度」，后者不查权益、GLM 或 MiniMax。刷新额度不会续期或切号。
- `POST /usage-lite/quotas/refresh` 使用 `x-usage-lite-action: refresh-quota` 和 JSON `{ id, scope, accountTag? }`，单个 Codex 账号须带当前身份标记。`scope` 取 `quota` 或单个 Codex 账号的 `subscription`，`codex-all` 仅支持额度。面板按 `refreshOnOpen` 标记补查时附上 `onOpen: true`，服务端复核当前身份和缓存时效。兼容旧版无请求体的所有者 POST（全部额度）。
- 启用续期后，「续期当前账号」仅检查 **DSH 当前使用** 的 Codex 账号。已过期或 `401` 时最多续期一次并补查一次；`403`、`429`、网络异常、额度用尽等不会触发。续期成功、补查失败时保留新凭据。未参与自动换号的备用账号仍需手动确认「切换使用」才能续期。

本机 Desktop 热更新使用 `node pack-desktop.mjs`。它将宿主模块放入本机版本目录并生成引用该目录的专用安装包，避免重用旧模块。使用期间请保留对应的 `build-*` 目录；不要分发此包。桌面端升级前先准备好新包，再通过插件管理器短暂停用旧版并立即安装新版，确认启用并刷新验证页面。直接覆盖不同版本路径可能导致宿主已更新、前端仍在使用旧版；只重载新版不会注销旧路径。普通可移植包仍用 `npm pack`。

### Codex 单热备

- **自动换号默认关闭。** 在「设置参与账号」选择已授权的 Plus / Pro Lite 账号（至少两个，至少一个 Plus）。新增账号不会自动加入，Free 不参与。手动切号不改变开关；开启时只能切到名单内身份、套餐和额度均确认可用的账号。切换影响全局后续 Codex 请求，不主动打断其他请求，不更换模型，也不重启 DSH。
- **主力用到实际耗尽。** 不定时查主力，不按 80% 或周余量提前换。收到明确 `usage_limit_reached` 时优先使用已校验的热备。上游 SDK 会把多类 429 转成同一条用量提示，此时额外查询主力，只有明确受限且五小时或周窗口已满才接力。普通限流、网络错误及证据不足时交给宿主原有策略。
- **登录失效也能接力。** 在模型步骤尚未输出正文或工具调用、认证错误明确表示 OAuth 凭据失效时，直接走同一条热备接力路径。普通 401 先核实当前号，403 不换号。原号退出后立即暂停候选资格，不计额度冷却，不删快照或名单；仅在本机续期已开启且仍符合名单、身份和凭据校验时，后台尝试一次续期，不必等到临期。续期成功后校验新身份、复查额度，再按正常规则竞选，不切回原号。结果不明时不重发旧令牌。
- **异常按账号显示。** 自动换号摘要和参与名单列出异常别名、原因及下一步；正常额度冷却单列。重新检查只查该账号的额度，不续期、不切换。登录失效不等于封号；显示「需要重新授权」时，请用官方登录流程更新对应账号的授权，再重新检查。
- **备用账号的 5 小时窗口已用 ≥ 80% 即冷却。** 不作为候选、热备或自动接力目标；重置后延迟 3 分钟定向刷新该参与账号额度，结果只更新显示、不触发切号；失败后限频重试并遵守上游限流，查额本身不触发续期。重启后从可信缓存恢复到期时间，关闭或暂停时不执行。周窗口不套用 80% 阈值，手动切换沿用原校验。
- **每 5 分钟重选一个热备。** 用本机额度记录对已授权 Plus 按 `周剩余百分比 / max(1, 距周重置天数)` 降序评分。平分保留现任；可信冷却期内跳过，重置后重新竞争。缺少可信计时的 Plus 排在有评分者之后，Pro Lite 兜底。分数只用于排序，不授权切换。平时只校验一名候选的额度、登录和模型，优先者失效再顺序尝试，每轮最多三名；另对到期冷却账号定向刷新，而非定期轮询全池。成功的模型列表在内存中最多缓存 1 小时，不因查额延长；账号凭据、模型选择变化或候选额度异常时重新校验。
- **临期维护独立于换号。** 同时开启自动换号和本机续期时，每 5 分钟最多续期一个名单内、距过期不超过 24 小时或已过期的备用账号。只更新备用快照，不激活。被拒或结果不明时不重发旧令牌，请按面板提示检查登录。
- **断网不扣分。** 连接失败或超时保留上次成功额度，仅用于展示和候选排序，不作为新的热备凭证。同轮连续两个不同候选连接失败时停止选举并提示网络异常；下一轮照常检查，收到额度接口响应后清除提示。401 暂停该账号，恢复认证并成功刷新后重新参与。
- **热备只在内存中有效 6 分钟**，给下一轮校验留出余量。更高分候选通过前保留仍有效的现任。提交前在本机复验名单、源和目标身份、凭据及模型覆盖；热备命中不等待新的目标额度或模型查询。失效时需先完成校验。切换后异步补位；同一来源的并发错误合并换号，每个受影响的会话步骤最多由本插件重试一次，失败仍交给宿主处理。
- 面板并排显示 5 小时和 7 天用量，窄屏上下排列。权益查询和当前账号续期收在「权益与续期」中。「管理账号」中的已用百分比、冷却或候选状态来自缓存，不代表已通过热备校验。「参与名单」单独管理授权，保存后生效。请仅在符合上游条款的场景使用。

- 额度端点仅供 DSH 所有者使用。手动续期、切号和配置自动换号的 JSON 写操作额外校验同源、操作标记及相关账号身份。活跃 Codex 记录只经宿主 `credentials.modifyRecord` 写入，与模型侧共锁；浏览器、日志、额度缓存、curl 命令参数均不接收令牌。续期结果不明时不自动重发旧令牌。
- 自动换号诊断写在本机 `~/.dsh/usage-lite/diagnostics/codex-auto.log.jsonl`，每轮检查、额度、候选排除和切换结果使用固定字段与原因代码，不记录邮箱、令牌、原始错误或接口响应。单文件最多 256 KiB，保留当前文件及 3 个轮转文件，最多约 1 MiB；日志写入失败不会阻塞换号，宿主会限频输出一条不含原始错误的警告。历史仅从部署后开始，不能还原以前没有记录的事件。异常退出后若遗留 `.lock`，先确认所有可能写入该日志的进程已停止，再核对它是当前用户拥有的普通锁文件后才可删除；不能按文件年龄贸然删除。
- 测试：`node --test`（临时目录、伪造凭据及网络，不访问真实账号）。

额度路由优先使用 DSH WebServer 传入的已认证身份；在 Desktop `0.2.2-rc.5` 等不传身份的版本上，通过宿主的 `connection.admit` 检查原始请求。两条路径都要求所有者身份；没有 `credentials.modifyRecord` 则不开放凭据写入。

**部署守则**：自动续期默认关闭。只有在停用或迁移所有直接覆盖 DSH Codex 记录的本机工具后，才能在 DSH home 下的 `usage-lite/codex-renewal-enabled` 放置权限 `0600`、内容恰为 `enabled` 加换行的普通文件。启用条件每次查询时读取；移除此文件即可停用自动续期，不重启、不回滚凭据。稳妥回退只关续期，保留走锁的切号实现。

维护方式：上游更新后 `git fetch upstream && git merge upstream/main`，解决冲突后
打新 tag，再把 DSH profile 依赖的 tag 钉子推进即可。
