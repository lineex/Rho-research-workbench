# Rho 原生多智能体执行引擎插件 (`lineex.clab` v5.0.0)

面向 Rho 的**原生多智能体执行引擎与科研协作工作台**。插件内置零依赖 ACP v1 多智能体调度内核，直接驱动本机已安装的 AI CLI（Codex、Antigravity、DeepSeek Harness、Gemini、Claude ACP、OpenCode、Kimi 等），提供高可靠护栏与遥测、可复现本地 R/Python 实验 DAG 引擎、带引用审计与非破坏性勘误修订的自主深度研究、只读磁盘文件落地核对器，并直连本机 **Zotero MCP (`http://127.0.0.1:23120/mcp`)** 实现文献全文/语义检索与逐字证据核验。

## 核心能力（v5.0）

### 1. 高可靠原生 ACP v1 多智能体执行引擎
- **自动 CLI 发现与运行时体检**：读取本机 Rho Agent 配置与 PATH/用户目录，自动识别可用 ACP CLI、默认模型、可用模型列表、厂商归属与权限能力（绝不递归调用自身，绝不泄露 API Key 或令牌，并自动清理宿主不安全的 `NODE_TLS_REJECT_UNAUTHORIZED=0` 继承）。
- **首字超时护栏 + 零产出自动恢复 + 只读故障转移**：独立守卫 `session/prompt → 首个流事件` 窗口，实时统计 `firstTextMs`（p50/p95）与 `tokensPerSecond` 输出速率；严格遵守“已有可见产出绝不重放”纪律，仅在零产出握手超时或覆盖模型挂起时自动恢复，在只读模式下支持跨成员故障转移。
- **角色上下文装配 + 不可信 `<handoff>` 隔离 + 任务要点压缩**：为每个成员装配按阶段裁剪的职责前缀，所有上游输出包裹防注入数据围栏并显式传播失败声明；自动蒸馏初始目标、用户更正、实时引导、已定决策与未决问题，长会话压缩时优先保留全部约束。
- **10 种实时多轮互评编排 (`team-chat`)**：`discussion`、`debate`、`relay`、`leader`、`supervisor`、`broadcast`、`blind-review`、`review`、`ai-cross`、`dispatch`；支持运行中 `steer`、原会话追问与 `@成员名` 定向回复、统一 `answerLanguage`（`auto / zh / en`）、可选跨厂商 `autoVerify` 自动验收、检查点分叉与断点续跑。

### 2. 可复现本地实验 DAG 引擎 (`experiment-run`)
- 解析项目内声明式 `research-experiment.json`（支持 R `.R` 与 Python `.py` 脚本，隔离暂存 `Rscript --vanilla` / `python -I`）。
- 基于 SHA-256 内容寻址缓存库（`blobs/<sha256>`）：`mode="dependency"` 自动跳过未变动步骤、仅增量重跑受影响下游，`mode="full"` 全量复现；支持断点续跑、表格前 3600 字节摘要抽取与 `[[A-<ID>]]` 产物引用编号。

### 3. 自主深度研究、快速引证与勘误修订 (`deep-research`)
- 自动合并 Zotero MCP 文献库、本地知识库与已验证实验 DAG 产物构建统一证据登记表（`[[S#]]` / `[[A-...]]`）。
- 支持 `depth="deep"`（4 阶段跨厂商并行取证 + 独立审阅与缺口补查）与 `depth="quick"`（证据充足时单步带引用简答）。
- 生成报告后自动执行确定性 `citationAudit` 引用完整性审计；支持 `action="revise"` 保留原稿并生成版本化勘误修订稿。

### 4. Zotero MCP 文献知识库与双层证据核验 (`knowledge-query` / `kb-manage` / `evidence-verify` / `file-evidence`)
- 默认直连 `http://127.0.0.1:23120/mcp`，联合检索全文缓存、语义向量、PDF 批注与团队记忆，离线时平滑回退本地文档库。
- `evidence-verify` 核验论文论断与逐字引文；`workspace-inspect(kind="file-evidence")` 只读核对磁盘真实文件变更状态（`landed` / `not_landed` / `missing` 等）。

### 5. 原生对话面板集成（ACP）
- 在 Rho 对话面板直接选择多智能体执行引擎入口（Windows 为 `bin/clab-acp.cmd`，Node 为 `bin/clab-acp.mjs`）。
- 支持自然语言自动拉起多智能体互评团队，以及 `/team`、`/discussion`、`/debate`、`/relay`、`/leader`、`/supervisor`、`/compare`、`/blind-review`、`/review`、`/cross-check`、`/research`、`/experiment`、`/kb`、`/verify`、`/board`、`/agents`、`/status` 全部快捷指令与 `Language` / `Mode` / `Permission` / `Engine` 快捷选项。

## 本地数据存储路径
- **Windows**：`%APPDATA%\Rho\plugins\`（包含 `lineex.clab.json`、`standalone-sessions/`、`standalone-tasks/`、`standalone-research/`、`standalone-experiments/`、`standalone-data/`）
- **macOS / Linux**：`~/Library/Application Support/Rho/plugins/` 或 `${XDG_CONFIG_HOME:-~/.config}/rho/plugins/`

## 验证与测试

```powershell
# 运行全部单元测试
npm test

# Rho 静态清单 + 运行时干跑校验
node D:\software\Rho\work\rho-integrated-0.5.38\dist\cli.js plugin check .
```
