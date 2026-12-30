# Clab 多智能体协作插件 · Clab for Rho

`lineex.clab` · `1.0.1` · [MIT](LICENSE) · [English](#english) · [返回工作台](../../README.md)

本目录是 Rho 的可选插件，包含工作台视图、路由 Skill 和 ACP 对话程序。[Clab](https://github.com/Rimagination/clab) 及其模型客户端需要单独安装并配置。本插件不随 Rho 自动启用。

## 选择入口

- **在原 Rho 对话里按需协作**：启用插件，连接 Clab 的 A2A 节点，再新建支持 Rho 工具的 Agent 对话。[路由 Skill](SKILL.md) 提示 Agent 直接处理简单问题，复杂规划、方案比较、盲审和知识查证按需委派。是否调用取决于 Agent、权限和连接状态。
- **打开插件面板**：在本机 **插件 → Clab 多智能体工作台** 中检查连接、选择成员、派发任务、查看进度、查询知识库或检查工作区。面板可独立使用。
- **让 Clab 直接回答**：另行注册下文的 ACP 程序，然后在新对话中选择它。ACP 和 A2A 是两种接入方式；安装插件不会自动注册 ACP。

## 安装与更新 / Install and update

先按[工作台说明](../../README.md#快速开始)构建同级插件和应用，并保持示例服务运行。另开终端，**从本仓库根目录**运行。`test` 使用已构建的同级 `Rho-plugins-integrated` 中的 ACP 驱动、临时配置和模拟服务。使用其他服务时替换下列连接文件路径。

Build the sibling plugins and the app using the [quick start](../../README.en.md#quick-start). Keep the example service running. Use a second terminal **at the repository root**. Tests need the built ACP driver from the sibling `Rho-plugins-integrated` checkout; they use temporary profiles and simulated peers. Replace the connection path for a different service.

```sh
npm --prefix integrations/rho-clab-plugin ci
npm --prefix integrations/rho-clab-plugin test
node dist/cli.js plugin check ./integrations/rho-clab-plugin
```

首次安装 / First installation:

```sh
node dist/cli.js plugin add ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
node dist/cli.js plugin list --connection ../trial-state/connection.json
```

已有 `lineex.clab` 时用更新命令代替 `add`，再重开面板。若处于禁用状态，在插件页启用。
For an existing installation, use `update` instead of `add`, then reopen the panel. Enable it in Plugins if disabled.

```sh
node dist/cli.js plugin update lineex.clab --source ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
```

## 连接与使用

1. 启动 Clab Desktop，确认成员已登录、能独立回答。在 Clab 中打开 A2A 节点，再在 Rho 插件面板点 **一键同步本机 Clab A2A**。确认目标节点、默认 Agent 和团队。这个操作会更新本机插件配置，令牌由主机直接读取。不要把令牌粘贴进对话。
2. 分别检查 A2A 与 Workspace 的状态。本机 Workspace 可通过 Clab 数据目录中的 `harness-token.json` 发现；自定义目录可在启动前设置 `CLAB_DATA_DIR`。A2A 在线不代表工作区或每个成员在线。仅回环地址支持 HTTP；远端使用 HTTPS。
3. 新建普通 Rho 对话，试问：“请用 Clab 只读比较两个分析方案，列出各自的假设和缺失数据处理差异。”在任务面板核对成员和结果。遇到超时，按已有任务 ID 继续查询，不重新提交。
4. 如需原生对话，在 **Agents → 添加 Agent** 中指定程序 `node`，唯一参数填 `integrations/rho-clab-plugin/bin/clab-acp.mjs` 的**绝对路径**。Windows 也可用 `bin/clab-acp.cmd`，默认从 PATH 找 Node，`RHO_NODE` 可指定可执行文件。保留源码目录和依赖；移动目录后更新注册命令。
5. 在 Clab 对话输入 `/status`、`/agents` 核对连接与成员，再试 `/kb 研究设计`、`/compare 问题`、`/blind-review 材料` 或 `/cross-check 结论`。

**调度与权限**：工作区每轮重新核对成员。普通团队仅剩一位合适成员时，优先在原群定向回答，保留原团队。缺少 Git 提交时，需要并行工作区的普通任务按顺序接力，后续成员可见前序结果。盲审或交叉复核所需成员不足时会提示，不把接力当成独立评审。只有明确未派发、已收到失败终帧且没有执行迹象时，才尝试一次单成员恢复。取消、断流或出现审批后不自动重发。

A2A 委派固定使用只读 `plan`。建议仅发送当前问题和项目路径，允许读取项目，写入或执行另行确认。ACP 可带入工作区上下文，遵循所选客户端的权限模式。请先确认材料允许发往所选节点和模型服务。只安装可信插件，主机程序拥有当前系统用户的权限。

## 14 个操作 / 14 operations

| 操作 / Operation | 用途 / Purpose |
| --- | --- |
| `status` | 探测配置、A2A 和工作区 / Probe configuration, A2A and Workspace |
| `sync-local-clab` | 从本机 Clab 同步连接 / Import local Clab pairing settings |
| `update-settings` | 调整非密钥配置 / Change non-secret preferences |
| `list-agents` | 查看成员和就绪状态 / Inspect members and readiness |
| `submit-plan` | 单人只读规划、解释或核查 / Delegate a read-only task to one agent |
| `delegate-team` | 按模式派发 1–4 个任务 / Delegate 1–4 tasks depending on the mode |
| `task-status` | 查询单个任务 / Inspect one task |
| `wait-task` | 限时等候单个任务 / Wait for one task with a timeout |
| `wait-batch` | 限时等候一批任务 / Wait for a batch with a timeout |
| `list-tasks` | 查看任务记录 / List task records |
| `cancel-task` | 请求取消任务或批次 / Request task or batch cancellation |
| `knowledge-query` | 检索知识、证据和记忆 / Query knowledge, evidence and memory |
| `workspace-inspect` | 检查本地会话、黑板和研究进度 / Inspect sessions, blackboards and research progress |
| `deep-research` | 启动、停止、恢复工作区研究 / Start, stop or resume workspace research |

团队模式 / Team modes: `compare`, `blind-review`, `review`, `cross-check`, `debate`, `split`. [协作示例 / Examples](skills/collaboration-patterns.md) · [接口清单 / Manifest](rho-plugin.json)

A2A 的 `compare`、`blind-review` 和 `debate` 至少需要两位成员。`review` 和 `cross-check` 可指定单人，但单人结果不代表多方独立验证。`split` 接受 1–4 条分工。

In A2A, `compare`, `blind-review` and `debate` require at least two agents. `review` and `cross-check` accept a single agent, but one answer is not independent corroboration. `split` accepts 1–4 assignments.

## 本机配置 / Local configuration

| 系统 / OS | 路径 / Path |
| --- | --- |
| Windows | `%APPDATA%\Rho\plugins\lineex.clab.json` |
| macOS | `~/Library/Application Support/Rho/plugins/lineex.clab.json` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/rho/plugins/lineex.clab.json` |

配置包含 `baseUrl`、`agentId`、`token`，可选 `defaultAgents`、`workspaceUrl`、`profiles`、`activeProfile`。请保护配置及同目录下的会话、批次文件，不要提交到 Git。
The configuration contains `baseUrl`, `agentId` and `token`; optional settings include `defaultAgents`, `workspaceUrl`, `profiles` and `activeProfile`. Keep it and the adjacent session and batch files private and out of Git.

## English

This optional integration provides a panel, a [routing Skill](SKILL.md) and an ACP adapter. Install [Clab](https://github.com/Rimagination/clab) and configure its model clients separately. Follow the bilingual installation commands above. Installing the plugin does not register an ACP agent.

1. **Connect.** Start Clab Desktop, sign in to each client and verify that it can answer. Enable Clab A2A. In Rho, open **Plugins → Clab Workbench** and sync local A2A settings. The host reads the pairing token directly and updates the local plugin profile. Check the destination, default agent and team. Keep tokens out of chat.
2. **Verify both services.** Workspace can be discovered through `harness-token.json` in the Clab data directory. Set `CLAB_DATA_DIR` before launch for a custom location. A healthy A2A node does not prove that Workspace or individual members are ready. HTTP is for loopback only; use HTTPS remotely.
3. **Delegate from Rho.** Start a new conversation with a tool-capable agent. The Skill suggests handling simple requests locally and delegating complex planning, comparisons, reviews and knowledge searches when appropriate. Routing depends on the agent, permissions and connectivity. Try “Use Clab to compare these analysis plans and their missing-data assumptions, read-only.” Inspect progress in the panel. Poll the existing task ID after a timeout rather than resubmitting.
4. **Chat directly.** In **Agents → Add an Agent**, use `node` with the **absolute path** to `integrations/rho-clab-plugin/bin/clab-acp.mjs` as its only argument. On Windows, `bin/clab-acp.cmd` uses Node on PATH or the executable in `RHO_NODE`. Keep the source and dependencies in place. Update the command if you move them.
5. **Check the roster.** Select Clab in a new chat. Try `/status`, `/agents`, `/kb study design`, `/compare question`, `/blind-review material` or `/cross-check claim`.

**Dispatch.** Workspace rechecks availability and permissions each turn. If only one eligible member remains for an ordinary question, the original team can receive a directed reply without changing the saved team. Without a Git commit, ordinary requests needing parallel worktrees use a serial relay. Later members see earlier answers. Independent reviews and cross-checks report insufficient membership instead of substituting a relay. A single-member retry requires explicit non-dispatch, a terminal failure and no sign of execution. Cancellation, an interrupted stream or an approval request prevents automatic replay.

**Permissions.** A2A delegation requests read-only `plan` mode. Limit automatic delegation to the question and project path, allow project reads and require separate confirmation for writes or commands. ACP can include workspace context and follows the selected client's permissions. Check data-sharing rules for the node and model provider. Only install trusted plugins: the host runs with your OS account's permissions.
