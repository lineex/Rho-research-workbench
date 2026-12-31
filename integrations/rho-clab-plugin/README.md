# Rho 原生多智能体执行引擎插件 (`lineex.clab` v4.0.0)

面向 Rho 的**原生多智能体执行引擎与科研协作工作台**。插件内置零依赖 ACP v1 多智能体调度内核，直接驱动本机已安装的 AI CLI（Codex、Antigravity、DeepSeek Harness、Gemini、Claude ACP、OpenCode、Kimi 等），并直连本机 **Zotero MCP (`http://127.0.0.1:23120/mcp`)** 实现文献全文/语义检索与逐字证据核验。

## 核心能力

### 1. 原生 ACP v1 多智能体执行引擎
- **自动 CLI 发现与运行时体检**：读取本机 Rho Agent 配置与 PATH/用户目录，自动识别可用 ACP CLI、默认模型、可用模型列表、厂商归属与权限能力（绝不递归调用自身，绝不泄露 API Key 或令牌）。
- **弹性流式调度**：支持流式文本与工具事件透传、空闲与总时长双看门狗、无人值守只读工具自动放行与写操作自动拦截、Windows 安全命令转义及进程树干净清理。
- **10 种实时多轮互评编排 (`team-chat`)**：
  - `discussion`（自由讨论：独立思考 → 相互质询回应 → 共识收敛）
  - `debate`（正反两轮互辩 + 中立主审裁决）
  - `relay`（顺序接力深化）
  - `leader`（主控拆解分工 + 并行执行 + 汇总）
  - `supervisor`（主控分工 + 独立验收评分 + 精准返工 + 汇总）
  - `broadcast`（并行独立方案对比）
  - `blind-review`（跨厂商隔离盲审 + 注入围栏）
  - `review`（事实 / 结构 / 语言 / 复现分维度评审）
  - `ai-cross`（跨厂商交叉复核）
  - `dispatch`（简单问题或 `@成员名` 单人直答 / 复杂议题自动召集团队互评）
- **交互式控制**：后台非阻塞运行、运行中实时引导（`steer`）、原会话追问与 `@成员名` 定向回复（`send`）、每轮自动保存检查点（`rho-cp-*`）与中断断点恢复（`recovery`）。

### 2. 自主 4 阶段深度研究 (`deep-research`)
- `research-plan`（自动先查 Zotero MCP 文献库）→ 并行 `research-search`（沉淀结构化证据台账）→ 独立 `research-review`（发现缺口自动定向补查）→ `research-report`（溯源报告并沉淀至黑板与记忆库）；支持后台 `stop` 与断点 `resume`。

### 3. Zotero MCP 文献知识库与逐字证据核验 (`knowledge-query` / `kb-manage` / `evidence-verify`)
- 默认直连 `http://127.0.0.1:23120/mcp`（可通过设置调整 `zoteroMcpUrl`）：
  - 并行融合 Zotero 全文缓存库、语义向量库、PDF 高亮/批注以及多智能体历史会话与长期记忆库；支持收藏夹与年份区间过滤。
  - `evidence-verify` 逐条核验文稿论断与逐字引文，输出 `verified` / `partial` / `quote_mismatch` / `unverified` 与 `zotero://` 直达链接。
  - `kb-manage` 支持浏览收藏夹、查看文献详情/全文/批注、导出 CSL/BibTeX 引文、写回 Zotero 笔记，以及离线项目文档索引回退。

### 4. 共享黑板、长期记忆治理与检查点分叉 (`blackboard-manage`)
- 支持钉选决策/未决/备注（`pin`）、归档至本地持久化记忆库 MemStore（`archive`）、冲突裁决（`resolve`）、相似度去重整合（`memstore-consolidate`）、反思提炼（`memstore-reflect`）及从任意检查点分叉新会话（`checkpoint-fork`）。

### 5. 原生对话面板集成（ACP）
- 在 Rho 对话面板直接选择多智能体执行引擎入口（Windows 为 `bin/clab-acp.cmd`，Node 为 `bin/clab-acp.mjs`）。
- 支持自然语言自动拉起多智能体互评团队，以及 `/discussion`、`/debate`、`/relay`、`/leader`、`/supervisor`、`/compare`、`/blind-review`、`/review`、`/cross`、`/kb`、`/verify`、`/board`、`/agents`、`/status` 等全部快捷指令。

## 本地数据存储路径
- **Windows**：`%APPDATA%\Rho\plugins\`（包含 `lineex.clab.json`、`standalone-sessions/`、`standalone-tasks/`、`standalone-research/`、`standalone-data/`）
- **macOS / Linux**：`~/Library/Application Support/Rho/plugins/` 或 `${XDG_CONFIG_HOME:-~/.config}/rho/plugins/`

## 安全边界
- 规划、盲审、复核与深度研究锁定只读 `plan` 模式，无人值守下自动拒绝文件写入与破坏性命令。
- Zotero MCP 等外部端点仅允许本机回环 HTTP 或远端 HTTPS，严禁 URL 内嵌凭据，所有日志与返回结果严格脱敏。

## 验证与测试

```powershell
# 运行全部单元测试
npm test

# Rho 静态清单 + 运行时干跑校验
node D:\software\Rho\work\rho-integrated-0.5.38\dist\cli.js plugin check .
```
