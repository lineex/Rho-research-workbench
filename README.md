# Rho 研究工作台

<div align="center">
  <img src="desktop/icon.svg" alt="Rho" width="72" />
  <p><strong>从第一条研究问题，到最后一次稿件修订。</strong></p>
  <p><a href="README.en.md">English</a> · <a href="#快速开始">快速开始</a> · <a href="docs/WECHAT-ARTICLE.md">图文教程</a> · <a href="docs/CUSTOM-FEATURES.md">定制功能与升级清单</a> · <a href="docs/README.md">文档索引</a></p>
</div>

Rho 把对话、分析脚本、数据表、图形、文献和稿件放在同一个本地项目里。你可以从一条旧回复另开分支，核对数据后把结果交回主线；下次打开项目时，仍能查到这张表来自哪次运行、谁审阅了它、还有什么问题没解决。

本仓库是基于 [Rho](https://github.com/YuLab-SMU/Rho) 的**研究工作台源码整合版**，含配套插件补丁和可选的 Clab 插件。它与上游 npm 包不同，也不是桌面安装包。界面支持简体中文和英文。

![共享单车示例项目概览：左侧为研究对话，中间为问题、数据表和项目记录](site/content/public/shots/overview.png)

*示例项目 City bike-share demand：先看问题和已有结果，再选择从哪里继续。*

## 这个版本增加了什么

| 你想做的事 | 从这里开始 |
| --- | --- |
| 在主线之外复核一个问题 | [对话分支](#对话分支)：从任意已结束的回复建分支，返回父级审阅 |
| 找到一张表的来源 | [研究工作台](#研究工作台)：查看任务、运行和输出，连同来源记录一起导出 |
| 查文献、插引用、修订稿件 | [Zotero 与 Word](#zotero-与-word)：检索、全库覆盖率、DOCX 修订和批注 |
| 请多位 Agent 比较方案 | [Clab 协作](#clab-协作)：按需委派、独立评审、知识检索和原生对话 |
| 换机或重装后找回项目 | [WebDAV 备份与恢复](#webdav-备份与恢复)：加密增量快照，恢复到独立副本 |

## 快速开始

### 1. 准备环境

基础构建需要 Git 和 Node.js：22.x 至少 `22.22.3`，24.x 至少 `24.15.0`，或 26.x。Windows PowerShell 若拦截 npm 脚本，请用 `npm.cmd`。以下命令从一个空的父目录开始。

按需安装运行环境：R Notebook 需要 R 和 `jsonlite`，Python 分析需要 Python；智能体对话需要相应的本机客户端和登录配置。打开工作台不要求安装 Core；托管运行和 Host 活动需要匹配的 [Rho Core](https://github.com/YuLab-SMU/Rho-core)。可用 `RHO_RSCRIPT`、`RHO_PYTHON`、`RHO_CORE_BINARY` 指定可执行文件，详见[运行参考](docs/HEADLESS.md)。

### 2. 克隆并构建

两个仓库必须是**同级目录**。插件目录名是 `Rho-plugins-integrated`。先切换到 [`components.json`](components.json) 指定的插件提交，应用两份补丁，再按顺序构建。

```sh
git clone https://github.com/lineex/Rho-research-workbench.git Rho-research-workbench
git clone https://github.com/YuLab-SMU/Rho-plugins.git Rho-plugins-integrated
git -C Rho-plugins-integrated switch --detach 8b2516b22c9e5a5486740224b51351951942e907
cd Rho-research-workbench
node scripts/setup/apply-plugins-patch.mjs
node scripts/setup/apply-codex-writer-lock-patch.mjs
npm --prefix ../Rho-plugins-integrated ci
npm --prefix ../Rho-plugins-integrated run build
npm ci
npm run build
npm run check:contracts
npm run check:pack
```

两份脚本分别整合研究功能和原生会话兼容修复。它们校验版本与文件哈希，可重复运行；遇到未识别的本地改动会停止。请先保留改动，再按[源码与补丁说明](docs/RESEARCH-WORKBENCH.md#local-source-selection)检查差异。

### 3. 打开示例或自己的项目

在应用仓库根目录运行下列命令，保留终端。浏览器打开后，选择 **City bike-share demand**。项目文件与服务状态分别保存在两个独立目录中。

```sh
node dist/cli.js --root ../trial-projects --state-dir ../trial-state --example on --open
```

要打开自己的项目，请将示例路径换成已有文件夹。不同工作区使用不同的状态目录。

```sh
node dist/cli.js open "../my-projects/my-study" --root "../my-projects" --state-dir "../my-rho-state"
```

**第一次试用**：打开示例数据表，找出站点列；在项目笔记里写下“各站点的记录数是否一致？”有可用 Agent 时，让它先列出核对方法，再从这条回复建一个分支。没有配置 Agent 也可浏览项目、表格和文档。

## 对话分支

![从旧回复创建分支、在侧栏看两级关系、从顶部切换主线和父子分支](docs/assets/conversation-lineage.png)

1. 在本地对话中找到已完成、已停止或失败的回复，点 **创建分支**，输入“核对各站点样本量”，再点 **启动分支**。从旧回复分出时，对话历史只继承到选中的位置。
2. 子支还可以再分支。侧栏按父子关系缩进；顶部 **主线** 回到最初的问题，**父对话** 回到上一层，**子分支** 打开直属分支。双击或按 `F2` 改本机别名。点 `×` 只是隐藏，可从全部对话重开，不会停止任务。
3. 父级后来增加的消息不会自动写入旧快照。点 **同步父对话最新上下文** 后，新快照只影响之后的消息。
4. 在子支选中来源回复，填写摘要和可选的项目相对文件路径，点 **提交结果给父对话**。父级可接纳或要求修改。Rho 记录文件大小与哈希；仍有效的接纳结果在父级下一条消息中带入，不自动启动任务。

**对话分支不是 Git 分支。** 每支有独立对话、Agent 会话和 `research/branches/<id>/` 输出目录。项目文件、权限和运行中的 Notebook 仍然共享。并行试验请使用不同文件名，计算状态需要隔离时另开 Notebook 或项目。[分支规则与限制](docs/CONVERSATION-BRANCHES.md)

## 研究工作台

![Studio 同时展示分析脚本、Notebook、数据表和项目笔记](docs/assets/studio-five-views.png)

- **记录问题**：将想法存入共享的 `project-notes.md`，从任务地图、Work Graph 和便签追踪讨论、待办与审阅意见。
- **分析数据**：在 Studio 并排查看代码、R / Python Notebook、变量、表格和图形。可预览 EPS 和多页 TIFF；TIFF 的区域批注仅在第一页使用。
- **交付结果**：在 **结果 → 导出运行文件** 中生成新目录，带走该次运行实际留存的产物与来源记录。缺失产物会单独提示，不用当前工作区里的同名文件顶替。

<table>
  <tr>
    <td width="50%" align="center"><img src="site/content/public/shots/studio.png" alt="Studio 中的数据表、变量和对话" width="100%" /><br/><sub>Studio：对照表格、变量和对话。</sub></td>
    <td width="50%" align="center"><img src="site/content/public/shots/graph.png" alt="Graph 中的研究分支关系" width="100%" /><br/><sub>Graph：沿着问题回看相关工作。</sub></td>
  </tr>
</table>

运行完成、文件存在、数值一致和研究结论成立是不同的判断。工作台保留核查线索，研究设计和统计解释仍需研究者复核。

## Zotero 与 Word

### 检索、引用与全库分析

1. 启动 Zotero 和本机 Zotero MCP 服务。默认地址为 `http://127.0.0.1:23120/mcp`。如需修改，在启动 Rho 前设置 `RHO_ZOTERO_MCP_URL`，使用回环地址和 `/mcp` 路径。
2. 在本机 **插件** 中搜索 Zotero，选择 **文档 → Zotero 文献库 → 在此显示**。按标题、作者、DOI 或关键词检索，查看摘要、附件信息，选择 CSL 样式生成引用或书目。
3. 选中条目后可导出 BibLaTeX、BibTeX、CSL-JSON 或 CSL-YAML。导入时，本机浏览器可将项目中的**单个附件**复制或链接到 Zotero；这不是批量导入书目记录。
4. 选择 **全库分析 → 分析整个文献库**。扫描忽略当前检索条件，分页读取元数据和摘要。关闭视图前下载 JSONL，检查首行的 `complete`、`coverage.itemsScanned` 和 `coverage.detailsFailures`。未扫完或详情读取失败时会标记 `complete: false`。

**附件覆盖率**以全部已扫描条目为分母，分子是报告了至少一个附件的条目。未知状态与确定没有附件分开统计。这个流程不打开附件，也不分析全文。

也可以请有相应权限的 Agent 查询：

> 请在 Zotero 里检索这个 DOI，先核对题名、作者和年份，再按 Vancouver 格式输出引用。若有多个候选，请列出差异让我选择。

### 写作与修订

| 文件 | 编辑与引用方式 |
| --- | --- |
| Notes / Markdown | 在光标处插入格式化纯文本或书目。更改样式不会自动更新已有文字。 |
| `.docx` | 新会话默认开启修订。可添加批注、接受或拒绝修订、保存和重开历史版本。隐藏留痕不等于接受修订。桌面 Zotero 连接器可插入并刷新结构化引用域和书目，独立于 MCP。 |
| `.doc` | Windows 下需要桌面 Word 和 PowerShell 7。选择 **转换为 DOCX 并编辑**，得到 `paper.rho.docx`，原始 `paper.doc` 保留。 |

使用 **文件 → 稿件** 固定当前稿件。正式提交前用 Word 和 Zotero 复核版式、修订与引文；脚注样式和复杂嵌套域存在限制。详见[文献与写作指南](docs/WRITING.md)。

## Clab 协作

本仓库包含可选插件 [`lineex.clab`](integrations/rho-clab-plugin/README.md)。先另装并启动 [Clab](https://github.com/Rimagination/clab)。保持示例服务运行，另开终端，在应用仓库根目录执行：

```sh
npm --prefix integrations/rho-clab-plugin ci
npm --prefix integrations/rho-clab-plugin test
node dist/cli.js plugin check ./integrations/rho-clab-plugin
node dist/cli.js plugin add ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
node dist/cli.js plugin list --connection ../trial-state/connection.json
```

已安装时用 `plugin update` 代替 `plugin add`，其他服务请替换连接文件路径：

```sh
node dist/cli.js plugin update lineex.clab --source ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
```

- **按需委派**：在 Clab 开启 A2A，在 Rho 的 **插件 → Clab 多智能体工作台** 同步本机配置并检查连接。插件启用后，新会话的路由 Skill 提示 Agent 直接处理简单问题，复杂任务可选单人规划、多人对比、盲审、交叉复核或知识检索。由 Agent 判断是否调用，并非每轮都经过 Clab。
- **原生对话**：在 **Agents → 添加 Agent** 中选择 `node`，参数填 `integrations/rho-clab-plugin/bin/clab-acp.mjs` 的绝对路径。在新对话选择 Clab，先试 `/status` 和 `/agents`，再用 `/kb`、`/compare`、`/blind-review` 或 `/cross-check`。
- **成员离线时**：普通团队对话可由仍符合权限的成员在原群定向回复。缺少 Git 提交时，需要并行工作区的普通任务按顺序接力。独立评审成员不足会明确提示，不把接力当成盲审。

A2A 委派使用只读 `plan`。自动委派按当前问题和项目路径控制范围，允许读取项目，写入或执行另行确认。原生 ACP 可带入工作区上下文，权限取决于客户端设置。详见[14 个操作、连接和故障处理](integrations/rho-clab-plugin/README.md)。

![Clab 分维度评审示例：两位成员分别核对数据依据和推理过程](docs/assets/clab-review-zh.png)

*示例：骑行总量最高的站点，车辆利用率也最高吗？选择「分维度评审」，让第一位成员核对数据，第二位检查推理。图中是离线草稿，尚未向模型发送。*

## WebDAV 备份与恢复

**这是加密增量快照，不是实时双向合并。** 在本机浏览器打开 **设置与工具 → WebDAV 同步**，每个工作区使用独立的远端目录。

1. 输入已有的可写 HTTPS 目录、账号和应用密码。另设至少 10 个字符的加密口令，与登录密码分开保管。服务器需要支持强 ETag 和条件写入。
2. 保存编辑，暂停正在改写相关文件的任务，核对项目范围。根目录之外的注册项目需主动勾选。**测试连接**和**保存设置**不上传项目；选择 **立即同步 → 确认上传**。定时上传仅在服务运行时生效。
3. 重装时，同一 Windows 账号若保留 Rho 用户数据，可重新加载配置。换机或清空用户数据后，重新输入服务地址、账号、应用密码和**原加密口令**。点 **恢复最新备份**，或在快照列表选择版本，确认后打开新副本，原项目不被覆盖。

快照可包含已保存的项目文件、项目历史和可移植元数据。未保存内容、浏览器偏好、外部 Zotero 库、链接目标、缓存、本机凭据及插件安装包不随快照恢复。要备份文献扫描结果，先把 JSONL 存到选中项目。建议先做一次试恢复。[完整范围与恢复流程](docs/RESEARCH-WORKBENCH.md#webdav-snapshots)

## 验证与升级

以下命令从已构建的应用仓库根目录执行。专项测试需要匹配的 Core、Rscript 和 Chromium；必要时设置 `RHO_UI_CHROME`。Clab 测试见上节。

```sh
npm run test:custom-features
npm run test:contracts
npm run docs:build
npm run docs:check
```

开发模式可运行 `npm run dev -- --root ../trial-projects --state-dir ../dev-state --open`，应用全套测试入口为 `npm test`。请使用独立的测试项目。模拟服务测试不代表真实 Word、Zotero、WebDAV、Clab 或所有平台均已验证。

**升级前**保存项目和未提交改动，核对两个仓库的远端和提交。按[定制功能与升级清单](docs/CUSTOM-FEATURES.md)逐项验证分支、稿件、备份和插件；先在新目录试装，再切换日常服务。桌面快捷方式和本机启动配置需单独维护。

<a name="upgrading-an-existing-notebook"></a>

### 升级旧版 Notebook

从 Rho 0.5.34 起，**首次打开旧项目会自动将项目记录迁移到 SQLite**。打开前请先保存工作，停止旧服务，暂停云同步，并备份整个项目（含 `.rho`）和对应的服务状态目录。

也可以在服务停止时手动迁移。把 `PROJECT` 换成本地项目路径，备份目标选一个尚不存在的同级目录。先用 `plan` 只读检查，确认后再执行迁移、校验和备份：

```sh
node dist/cli.js storage plan PROJECT
node dist/cli.js storage upgrade PROJECT
node dist/cli.js storage check PROJECT
node dist/cli.js storage backup PROJECT --to PROJECT-backup
```

迁移中断时保留整个 `.rho`，重新运行 `plan`，再用 `upgrade` 继续。若要回到 0.5.33，先停止服务。只有迁移后记录未变时才用 `node dist/cli.js storage rollback PROJECT` 原地回退。已有变化时，用 `node dist/cli.js storage export PROJECT --to PROJECT-legacy` 导出独立的旧格式副本。

## 常见问题

- **构建时缺少插件？** 检查同级目录名、固定提交、两份补丁及构建顺序。不要直接用上游最新分支替代已选版本。
- **启动后还是旧界面？** 从源码目录使用 `node dist/cli.js`，核对当前服务的状态目录和启动版本。更新源码不会替换已运行的进程或全局 `rho`。
- **Clab 显示在线但某位成员不回答？** 分别检查 A2A、Workspace 和成员登录状态。先查已有任务，不重复提交。旧会话仍使用其原始 Agent 命令。

## 来源、隐私与许可

基线为 Rho `0.5.52`（`ac7cc3f8`），Desktop 源码 `0.5.54`，Core `f80083ab`，Plugins `9a3b9878` 加两份补丁。完整提交见[源码选择](docs/RESEARCH-WORKBENCH.md#local-source-selection)。[Rho 应用](https://github.com/YuLab-SMU/Rho)、[插件上游](https://github.com/YuLab-SMU/Rho-plugins)和本仓库的版本应分别核对。

本地优先不等于所有数据都留在本机。使用外部模型、Clab 或 WebDAV 前，请核实目标服务、权限与资料共享范围。请勿提交研究数据、连接文件、令牌或加密口令。应用采用 [AGPL-3.0-only](LICENSE)，独立 Clab 插件采用 [MIT](integrations/rho-clab-plugin/LICENSE)。分发时保留原作者署名和许可证。

[文档索引](docs/README.md) · [架构](docs/ARCHITECTURE.md) · [当前状态](docs/STATUS.md) · [贡献](CONTRIBUTING.md) · [安全](SECURITY.md) · [隐私](PRIVACY.md)
