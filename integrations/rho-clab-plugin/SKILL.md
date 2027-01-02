# Rho 原生多智能体执行引擎（v5.0）

本插件是面向 Rho 的**原生多智能体执行引擎与科研协作工作台**。插件内置零依赖 ACP v1 多智能体调度内核、首字超时护栏与零产出自动恢复、成员角色上下文装配与不可信交接隔离、任务要点蒸馏与约束保留压缩、10 种多轮互评协作协议、可复现本地 R/Python 实验 DAG 引擎、带引用审计与非破坏性勘误修订的自主深度研究、只读文件落地核对器，并通过本机 **Zotero MCP (`http://127.0.0.1:23120/mcp`)** 直接连接你的文献知识库与逐字证据核验底座。

## 执行引擎核心升级（v5.0）
- **高可靠 ACP v1 调度内核**：直连本机 `Codex` / `Antigravity` / `DeepSeek Harness` / `Gemini` / `Claude ACP` / `OpenCode` / `Kimi` / `Qoder` 等 CLI；内置首字超时护栏（`firstTokenTimeoutMs`）、`firstTextMs` 首字延迟与 `tokensPerSecond` 输出速率遥测、零产出握手/回退自愈及只读故障转移（绝不重放已有产出的轮次）。
- **任务要点与约束保留压缩**：自动提炼初始目标、用户更正/实时引导、已定决策、未决问题与停滞计数；长会话上下文压缩时优先钉住硬约束与决策。
- **可复现实验 DAG（`research-experiment.json`）**：校验 R/Python 脚本依赖拓扑与路径边界，按 SHA-256 内容哈希增量缓存（`dependency` 模式自动跳过未改动步骤，`full` 模式全量复现），产出可直接以 `[[A-<ID>]]` 被深度研究引用。
- **Zotero MCP 文献知识库与证据核验**：直连 `http://127.0.0.1:23120/mcp`，协同毫秒级全文缓存检索、语义向量检索与 PDF 批注；离线时自动回退本地项目文档库。

## 任务分诊路由表（19 项完整工具）

| 用户需求 | 首选工具调用 | 说明 |
| --- | --- | --- |
| **拉起多智能体团队实时相互沟通** | `team-chat(action="start", mode="discussion"\|"debate"\|"relay"\|"leader"\|"supervisor"\|"broadcast"\|"blind-review"\|"review"\|"ai-cross"\|"dispatch", prompt=..., answerLanguage?, autoVerify?)` | 后台多轮互评，支持 `poll` / `steer` / `send`（`@成员名`） / `recovery` / `stop`；可选 `autoVerify=true` 完成后自动跨厂商独立验收 |
| **自主深度研究、快速引证与勘误修订** | `deep-research(action="start"\|"stop"\|"resume"\|"revise", prompt=..., depth="deep"\|"quick", correction?)` | 关联 Zotero MCP 与本地实验产物 `[[A-...]]`，输出引用完整性审计；`revise` 保留原稿并生成版本化修订稿 |
| **运行或校验可复现本地实验 DAG** | `experiment-run(action="validate"\|"run"\|"status"\|"history", mode="dependency"\|"full", syncOutputs?)` | 隔离暂存运行 R (`--vanilla`) / Python (`-I`)，SHA-256 增量缓存与断点续跑 |
| **单 Agent 只读深度规划 / 审计** | `submit-plan(prompt=..., focus="plan"\|"audit"\|"explain"\|"verify", answerLanguage?)` | 严格锁定只读 `plan` 模式；用 `wait-task` 轮询产出 |
| **并行多专家只读盲审 / 对比 / 复核** | `delegate-team(mode="blind-review"\|"review"\|"cross-check"\|"debate"\|"compare"\|"split", ...)` | 隔离输入 + 注入围栏 + 自动核查厂商独立性；用 `wait-batch` 对比结果 |
| **检索 Zotero 文献、全文、批注与团队记忆** | `knowledge-query(query=..., scope="all"\|"paper"\|"session"\|"memory", collection?, yearRange?)` | 返回带 `zotero:<itemKey>` 定位与 `zotero://` 跳转链接的证据片段 |
| **Zotero 收藏夹、详情、引文导出与笔记回写** | `kb-manage(action="zotero-status"\|"zotero-collections"\|"zotero-item"\|"zotero-annotations"\|"zotero-cite"\|"zotero-write-note")` | 同时支持离线项目文档索引（`index-project` / `import-file` / `add-note` / `list-docs` / `remove-doc`） |
| **论文论断与逐字引文证据核验** | `evidence-verify(claims=[{ claim, quote?, spanIds? }])` | 诚实判定 `verified` / `partial` / `quote_mismatch` / `unverified` 并返回原文出处 |
| **共享黑板、长期记忆治理与检查点分叉** | `blackboard-manage(action="pin"\|"archive"\|"resolve"\|"memstore-consolidate"\|"memstore-reflect"\|"checkpoint-fork")` | 归档黑板至 MemStore、去重整合、生成反思、从 `rho-cp-*` 分叉新会话 |
| **全局 15 类只读观测与文件落地核对** | `workspace-inspect(kind="sessions"\|"session"\|"blackboard"\|"timeline"\|"knowledge-status"\|"library"\|"memstore"\|"research"\|"experiments"\|"file-evidence"\|"task-board"\|"attention"\|"metrics"\|"runtimes"\|"verify-commands")` | 查看任务要点、TTFT/速率指标、实验产物、磁盘文件落地证据（`fileClaims`）及验证命令 |

## 严格执行纪律
1. **防重复提交**：已发起的 `team-chat` / `submit-plan` / `delegate-team` / `deep-research` / `experiment-run` 必须使用对应轮询接口跟踪，绝不超时重发。
2. **安全与只读边界**：规划、盲审、复核、深度研究与文件落地核对严格锁定只读模式，无人值守下自动拒绝写文件与破坏性命令。
3. **证据诚实性**：研究报告、引文核验与文件核对必须区分实证来源与待核实推断，绝不编造 `itemKey`、DOI、`[[S#]]` 或 `[[A-...]]` 产物编号。
