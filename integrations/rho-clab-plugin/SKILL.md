# Rho 原生多智能体执行引擎（v4.0）

本插件是面向 Rho 的**原生多智能体执行引擎与科研协作工作台**。它直接在插件内嵌入零依赖 ACP v1 多智能体调度核心、10 种实时互评编排协议、自主 4 阶段深度研究流水线、持久化长期记忆（MemStore）与运行检查点分叉，并通过本机 **Zotero MCP (`http://127.0.0.1:23120/mcp`)** 直接连接你的个人文献知识库与逐字证据核验底座。

## 执行引擎核心特性
- **原生本地 ACP v1 调度**：自动发现并直连本机已安装的 ACP CLI（`Codex`、`Antigravity`、`DeepSeek Harness`、`Gemini`、`Claude ACP`、`OpenCode`、`Kimi`、`Qoder` 等），支持流式输出、空闲/总时长双看门狗、无人值守只读放行与写操作拦截、Windows 进程树干净回收。
- **Zotero MCP 文献知识库**：直连 `http://127.0.0.1:23120/mcp`，自动协同毫秒级全文库检索、1024 维语义向量检索、PDF 高亮/批注检索、收藏夹过滤、引文/BibTeX 导出与笔记回写；Zotero 未打开时平滑回退至插件本地项目文档库。

## 任务分诊路由表（18 项完整工具）

| 用户需求 | 首选工具调用 | 说明 |
| --- | --- | --- |
| **拉起多智能体团队实时相互沟通** | `team-chat(action="start", mode="discussion"\|"debate"\|"relay"\|"leader"\|"supervisor"\|"broadcast"\|"blind-review"\|"review"\|"ai-cross"\|"dispatch", prompt=...)` | 后台非阻塞多轮互评，支持 `poll` / `steer`（运行中实时引导） / `send`（原会话追问与 `@成员名` 定向回复） / `recovery`（断点续跑） / `stop` |
| **自主 4 阶段深度研究** | `deep-research(action="start", prompt=...)` | 规划（自动检索 Zotero MCP）→ 跨厂商并行取证 → 独立审阅与缺口补查 → 溯源综合报告；支持 `stop` / 断点 `resume` |
| **单 Agent 只读深度规划 / 审计** | `submit-plan(prompt=..., focus="plan"\|"audit"\|"explain"\|"verify")` | 严格锁定只读 `plan` 模式；用 `wait-task` 轮询产出 |
| **并行多专家只读盲审 / 对比 / 复核** | `delegate-team(mode="blind-review"\|"review"\|"cross-check"\|"debate"\|"compare"\|"split", ...)` | 隔离输入 + 注入围栏 + 自动核查厂商独立性；用 `wait-batch` 对比结果 |
| **检索 Zotero 文献、全文、批注与团队记忆** | `knowledge-query(query=..., scope="all"\|"paper"\|"session"\|"memory", collection?, yearRange?)` | 返回带 `zotero:<itemKey>` 定位与 `zotero://` 跳转链接的证据片段 |
| **Zotero 收藏夹、详情、引文导出与笔记回写** | `kb-manage(action="zotero-status"\|"zotero-collections"\|"zotero-item"\|"zotero-annotations"\|"zotero-cite"\|"zotero-write-note")` | 同时支持离线项目文档索引（`index-project` / `import-file` / `add-note` / `list-docs` / `remove-doc`） |
| **论文论断与逐字引文证据核验** | `evidence-verify(claims=[{ claim, quote?, spanIds? }])` | 诚实判定 `verified` / `partial` / `quote_mismatch` / `unverified` 并返回原文出处 |
| **共享黑板、长期记忆治理与检查点分叉** | `blackboard-manage(action="pin"\|"archive"\|"resolve"\|"memstore-consolidate"\|"memstore-reflect"\|"checkpoint-fork")` | 归档黑板至 MemStore、去重整合、生成反思、从 `rho-cp-*` 分叉新会话 |
| **全局 13 类只读观测与体检** | `workspace-inspect(kind="sessions"\|"session"\|"blackboard"\|"timeline"\|"knowledge-status"\|"library"\|"memstore"\|"research"\|"task-board"\|"attention"\|"metrics"\|"runtimes"\|"verify-commands")` | 查看团队会话、本机 ACP 运行时体检、执行指标、任务看板与项目验证命令 |

## 严格执行纪律
1. **防重复提交**：已发起的 `team-chat` / `submit-plan` / `delegate-team` / `deep-research` 必须使用对应轮询接口跟踪，绝不超时重发。
2. **安全与只读边界**：规划、盲审、复核、深度研究锁定只读 `plan` 模式，无人值守下自动拒绝写文件与破坏性命令。
3. **证据诚实性**：`evidence-verify` 与研究报告必须区分 Zotero 原文已核实片段与待核实推断，绝不编造 `itemKey`、DOI 或引文。
