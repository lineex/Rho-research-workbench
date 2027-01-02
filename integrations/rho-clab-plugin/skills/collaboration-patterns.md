# 多智能体协作模式、可复现实验与 Zotero 证据手册

本手册说明 Rho 原生多智能体执行引擎（`v5.0`）的 10 种团队协作编排、高可靠调度护栏、可复现实验 DAG 流水线、自主深度研究与勘误修订，以及基于 Zotero MCP 的文献检索与证据核验规范。

## 1. 实时多智能体互评模式（`team-chat`）

| 模式 (`mode`) | 适用场景 | 编排流程 |
| --- | --- | --- |
| `discussion` | 开放式科研探讨、方案头脑风暴（默认推荐） | 首轮独立思考 → 多轮互相点名质询与立场修正 → 协调人归纳共识、反例与未决分歧 |
| `debate` | 路线分歧、方法学取舍、风险压力测试 | 正方立论 → 反方质询 → 第二轮交锋修正 → 中立主审裁决与检验条件 |
| `relay` | 复杂文档/代码/分析方案逐步深化 | 成员按顺序逐棒接力，沿用已确认事项并推进未完成部分，遇中断保留前序产出 |
| `leader` | 需拆解为多模块并行执行再合并的任务 | 主控拆解子任务与验收点 → 成员并行执行 → 主控整合交付 |
| `supervisor` | 对质量与验收有严格要求的多人任务 | 主控拆解与定标准 → 成员执行 → 独立成员验收评分（不通过时自动定向返工一次）→ 主控汇总 |
| `broadcast` | 多模型横向方案对比 | 所有成员独立提交完整方案，互不干扰，便于并排择优 |
| `blind-review` | 论文手稿、统计方法、实验设计盲审 | 隔离输入 + 注入围栏 + 自动核查底层厂商独立性 |
| `review` | 论文与技术报告分维度精审 | 并行分配「事实评审 / 结构评审 / 语言评审 / 复现边界评审」四维审稿人 |
| `ai-cross` | 关键结论、公式与代码的跨厂商复核 | 执行者交付带依据的候选产出 → 异厂审校者只读核验并返回 `pass / issues / unverified` 判定 |
| `dispatch` | 简单与复杂任务混合的日常对话 | 简单问题或 `@成员名` 点名由单专家直答；复杂多视角任务自动召集团队互评收敛 |

### 执行引擎护栏与治理特性
- **角色上下文装配与不可信交接隔离**：每轮按成员角色裁剪指令，所有上游成员输出包裹在 `<handoff from="..." untrusted="true">` 内，防止外部文档提示注入；上游失败时显式传播失败声明，禁止下游编造缺失结果。
- **首字超时护栏与零产出故障转移**：仅在 `firstTokenSeen === false` 时允许握手重连、覆盖模型回退或只读成员故障转移；一旦产生可见输出或工具活动，绝不重放。
- **任务要点与约束保留压缩**：自动提炼初始目标、用户补充/实时引导、已定决策与未决问题；多轮压缩上下文时始终置顶保留这些约束。
- **可选自动验收（`autoVerify`）**：开启后在非评审模式结束时自动由跨厂商成员执行一次只读独立验收（绝不重复验收 `ai-cross` / `blind-review` / `review` / `supervisor`）。

## 2. 可复现本地实验 DAG（`experiment-run`）

在项目根目录创建 `research-experiment.json`：
```json
{
  "data": [{ "id": "cohort", "path": "data/cohort.csv" }],
  "steps": [
    {
      "id": "fit",
      "script": "scripts/fit.py",
      "inputs": ["cohort"],
      "outputs": [{ "id": "summary_tbl", "path": "results/summary.csv", "kind": "table" }]
    }
  ]
}
```
- `experiment-run(action="validate")`：只读校验相对路径安全、DAG 拓扑无环、输入文件存在与本机 `Rscript` / `python` 运行时可用性。
- `experiment-run(action="run", mode="dependency")`：按 `(步骤声明 + 脚本 SHA-256 + 运行时指纹 + 输入 SHA-256)` 缓存命中；仅重跑变动步骤及其下游，自动保存断点检查点与表格前 3600 字节摘要。
- 所有产物获得稳定引用编号 `[[A-<OUTPUT_ID>]]`，可在深度研究中直接引用与核对。

## 3. 自主深度研究、快速引证与勘误修订（`deep-research`）

1. **`depth="deep"`（默认 4 阶段）**：`research-plan`（自动检索 Zotero MCP + 本地知识库 + 已验证实验产物构建 `[[S#]]` / `[[A-...]]` 证据登记表）→ 并行 `research-search` → 独立 `research-review`（含缺口自动补查）→ `research-report`（自动运行 `citationAudit` 引用完整性审计并归档记忆）。
2. **`depth="quick"`（快速引证）**：当 Zotero MCP / 本地知识库 / 实验产物已提供足够证据（≥2 条）时，单步生成严格带 `[[S#]]` / `[[A-...]]` 引用的简答。
3. **`action="revise"`（非破坏性勘误修订）**：指出数据或论断更正后，完整保留初稿原件，追溯受影响的计算/比较/结论，补充核查 Zotero MCP 并生成版本化修订稿（`revisions[]`）。

## 4. 只读磁盘文件落地核对（`workspace-inspect(kind="file-evidence")`）

向 `fileClaims` 传入声明的文件写入/修改记录（`path`、`kind: "write" | "edit" | "exists"`、`oldText`、`newText`、`content`），只读比对磁盘真实内容，保守判定 `landed` / `landed_then_modified` / `not_landed` / `ambiguous` / `missing` / `ephemeral` / `skipped`，杜绝“声称已修改但磁盘未落地”。

## 5. Zotero MCP 文献知识库与逐字证据核验

- **默认端点**：`http://127.0.0.1:23120/mcp`（可通过 `update-settings(zoteroMcpUrl=...)` 自定义）。
- **联合检索（`knowledge-query`）**：融合 Zotero 全文库、语义向量、PDF 批注、团队历史会话与长期记忆库，支持收藏夹与年份区间过滤。
- **逐字证据核验（`evidence-verify`）**：针对 Zotero 全文与语义块返回 `verified` / `partial` / `quote_mismatch` / `unverified` 与 `zotero://` 直达链接。
