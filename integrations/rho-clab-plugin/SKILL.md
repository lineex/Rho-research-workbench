# Clab 智能协作与自动启用指南（`lineex.clab`）

本 Skill 已由 Rho 在新建智能体对话时**自动注入**。当 `lineex.clab` 处于启用状态时，你无需等待用户手工打开插件页面，即可通过 Rho 内置 MCP 工具 `rho_call` 自动调用 Clab 协作网络。

## 1. 何时自动启用（任务分诊）

把 Clab 作为**复杂任务、独立盲审、多方案对比、跨厂商复核与本地知识查证**的只读协作外脑，而不是简单问答的必经中转：

- **留在 Rho 本地直接完成（不委派）**：单一事实问答、简短解释、单文件局部修改、或明确的一步操作。
- **自动触发单 Agent 只读委派（`submit-plan`）**：满足以下至少两项时自动考虑调用：
  1. 涉及多个文件/模块的架构、依赖或重构分析；
  2. 需要 3 个以上相互依赖步骤的规划或排障；
  3. 需要系统性只读代码/方法学缺陷审计（`focus: "audit"` / `"explain"` / `"verify"`）。
- **拉起多智能体团队进行真实相互沟通（`team-chat` — 首选！）**：
  当用户希望**拉起一个多智能体 team 相互沟通、互相辩论、接力互评或主控督导协作**（而不是各自孤立作答）时，**直接调用 `operation: "team-chat"`**（走 Clab Desktop 真实群聊编排引擎 `/api/group-chat`，成员互相看到彼此发言、共享黑板、支持多轮追问）：
  - 正反两轮互辩 + 中立裁判收敛 → `action: "start", mode: "debate"`（默认；自动选本机全部就绪跨厂商 Agent，无需手工填未就绪成员）
  - 顺序接力互评（第 1 棒 → handoff 给第 2 棒深化批判 → 第 3 棒定稿）→ `action: "start", mode: "relay"`
  - 主控拆解分工 → 成员执行 → 主控整合汇总 → `action: "start", mode: "leader"`
  - 督导拆解定验收标准 → 执行 → 验收不通过打回返工 → 汇总 → `action: "start", mode: "supervisor"`
  - 轮询团队最新发言与黑板 → `action: "poll", teamRunId: "<返回的teamRunId>", waitMs: 12000`
  - 向同一个团队继续追问（或 `@某成员`）→ `action: "send", sessionId: "<返回的sessionId>", prompt: "..."`
  - 中止团队运行 → `action: "stop", teamRunId: "<teamRunId>"`
- **自动触发多 Agent 独立并行盲审/对比（`delegate-team`）**：
  - 需横向比较多种方案 → `mode: "compare"`（2–4 位 Agent）
  - 审阅论文手稿、研究计划、统计报告且要求隔离独立客观 → `mode: "blind-review"`（隔离输入 + 厂商独立性核查）
  - 按事实/结构/语言/复现分维度深审 → `mode: "review"`
  - 核验关键结论、数据口径或代码方案真伪 → `mode: "cross-check"`（输出 `pass | issues | unverified`）
  - 仅需一次性多视角对照（不互相看见）→ `mode: "debate"`
  - 可拆成 2–4 个低耦合子模块并行调研 → `mode: "split"`（传 `assignments`）
- **自动检索 Clab 知识库（`knowledge-query`）**：涉及用户在 Clab 中沉淀的论文证据（带引文与 revision）、会话知识或长期记忆。
- **用户显式点名时立即执行**：只要用户提到“用 Clab / 拉起多智能体 team / 让多个 Agent 互相沟通/讨论/辩论 / 盲审 / 跨厂商复核 / 查 Clab 知识库”，跳过门槛直接执行（涉及“相互沟通 / 讨论 / 辩论 / 接力 / 督导”优先用 `team-chat`）。

## 2. 零猜测 MCP 调用方式（`rho_call`）

Rho 已为本会话预授权并预热 `extension.describe`、`extension.content`、`extension.call`、`extension.read`。

- **一步直调（首选）**：若本手册上方标题已附带 `Current expectedDigest`，直接把它填入 `extension.call` 的 `expectedDigest` 字段即可（无需先调 `extension.describe`）。若遇到 digest 过期提示，再调一次 `extension.describe({ pluginId: "lineex.clab" })` 刷新。
- **获取/刷新插件摘要（备用）**：
```json
rho_call({
  "operation": "extension.describe",
  "input": { "pluginId": "lineex.clab" }
})
```

### 探活与协作调用（`extension.call`）
首次在本会话决定委派前，先发一次轻量只读探活（不写持久回执）：
```json
rho_call({
  "operation": "extension.call",
  "input": {
    "pluginId": "lineex.clab",
    "expectedDigest": "<标题中提供的64位digest>",
    "operation": "status",
    "input": { "probe": true },
    "changeId": "clab-status-1"
  }
})
```

- **自动发现本机 Clab 工作区**：当本机 Clab Desktop 正在运行时，插件会自动从本机 `harness-token.json` 发现最新工作区端口（零配置、不暴露令牌），可直接驱动 `list-agents`、`knowledge-query`、`workspace-inspect` 与 `deep-research`。
- **离线静默回退（重要）**：若 `status` 返回 `configured: false` 或 `a2a.reachable: false`（或 `authStatus: "unauthorized"`），**不要中断或卡住用户任务**：若 `workspace.reachable: true` 仍可使用知识库检索与工作区检查；其余任务直接在当前 Rho 会话完成，仅在末尾用一句话提示“Clab A2A 尚未连接/已离线，可在 Plugins → Clab 多智能体工作台一键同步本机配置”。若为用户显式点名调用 Clab，则明确告知原因与配置路径。
- **在线自动委派示例**：
  - **拉起多智能体团队相互沟通（首选）**：
    ```json
    rho_call({
      "operation": "extension.call",
      "input": {
        "pluginId": "lineex.clab",
        "expectedDigest": "<标题中提供的64位digest>",
        "operation": "team-chat",
        "input": {
          "action": "start",
          "mode": "debate",
          "prompt": "请各位成员围绕该研究/架构方案展开两轮互评辩论并收敛共识"
        },
        "changeId": "clab-team-start-1"
      }
    })
    ```
  - 轮询团队最新发言与黑板：`operation: "team-chat"`, `input: { "action": "poll", "teamRunId": "<返回的teamRunId>", "waitMs": 12000 }`
  - 向同一团队发送追问：`operation: "team-chat"`, `input: { "action": "send", "sessionId": "<返回的sessionId>", "prompt": "请针对第二点分歧继续深入讨论" }`
  - 停止团队讨论：`operation: "team-chat"`, `input: { "action": "stop", "teamRunId": "<teamRunId>" }`
  - 列出近期团队会话：`operation: "team-chat"`, `input: { "action": "list", "limit": 10 }`
  - 单 Agent 只读规划：`operation: "submit-plan"`, `input: { "prompt": "...", "focus": "plan", "agentId": "codex", "contextFiles": ["src/main.R"] }`
  - 多 Agent 独立盲审：`operation: "delegate-team"`, `input: { "mode": "blind-review", "prompt": "...", "material": "...", "agents": ["codex", "claude"] }`
  - 并行轮询批次：`operation: "wait-batch"`, `input: { "batchId": "<返回的batchId>", "timeoutMs": 12000 }`
  - 轮询单个任务：`operation: "wait-task"`, `input: { "taskId": "<返回的taskId>", "timeoutMs": 12000 }`
  - 中止不需要的任务：`operation: "cancel-task"`, `input: { "batchId": "<batchId>" }` 或 `{ "taskId": "<taskId>" }`
  - 检索 Clab 知识库：`operation: "knowledge-query"`, `input: { "query": "...", "scope": "all", "limit": 8 }`
  - 查看 Agent 名册：`operation: "list-agents"`, `input: {}`
  - 检查工作区/深度研究（需 `workspace.reachable: true`）：`workspace-inspect`（`sessions` / `session` / `blackboard` / `knowledge-status` / `attention` / `research`）与 `deep-research`（`start` / `stop` / `resume`）。

## 3. 安全与诚实边界（硬性约束）

1. **只读 `plan` 锁定**：`submit-plan`、`delegate-team` 与 `deep-research` 恒定以只读 `plan` 模式运行，绝不请求写入或命令执行权限。
2. **令牌零暴露**：禁止向用户索取、或在对话/参数/日志中打印 Bearer token 或 `x-clab-token`。
3. **禁止重复提交**：提交返回 `taskId` / `batchId` 后，超时未完成只能继续调用 `wait-task` / `task-status` / `wait-batch` 或 `cancel-task`，绝不得重复提交同一任务；`extension.call` 对写操作保持稳定 `changeId`。
4. **诚实标注来源与独立性**：向用户汇报时明确区分哪些结论来自 Clab（及具体 Agent/模型）、哪些已在 Rho 本地独立验证；不得把只读计划称为已执行/已测试；若返回 `independence.warning`（同厂或未核实厂商），必须如实披露。
5. 需要更详细的 6 种模式模板、跨厂商选人策略与 Studio 视图挂载方法时，可通过 `extension.content(pluginId="lineex.clab", expectedDigest="<digest>", kind="skill", entryId="clab-collaboration-patterns")` 按需读取第二份手册。
