# Clab 多 Agent 协作模式与深度研究手册

本手册补充 `clab-routing`，对应 `Rimagination/clab` 的官方群聊分工规范（`docs/group-collaboration.md`）与统一知识网关。

## 1. 六种多 Agent 协作模式选型

| 模式 (`mode`) | 适用场景 | A2A 成员或分工数 | 核心输入 | 产出特点 |
| --- | --- | ---: | --- | --- |
| `compare` | 架构/实验/写作多方案择优 | 2–4 | `prompt`, `agents` | 每位成员提交独立完整方案与权衡依据 |
| `blind-review` | 论文手稿、统计分析、研究计划盲审 | 2–4（建议跨厂商） | `prompt`, `material`, `agents` | 隔离输入 + 注入围栏 + 自动核查厂商独立性 |
| `review` | 论文或报告分维度深度审校 | 1–4 | `prompt`, `material`, `agents` | 按成员顺序分配事实、结构、语言、复现角色，每人一个维度 |
| `cross-check` | 关键结论、数据口径、代码方案独立复核 | 1–4（建议异厂） | `prompt`, `material`, `criteria` | 产出 `pass / issues / unverified` 判定与证据缺口 |
| `debate` | 路线分歧、风险压力测试、方法学取舍 | 2–4 | `prompt`, `agents` | 自动分配推进方/质疑方/方法学/收敛边界视角 |
| `split` | 多个低耦合模块并行调研或审计 | 1–4 | `assignments: [{ agentId, role, prompt }]` | 各自负责明确子边界，结果统一归集到同一 `batchId` |

### 跨厂商独立性建议
- 推荐跨厂商组合示例：`["codex", "claude"]`、`["codex", "claude", "gemini"]`、`["claude", "deepseek-harness", "gemini"]`。
- 当使用 `opencode` / `cursor` / `workbuddy` 等多模型 Agent 时，建议以对象形式显式指定 `model`（例如 `{ "agentId": "opencode", "model": "claude-sonnet-4-5" }`），插件会自动识别底层厂商并在 `independence` 中报告。

## 2. 统一知识网关（`knowledge-query`）

Clab 统一知识网关提供只读三源检索：
- `scope: "paper"`：已发布论文证据库（带正文引文、DOI、年份、章节与文末参考文献），可通过 `revision` 锁定历史发布快照。
- `scope: "session"`：Clab 会话知识库（可配 `kbScope`: `session | workspace | project | all`）。
- `scope: "memory"`：已激活的项目/用户长期记忆。
- `scope: "all"`：联合检索以上三源。

当配置了 `workspaceUrl` 时，插件优先走 `/api/knowledge/query` 获取完整结构化 JSON 命中与耗时统计；否则自动无缝回退至 Clab A2A 的 `knowledge_query` skill。

## 3. 工作区检查与后台深度研究（需配置 `workspaceUrl`）

配置 Clab 本地工作区地址（例如 `http://127.0.0.1:3000`）后，可额外解锁：
- `list-agents`：实时读取 Clab 各 Agent 在线状态（`ready` / `needs-auth` / `not-installed`）与模型目录计数。
- `workspace-inspect`：
  - `kind: "sessions"`（`projectOnly: true`）：查看绑定到当前 Rho 项目目录的 Clab 会话与活跃运行。
  - `kind: "session"`：读取指定 Clab 会话最近消息与群黑板。
  - `kind: "blackboard"`：查看群聊决策、未决问题与备注（可选 `withHistory: true`）。
  - `kind: "knowledge-status"`：查看论文库发布 revision、条目规模与历史快照。
  - `kind: "attention"`：查看 Clab 待人工决定的研究事项。
  - `kind: "research"`：轮询深度研究群的实时进展、研究支线（lanes）、证据来源与待答复决策。
- `deep-research`：
  - `action: "start"`：以只读 `plan` 模式启动后台独立运行的 Clab 深度研究，返回 `sessionId`。
  - `action: "stop"` / `"resume"`：停止或恢复指定研究群任务队列。

## 4. 在 Studio 中常驻工作台视图

若希望在 Rho Studio 布局中直接打开 Clab 工作台面板，先调用 `extension.describe` 获取 `expectedDigest`，再经 `composition.read` 与 `composition.apply` 添加：
- `component`: `"rho.extension.html"`
- `version`: `"1"`
- `bindings`: `{}`
- `props`: `{ "title": "Clab Workbench", "pluginId": "lineex.clab", "expectedDigest": "<64-char digest>", "entryId": "workbench" }`
