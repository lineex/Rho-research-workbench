# 多智能体协作模式、深度研究与 Zotero 证据手册

本手册说明 Rho 原生多智能体执行引擎的 10 种团队协作编排、自主 4 阶段深度研究流水线，以及基于 Zotero MCP 的文献检索与证据核验规范。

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

### 跨厂商独立性建议
- 推荐跨厂商组合：`["codex", "deepseek-harness"]`、`["codex", "deepseek-harness", "antigravity"]`、`["codex", "gemini", "deepseek-harness"]`。
- 在持续讨论中，直接发送 `@Codex ...`、`@DeepSeek ...`、`@Antigravity ...` 可在保留完整群聊历史与共享黑板的前提下定向追问指定成员。

## 2. 自主 4 阶段深度研究（`deep-research`）

1. **`research-plan`**：协调人先通过 Zotero MCP 检索一手文献与批注，再制定跨厂商分工取证方案。
2. **`research-search`**：各成员按独立视角并行核查文献出处、数据口径与反例，沉淀结构化证据台账（`evidenceLedger`）。
3. **`research-review`**：独立审阅者审计证据台账，区分来源数量与独立样本；若发现决定性缺口，自动触发一轮定向补查。
4. **`research-report`**：将核心结论与 `zotero:<itemKey>` / 文件出处一一对应，保留局限性与未决问题，并自动写入会话黑板与长期记忆库（MemStore）。

## 3. Zotero MCP 文献知识库与逐字证据核验

- **默认端点**：`http://127.0.0.1:23120/mcp`（可通过 `update-settings(zoteroMcpUrl=...)` 自定义）。
- **联合检索（`knowledge-query`）**：并行结合 Zotero 全文缓存库、语义向量检索与 PDF 批注/高亮，并与多智能体历史会话及 MemStore 融合返回；支持 `collection`（收藏夹 key）与 `yearRange` 筛选。
- **逐字证据核验（`evidence-verify`）**：输入 `claims: [{ claim, quote?, spanIds? }]`，针对 Zotero 全文库与语义块诚实输出 `verified` / `partial` / `quote_mismatch` / `unverified` 判定与 `zotero://select/library/items/<key>` 直达链接。
- **Zotero 管理（`kb-manage`）**：支持 `zotero-status`、`zotero-collections`、`zotero-item`（元数据/全文预览/批注/引文）、`zotero-annotations`、`zotero-cite`（CSL/BibTeX/BibLaTeX/CSL-JSON）及 `zotero-write-note`（写回笔记）。
- **优雅降级**：若 Zotero Desktop 未打开，自动平滑切换至插件内置离线项目文档库与记忆库。

## 4. 在 Studio 中常驻工作台面板

若希望在 Rho Studio 布局中直接打开多智能体执行引擎工作台，先调用 `extension.describe` 获取 `expectedDigest`，再经 `composition.read` 与 `composition.apply` 添加：
- `component`: `"rho.extension.html"`
- `version`: `"1"`
- `bindings`: `{}`
- `props`: `{ "title": "Multi-Agent Workbench", "pluginId": "lineex.clab", "expectedDigest": "<64-char digest>", "entryId": "workbench" }`
