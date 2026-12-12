# 请求与上下文治理

本变更优先消除 L0 误拦截、请求超预算和默认巨型报告。治理计数不代表任务已经验收。

## Hook 与预算

- 已登记但无活动任务、任务关闭后的 Session 可以进行有界只读批处理。每批最多 32 段、命令文本最多 64 KiB，支持管道、`&&`、分号和换行；每一段分别检查。
- 保留引号中的正则；拒绝命令替换、重定向、后台运行及未支持的 shell 语法。`awk` 仅支持带简单条件的 `print`，不支持任意程序；`jq` 不加载外部程序文件。
- 完整、带引号定界符的 heredoc 是一次性输入。`cat` 的字面量 heredoc 可进入 L0；Python/Node/shell heredoc 是脚本执行，仍需活动任务。TTY 和显式交互选项仍被拒绝。Hook 不替代操作系统沙箱。
- `fast` 对应 L1：当前 Session 的当前阶段到第 8 次请求返回 `handoff_recommended`；其他 profile 为 35 次。同阶段重复 `started` 不重置预算。转入新 Session 后阶段预算重新计数，task 累计计数保留历史 Session。
- 从目标 Session JSONL 增量读取 `token_count`，相同累计用量通知去重；不把一次工具调用算作一次模型请求。第二次 `compacted/context_compacted` 后返回 `new_session_recommended`。缺失 Session 文件时返回 `source=unavailable` 和空计数，不将未知伪装为零。
- 请求到限和两次压缩仅预警并建议在可恢复检查点交接，保留 `recommendation_reasons`；不会单独阻断实现、查询、验证、提交、任务更新或接续。兼容字段 `handoff_required`、`new_session_required` 恒为 false，允许操作不随预算收缩。归属、workspace、写入范围、验证和独立审查门禁继续生效。
- 新 Hook 遇到旧服务的 prepare 404 时回退原门禁，不要求停机升级。新预算必须随已验证服务部署后才生效。
- L0 对“语法无法安全解析”和“命令入口或参数未识别”保留不同拒绝原因；首次提示分别说明纯查询和实际操作如何恢复。仅当有同轮标识且同一 Session 上次拒绝的任务和原因一致时精简提示，批量或升级告警仍按原级别处理。只记轮次哈希前缀，不记录命令或轮次正文。本地 `git rev-parse --show-toplevel --abbrev-ref HEAD` 与 `git rev-parse --show-toplevel HEAD` 均要求在当前工作区内，混合写命令、自定义 shell 和跨工作区调用不能凭这两种形式取得只读资格；`scheduled_readonly` 仍单独校验绑定范围。

## 精简协议

`taskcenter_task_prepare(session_id)` 一次返回合同、当前绑定、Session/task/阶段请求计数、输入 Token 用量、压缩次数、handoff 与允许操作。输入 Token 硬额度没有配置时明确返回 `limit=null`。较大的合同使用响应游标，不默认展开。

`taskcenter_task_begin(...)` 一次完成 Session 登记和 v2 任务创建；默认摘要只返回状态、`task_id`、下一步和 `context_ref`。同一 Session 在任一时刻只允许一个活跃正式任务，关闭或取消后可直接开始下一任务。

`taskcenter_task_resume(session_id, task_id, expected_session_id)` 将同一目标恢复到已登记且 workspace 相同的新 Session，保留 task ID、合同、证据和 Session 历史。目标 Session 已有活跃任务时拒绝。关闭后可补充、修复、验证原任务，但不能替换其目标；重新打开后仍保留此约束。

`taskcenter_task_query` 保持旧 `full`/`summary` 默认和 `limit`/`offset` 分页，可选 `fields` 从固定任务字段白名单投影每条记录。投影仍保留 task/session/workspace 身份、scope 与 workspace policy、状态、当前步骤、阻塞、下一步、Completion Readiness 和交接/恢复标记；旧记录未存 `scope` 或 `workspacePolicy` 时返回 `null`。分页计数、后续页标记和错误回执保留在响应顶层。省略 `fields` 时响应形状不变。与 `view=summary` 合用时，选填字段只取摘要内项目，必需的身份、权限及恢复信息从原记录保留。完整证据请用 `view=full` 显式选择。

`taskcenter_governance_metrics` 省略参数时保持完整结果；`view=summary` 移除审查任务详情、长尾任务和重复的分组 cohort 明细，保留汇总。`fields` 选择顶层指标，`schemaVersion` 与 `snapshotStatus` 始终保留；`group_by` 可选 `workflow_profile`、`task_class` 或 `model`，`group_key` 按组名精确筛选。

`taskcenter_usage_report` 支持以下参数：

| 参数 | 含义 |
| --- | --- |
| `project` | workspace 路径或项目 ID |
| `session` / `task` | 精确标识，可与 project 同时筛选 |
| `window` | `5h`、`24h`、`7d`、`lifetime` |
| `fields` | 返回的顶层字段数组：generatedAt、windows、lifetime、source、filters（须在当前窗口存在） |
| `top_n` | 明细分组按 count 降序，默认 10，最多 100 |
| `summary_only` | 默认 true，只返回汇总；false 才包含明细 |
| `cursor` | 显式读取之前截断结果的下一页 |

组合过滤在已有用量索引上筛选后重新聚合，不能把全局总数冒充过滤后的总数。索引保留最近 7 天事件及 lifetime 累计；归属仍标为 estimated。索引不可用时返回错误，不伪造空报告。

`windows.*` 还返回后台派生的 `contextOccupancy`、`responseGapProxy` 与 `toolSignals`。上下文占比为本轮输入 Token 除以宿主报告的模型窗口，缺窗口或缺有效输入时只计入覆盖率分母；它不是精确剩余容量，可使用已有索引中的历史用量事件。响应耗时是用户消息或工具回执到首个 Assistant 事件的间隔，包含宿主调度，`exactModelRtt=false`；同时间戳配对不具备可测时长，由 `sameTimestampPairsExcluded` 计数且不进入分布，超过 30 分钟或缺少可配对事件也不计入样本。工具信号只覆盖带调用 ID 的 Codex `custom_tool_call`，`receiptsObserved` 仅表示收到回执，不能证明成功或效果正确；`duplicateCallIds` 仅是重复身份，不是重复工作。响应和工具字段仅从部署后的增量会话事件开始积累，不回填历史，也不保存命令、提示或结果正文。

普通 MCP 文本响应和每个 `json_text_fragment` 续读页按完整 JSON 序列化后的 4096 UTF-8 字节预算生成。兼容旧行为，任务查询只选 `view=summary` 且未传 `fields` 时沿用 128 KiB 限额。按 offset 拼接完整片段后再解析 JSON；不会自动续读。游标绑定五分钟固定快照，同一偏移可幂等重复读取，片段不会切开 Unicode 代理对；过期或服务重启后重新发起原筛选查询。机器可读 handoff 上限为 2048 字节，大字段保留 task 引用。

`task_close` 的可选 `continuation` 是调用方对后续工作的显式判断，不用预算计数代替上下文大小或剩余轮次。成功响应（含默认摘要）返回 `session_lifecycle`：`context_large=true` 且 `expected_more_rounds=true` → `recommend_compact`；其余或未提供 → `continue`。独立新目标不再触发换 Session。这些都是建议，不触发压缩或改变完成就绪度。

普通任务推荐调用路径：begin → prepare（仅恢复时）→ 必要证据 → close。复用原子 close，不再为同一收尾结果依次 query/update/status/readiness/report/close。

## 部署后的真实观察验收

状态：**待部署、待采样；尚未取得十个真实新任务的验收证据。** 不创建虚假任务或循环调用来凑样本。

以本变更部署时间为起点，连续采集至少 10 个由新 Session 开始的真实任务，保留 task ID、Session ID、profile、阶段起止、prepare 计数、默认响应字节数与最终 Subject。记录完整序列，不筛掉失败或超限任务。

| 指标 | 验收 |
| --- | --- |
| L1 continuation | 8 次为预警阈值；记录超限及检查点交接原因 |
| 普通阶段 continuation | 35 次为预警阈值；记录超限及检查点交接原因 |
| 主 Agent 显式 TaskCenter 调用 | 每任务 ≤10；Hook 内部 HTTP 往返单独记录 |
| 单次默认 MCP 文本 | ≤4096 字节 |
| Session 跨独立任务 | 允许顺序复用；同一时刻活跃任务数 ≤1 |
| 二次压缩后继续实现 | 记录继续原因与检查点交接；不作为硬阻断 |
| 平均输入 Token | 与用户提供的 131600 基线比较，报告绝对值及下降比例；口径/样本不匹配时不宣称改善 |

现有 `taskCenterCallsPerTask` 统计的是账本事件，不等于真实 MCP 请求数，不能直接用来证明“≤10 次调用”。需以实际工具请求记录为证据，重复请求也计入。上下文中嵌套的调用若无法可靠识别，标为数据缺口。

全量自动化测试只证明边界行为，不替代这批真实任务观察；测试通过不等于已完成线上效果验收。
