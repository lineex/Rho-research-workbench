# Rho 研究工作台：定制功能与升级核对表

这份清单记录 `lineex/Rho-research-workbench` 在上游 Rho 基础上额外开发、接入或修复的功能。**升级时按用户操作验收，而非只看旧文件是否还在。** 上游如果已实现同类功能，可以复用新实现，但须核对下列行为、已有数据和权限边界。

## 从一条回复开始分支

例如，主线正在比较各站点的骑行量，你想核对样本数，又不想打断后续分析：

1. 找到希望继承到哪一步的回复，在下方操作栏第 3 个图标（分支符号，悬停提示“创建分支”）点击展开，填入“核对各站点样本量”，点 **启动分支**。即使选的是旧回复，也只继承到该步为止的历史。已完成、失败、已停止的本地对话轮次可用；运行中、归档、外部会话和回放除外。
2. 在子分支里再建“复核缺失记录”。侧栏按真实父子关系缩进。**第 2 层分支**表示离主线两层，不是第二个孩子。同名对话也不混在一起。
3. 点顶部 **主线** 直接回到原问题，点 **父对话** 只回上一层；第一层的父对话就是主线。用 **子分支** 切换直属孩子。长回复滚动时导航仍留在顶部。展开 **研究工作树** 可查看来源、继承快照和同一主线下的其他分支。
4. 核查完毕，在子支选择来源消息，填写摘要和可选的项目相对路径，点 **提交结果给父对话**。父级在 **父级收件箱** 选择 **接纳结果** 或填写意见后 **要求修改**。接纳不会自动启动任务；仍有效的结果随父级下一条消息带入。若子支又有新消息或文件被替换，应重新提交。

![从回复创建分支、侧栏查看两级关系、顶部切换主线与父子对话的实测截图](assets/conversation-lineage.png)

**哪些内容独立？** 每条分支有自己的对话、Agent 会话和 `research/branches/<对话 ID>/` 输出目录。父级后来发的消息不会自动改写旧快照；有需要时点 **同步父对话最新上下文**，只影响之后的消息。项目文件、权限和运行中的 Notebook 仍然共享。并行试验请使用不同文件名，需要隔离计算状态时另开 Notebook 或项目。

**如何整理？** 点箭头折叠；双击或按 `F2` 改浏览器里的别名。点 `×` 只隐藏当前条目，子孙仍可访问，任务继续运行。从全部对话中重开即可恢复。归档和隐藏不同：归档后子支保留快照，父级显示不可用，恢复归档后再连接。别名存在本机浏览器，折叠和隐藏只保存在当前标签页。

**升级必测：** 旧回复建分支 → 再建孙支 → 返回父级和主线 → 折叠、重命名、隐藏、重开 → 同步快照 → 回传和审阅。重试同一请求不得重复创建，导航不得重发消息。上限为 32 层、每支 16 份快照，每份上下文 16,000 个 UTF-8 字节。更多限制见[分支说明](CONVERSATION-BRANCHES.md)。

实现入口：`web/conversation-turns.tsx`、`web/conversation-branches.tsx`、`web/conversation-navigation.tsx`、`web/project-workspaces.tsx`、`web/shell-routes.ts`、`src/conversations.ts` 和 `src/conversation-branches.ts`。升级时同时检查 `web/conversation.tsx` 的实际挂载和侧栏传入的父级 ID，仅保留组件文件不够。

## 对话中的数学公式

在问题或回答中，行内公式用 `$\tau^*\le\sigma^*$` 或 `\(\theta_{\text{play}}\)`，独立公式用 `$$…$$` 或 `\[…\]`。例如，输入 `$\Delta t > t^*-\tau^*$`，星号应显示为上标，而不是把中间的正文变成斜体。回复中的 `math` 代码围栏也会排版。要展示公式源码，请使用行内代码或普通代码块。

**升级必测：** 在中文列表里检查上下标、希腊字母、箭头以及多行对齐的分式。拖窄面板后，超长公式应在自身范围内横向滚动。切换深色模式并重开历史对话，确认公式仍然可读，**复制回答** 得到原始文本。语法错误保留原文，不猜测缺失的符号。浏览器按需从本机服务加载 KaTeX 和字体，无需外部公式服务。

实现入口：`src/agent-markdown.ts`、`web/markdown.tsx`、`web/markdown-math.tsx` 和 `web/conversation-turns.tsx`。回归测试：`test/agent-markdown.test.mjs`、`test/conversation-math.test.mjs`、`test/markdown-pane-containment.test.mjs`。

## 工作台内的功能

| 入口 | 升级后要亲自核对的行为 | 主要源码与测试 |
| --- | --- | --- |
| 语言设置、概览与便签审阅 | 中英文切换不丢草稿。任务地图、运行记录、便签审阅在原生概览与工作区中直接打开，不维护重复的顶栏「研究工作台」页面。 | `web/overview.tsx`、`web/project-notes.tsx`、`src/project-notes.ts`、`test/workbench-workflow.test.mjs` |
| 运行记录 → 导出文件 | 在原生运行详情（`RunView`）导出运行文件，新目录包含实际留存的产物与 `PROVENANCE.md`；缺失产物单独提示，不用同名当前文件代替，并支持导出后一键在 Studio 打开产物和来源记录。 | `web/shell/facts.tsx`、`src/run-export.ts`、`test/run-export.test.mjs`、`test/workbench-workflow.test.mjs` |
| 稿件、文件 → Word | 选择中文文件名的稿件；只打开不改原件。DOCX 默认修订，检查批注、接受或拒绝修订、撤销、保存冲突、重开和版本回滚。旧 DOC 在 Windows 上经桌面 Word 和 PowerShell 7 转成独立 DOCX 副本后编辑。 | `web/docx-editor.tsx`、`web/docx-review.ts`、`src/docx-state.ts`、`src/word-copy.ts`、`test/docx-review.test.mjs` |
| 插件 → 文档 → Zotero 文献库 | 人工或已连接的 Agent 按题名、作者、DOI 等检索；浏览摘要、格式化引用、导出选中条目。仅本地浏览器可把项目附件复制或链接到 Zotero。 | `src/zotero.ts`、插件仓库 `plugins/zotero/`、`test/zotero.test.mjs` |
| Zotero 全库分析 | 分页扫描全库元数据和摘要，按已扫描记录报告摘要、附件覆盖率，异常分页和详情缺失须标明不完整。可导出 JSONL。附件存在不代表可读；此流程不分析附件全文。 | 插件仓库 `test/zotero-ui.test.mjs`；[文献与写作指南](WRITING.md) |
| Notes、Markdown、DOCX 引用 | Notes 和 Markdown 在光标处插入格式化纯文本或书目；DOCX 通过桌面连接器保留 Zotero 结构化域、样式与刷新，失败时回滚。两条路径分开验收。 | 插件仓库 `plugins/markdown/src/ui.tsx`、`src/zotero-documents.ts`、`test/docx-zotero-controls.test.mjs` |
| 文件、活动输出 → 研究图像 | 打开多页 TIFF，前后翻页并核对实际像素。只在第一页做区域批注，避免将坐标贴到另一页。EPS 按需加载预览器。保留图像缩放和 Office 只读预览。 | `web/entries/media.tsx`、插件仓库 `plugins/media/`、`test/workbench-extensions.test.mjs` |
| 设置与工具 → WebDAV 同步 | 应用内配置、测试、手动或定时上传加密增量快照；恢复最新或指定版本到独立目录，原项目不被覆盖。外部注册项目要主动勾选。 | `web/webdav.tsx`、`src/webdav*.ts`、`test/webdav-ui.test.mjs`、`test/webdav-scope.test.mjs` |

**重装恢复**：同一 Windows 账号保留 Rho 用户数据时可重新加载配置。换机或清空用户数据后，需重新输入地址、账号、应用密码和原加密口令，再点 **恢复最新备份**。先独立保管口令并试恢复。这里是版本备份，不是实时双向合并。未保存的编辑、浏览器偏好、凭据、外部 Zotero 库、链接目标和插件安装包不随快照恢复。见 [WebDAV 范围](RESEARCH-WORKBENCH.md#webdav-snapshots)。

## 容易在换版本时漏掉的部分

| 所在位置 | 应单独保留或检查的内容 |
| --- | --- |
| 应用仓库 | `test/record-store.test.mjs` 检查 Windows 上项目移除、租约消失时 SQLite 句柄释放。保留中文优先的双语图文 README、`docs/assets/` 和[微信图文教程](WECHAT-ARTICLE.md)。 |
| 同级 `Rho-plugins-integrated` | 两组 `patches/rho-plugins-*.patch` 及同名 JSON。工作台补丁包括 Zotero、Markdown、媒体、中文词条、Windows 兼容和测试；R 快照视图 `rho.r.object.snapshot` 与实时对象 `rho.object` 分开。另一组保护 Codex 写入锁判断和 Antigravity 路径处理。 |
| [独立插件 `lineex.clab` 4.0.0](https://github.com/lineex/Rho-research-workbench/tree/main/integrations/rho-clab-plugin) | 源码在 `integrations/rho-clab-plugin/`，独立安装。内置原生 ACP v1 多智能体编排引擎（10 种协作模式）、4 阶段深度研究、Zotero MCP 知识库与逐字证据核验、持久化 MemStore 及运行检查点分叉，无需依赖外部 Clab 桌面端。 |
| 独立桌面端（Windows `.exe`） | 源码在 `desktop/`（`0.5.57`），打包脚本在 `scripts/build-win-desktop-release.mjs`。内置 Electron 45.8.2、Node 22.22.3、当前 Rho 工作台及 Windows `rho-core.exe`，不依赖外部浏览器。支持无边框 42px 标题栏、右上角菜单内嵌「更新」与独立更新中心窗口（查看版本与 Markdown 更新说明、自动检查/后台下载、SHA-256 校验与一键安装）、Windows 系统托盘（动态状态提示、点击秒呼、关闭最小化到托盘开关、托盘右键菜单与退出无残留图标）、主题与语言同步、本地回环剪贴板与文件导出下载、原生右键菜单、子窗口弹出及服务重启/日志入口。 |
| Clab 原生对话 | 保留 `bin/`、`lib/acp-bridge.mjs` 和 `lib/dispatch.mjs`。在临时项目复测旧团队仅一人可用时原群定向回复、无 Git 提交时顺序接力、独立评审人数不足时提示，以及断流或审批后不自动重发。迁移源码后更新 ACP 绝对路径。 |
| Windows 启动环境 | 本地 `Start-Rho.ps1`、`Test-Rho.ps1`、`work/rho-env.ps1`、启动脚本、桌面快捷方式和图标不随主仓库自动安装。检查启动目标、Node、Core、R、Python 和状态目录，分别验证日常工作台和示例。 |

## 下次更新怎么做

1. **先备份。** 保存编辑，分别检查应用和插件的 `git status -sb`，为两边已提交的版本建备份分支。另存未提交改动、仓库之外的插件、启动配置、项目和状态数据；备份分支不包含这些内容。不要把凭据或研究数据提交到 Git。
2. **核实来源。** 用 `git remote -v` 确认目标。本机应用的 `origin` 是上游，`research-workbench` 才是自己的仓库。若从自己的 GitHub 仓库新克隆，应使用另设的上游远端名。对两个上游显式抓取 `main`，避免只取到历史标签：

   ```sh
   git fetch origin refs/heads/main:refs/remotes/origin/main
   git -C ../Rho-plugins-integrated fetch origin refs/heads/main:refs/remotes/origin/main
   ```

3. **合并并核对。** 在集成分支逐项移植行为，特别检查路由、侧栏、Agent 权限、共享文档和插件注册。按 `components.json` 选 Core 和插件基线。只改协议源并重新生成，勿手改 `protocol/` 或生成的 TypeScript。保留本页列出的用户操作，即使上游改了文件名。
4. **验证可重装。** 更新插件补丁与每个文件的前后哈希后，在全新的同级插件目录按[源码安装顺序](RESEARCH-WORKBENCH.md#local-source-selection)应用两份补丁。重复执行应通过；目标文件已改动时应停下并列出差异。核对补丁还原的 Git 文件树与审过的集成树。先构建插件，再构建应用。
5. **运行回归。** 使用项目支持的 Node、Rscript、Core 和 Chromium。Windows 可用 `npm.cmd`。在应用目录执行以下命令。GitHub 的 Windows 源码测试也会运行 `test:custom-features`；合并上游时检查 `.github/workflows/ci.yml` 是否仍先应用两份插件补丁，再构建和测试。

   ```sh
   npm run build
   npm run check:contracts
   npm run test:contracts
   npm run check:pack
   npm run test:custom-features
   npm --prefix integrations/rho-clab-plugin ci
   npm --prefix integrations/rho-clab-plugin test
   node dist/cli.js plugin check ./integrations/rho-clab-plugin
   npm run docs:build
   npm run docs:check
   ```

6. **确认运行版再切换。** 在临时项目用 `node dist/cli.js` 验收，核对版本和页面。专项测试使用临时服务及模拟对端，不代替真实 Word、Zotero、WebDAV 或 Clab 验收。等活动会话结束、保存数据后再切换工作台；若失败，切回两边匹配的备份版本并重建，保留现场和新数据。每新增一项定制，同步补充本页和回归测试。
