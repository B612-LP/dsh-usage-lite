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
- `GET /usage-lite/quotas` 返回缓存和当前账号；缓存超过 10 分钟时，打开页面自动只读查询。不论是自动查询、`POST /usage-lite/quotas/refresh` 还是旧 `?refresh=1`，都不写凭据。
- 启用续期后，手动点「查询额度与权益」只会为 **DSH 当前使用** 的 Codex 账号处理已过期或 `401`：同一轮最多续期一次并补查一次。`403`、`429`、网络异常、额度用尽等不会触发；也不会自动切号。续期成功、补查失败时保留新凭据并标明上次成功的额度时间。
- Codex 多账号：用保存目录名作标签，不显示邮箱或令牌。当前账号使用实时记录，不读旧快照。为非当前账号续期仍需手动确认「切换使用」；自动换号不续期。切换影响全局后续 Codex 请求，不会主动打断或重发在途请求，不需要重启。
- **Codex 自动换号默认关闭。** 在同一面板的「设置参与账号」中明确选择已授权的 Plus / Pro Lite 账号（至少两个，其中至少一个 Plus），再开启。以后新增的账号不会自动加入；Free 永不参与。开启时手动切换不会暂停自动换号：所有目标必须在参与名单中且身份匹配；Plus 目标的 5 小时额度须已用 <80%、周额度剩余 >5%，额度无法确认时不能切换。Pro Lite 仍按原有额度校验；套餐无法确认或已变化时不能切换。目标不在名单中时，请先加入参与名单或关闭自动换号。关闭时手动切换不会自动开启自动换号。
- 自动换号卡片默认显示状态、参与数量和上次切换，异常原因直接显示。展开「管理账号」可查看或修改名单、查看「换号规则」或关闭自动换号。勾选后需保存才会生效。
- Codex 多账号卡片默认显示当前账号和备用概览。只统计已参与、本周已用 <95% 的备用 Plus：5 小时已用 <80% 且额度可用为「可接班」，≥80% 为「冷却中」。按冷却账号中最早的可信 5 小时重置时间估算恢复倒计时；时间未知时不猜测，到点后需新数据确认，不直接计为可接班。当前账号、未参与及非 Plus 账号不计入；额度不完整、查询失败、已过重置时间或上次成功查询已满 10 分钟时不计入。统计只反映额度快照，不改变换号策略，也不代替切换前的实时检查。
- 点击「全部 N 个账号」对比 5 小时已用、本周已用（当前 7 天额度窗口）和状态，两列进度条均表示已用百分比；点击某一行查看窗口重置时间、权益有效期或手动切换。展开、收起不会触发查询或切换。
- 开启后 DSH 在后台自适应安排额度查询，无需打开面板：当前 Plus 五小时用量 ≤30% 的稳态基准间隔为 5 分钟，>30% 且 <60% 为 3 分钟，≥60% 且 <75% 为 2 分钟，≥75% 为 1 分钟；新切入或尚无近期样本时首次巡检最多 2 分钟后补采，并沿用切号前 15 分钟内测得的活跃消耗速率（若更快则进一步提前），依据近期增长预测接近 75% 的时间，最短 1 分钟。其他设备突增可能在下一次检查前耗尽。候选 Plus 额度受限且重置时间可信时进入冷却，在重置时间到达前扫描直接跳过该候选，不再重复发起慢查询；时间不可信时低频兜底且不盲目跳过。401、429 与网络异常分别退避，429 的有效 Retry-After 会被尊重；不自动续期。
- 当前 Plus 的周额度剩余 ≤5% 时，尝试切到周额度剩余 >5% 且符合既有准入条件的 Plus；没有时继续使用当前可用账号，避免低额度账号反复切换。五小时窗口已用 ≥80%，或明确确认五小时、七天窗口耗尽时，优先切到合格 Plus，必要时尝试 Pro Lite 兜底；Plus 目标的五小时窗口须已用 <80%。使用 Pro Lite 兜底时，有 Plus 的新鲜额度与模型资格均确认可用才切回。切换时不弹窗、不换模型；数据不完整、限额原因不明、401/429 或网络异常都不触发换号。
- 合格 Plus 候选按七天额度剩余百分比 R 和距重置小时数 T 计算优先分数 `max(0, R - 5) × min(1, 24 / T)`，分数越高越先；若仅有周剩余 ≤5% 的 Plus 候选可用，则用原分数 `R × min(1, 24 / T)` 保底排序。重置时间未知、已过期或不可信的候选排在可信候选之后，平分或均未知时按授权名单顺序。该评分是启发式，不保证最优，也不会发起额外模型请求。策略只适用于符合上游条款的使用场景。
- 额度端点仅供 DSH 所有者使用。手动续期、切号和配置自动换号的 JSON 写操作额外校验同源、操作标记及相关账号身份。活跃 Codex 记录只经宿主 `credentials.modifyRecord` 写入，与模型侧共锁；浏览器、日志、额度缓存、curl 命令参数均不接收令牌。续期结果不明时不自动重发旧令牌。
- 自动换号诊断写在本机 `~/.dsh/usage-lite/diagnostics/codex-auto.log.jsonl`，每轮检查、额度、候选排除和切换结果使用固定字段与原因代码，不记录邮箱、令牌、原始错误或接口响应。单文件最多 256 KiB，保留当前文件及 3 个轮转文件，最多约 1 MiB；日志写入失败不会阻塞换号，宿主会限频输出一条不含原始错误的警告。历史仅从部署后开始，不能还原以前没有记录的事件。异常退出后若遗留 `.lock`，先确认所有可能写入该日志的进程已停止，再核对它是当前用户拥有的普通锁文件后才可删除；不能按文件年龄贸然删除。
- 测试：`node --test`（临时目录、伪造凭据及网络，不访问真实账号）。

额度路由优先使用 DSH WebServer 传入的已认证身份；在 Desktop `0.2.2-rc.5` 等不传身份的版本上，通过宿主的 `connection.admit` 检查原始请求。两条路径都要求所有者身份；没有 `credentials.modifyRecord` 则不开放凭据写入。

**部署守则**：自动续期默认关闭。只有在停用或迁移所有直接覆盖 DSH Codex 记录的本机工具后，才能在 DSH home 下的 `usage-lite/codex-renewal-enabled` 放置权限 `0600`、内容恰为 `enabled` 加换行的普通文件。启用条件每次查询时读取；移除此文件即可停用自动续期，不重启、不回滚凭据。稳妥回退只关续期，保留走锁的切号实现。

维护方式：上游更新后 `git fetch upstream && git merge upstream/main`，解决冲突后
打新 tag，再把 DSH profile 依赖的 tag 钉子推进即可。
