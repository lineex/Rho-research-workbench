# Rho Research Workbench | Rho 研究工作台

**Rho 0.5.23 research-workflow edition** · A local workspace for connected research, analysis, collaboration and manuscript writing.

[简体中文](#简体中文) · [English](#english)

## 简体中文

### 项目简介

Rho Research Workbench 是基于 Rho 0.5.23 源码构建的研究工作树。它将研究问题、任务拆分、对话分支、项目文件、Notebook 分析、结果审阅和稿件修订放进同一个本地工作区。研究者与 AI Agent 可以共享项目上下文和文件，同时沿不同分支推进相互独立的工作。

工作台保留 Rho 的本地优先结构：项目文件由用户目录管理，对话和工作区状态由 Rho 保存，分析和稿件产物留在项目目录。它负责组织过程、文件和交接记录；研究设计、统计解释、引文准确性和科学结论由研究者核实。

本仓库提供集成定制功能的源码。只安装 npm 上游包 <code>@rho-workspace/rho</code> 不会包含此工作台的全部修改。

### 研究工作树

1. 在项目 Notes 记录研究问题、目标、决策和下一步。
2. 从已完成、失败或已停止的对话消息创建子对话，并继续递归创建子分支，分别处理独立问题。
3. 在共享工作区运行脚本和 Notebook，查看表格、图形、文档及项目文件。
4. 子分支提交摘要和文件引用；父分支审阅交接后再决定是否继续使用其结果。
5. 在 Notes 或 Markdown 文档中搜索 Zotero 文献并插入引用；在 Files 的 Manuscript 分类选择并打开当前稿件。
6. 在原有文件预览窗口中查看或编辑 DOCX，显示修订痕迹、处理修订并保存版本。

### 主要功能

- **递归对话分支**：分支最多 32 层；每个分支最多保留 16 个上下文快照；一个父分支最多保留 64 条结果交接。子分支可同步较新的父级上下文，并在独立对话中继续工作。
- **结果交接与文件追踪**：交接保存摘要、项目相对路径、SHA-256 和文件大小，不复制文件。每次交接最多引用 8 个普通文件，每个文件最多 8 MiB。源文件变化或缺失时，交接会显示为过期。
- **共享项目工作区**：分支共享项目文件、权限和正在运行的 Notebook；各自保留对话历史和 Agent 会话。分支创建 <code>research/branches/&lt;conversation-id&gt;/</code> 输出目录，不创建额外项目副本。
- **Notes 与 Zotero 引用**：通过本机 Zotero MCP 搜索记录、选择已安装 CSL 样式，并在 Notes 或 Markdown 编辑器插入文内引用和参考文献表。默认服务地址为 <code>http://127.0.0.1:23120/mcp</code>。
- **Manuscript 入口与同步**：在 Files 的 Manuscript 分类按项目选择终稿，可从项目目录或附加来源目录选择。所选路径按项目保存，显示磁盘状态，并通过 Documents 缓冲区处理外部更新和未保存编辑冲突。
- **DOCX 预览、编辑与修订**：<code>.docx</code> 在 Rho 原有文件预览窗口中由 SuperDoc 打开。可编辑和搜索文档、显示修订痕迹、接受或拒绝单条修订、使用批注，并保存回原路径。保存会核对磁盘版本摘要，发现并发变化时保留编辑并提示冲突。历史记录最多保留 32 个版本，可将历史版本载入为草稿。
- **图片、PDF 与 Activity 预览**：Activity 可捕获 CSV、TSV 和受支持的媒体文件。媒体预览支持 PDF、PNG、JPEG、GIF、SVG、WebP、BMP、AVIF、APNG、TIFF 和图标格式；EPS 使用内置 WebAssembly Ghostscript 渲染。<code>.tif</code> 和 <code>.tiff</code> 可预览多页影像并逐页切换；每页限制为 40 megapixel。
- **中英文界面**：通过 **Settings & tools &gt; Language / 语言** 切换英文和简体中文。语言设置不改动文档正文或文献标题。

### 引用、版本与文件留存

Zotero 插入的引文和参考文献表是格式化后的普通文本，不是可由 Zotero 自动更新的 Word 域。更换 CSL 样式或修改 Zotero 记录，不会自动重排先前插入的文字。插入参考文献表时，格式化的是当前选中的记录。投稿前请核对元数据和排版。

创建分支、选择 Manuscript 终稿和提交结果交接都不会自动删除或归档旧文件。新写入相同路径的内容可能覆盖原文件；重要产物应使用日期或版本号命名，并通过 Git 或备份留存。DOCX 历史由 Rho 保存为最多 32 个可恢复的草稿版本。

### 支持范围与限制

- DOCX 编辑支持 <code>.docx</code> 文件，文件大小上限为 64 MiB；解压后内容上限为 256 MiB，XML 部件上限为 32 MiB，包内项目数上限为 4,096。其他 Word、Excel、PowerPoint 格式使用其现有预览或本机应用流程，不由 SuperDoc 编辑器处理。
- TIFF 每页最多 40 megapixel。预览解码在浏览器端完成；大型文件和特殊编码的文件可能受浏览器内存与格式支持影响。
- Zotero 功能需要本机 Zotero 和 Zotero MCP 服务运行。可用 <code>RHO_ZOTERO_MCP_URL</code> 指定其他本机 loopback MCP 地址。
- R Notebook 和 R 分析需要已安装的 R 与 <code>jsonlite</code>。其他 Agent 后端由对应的本机客户端提供。
- 分支共享项目文件和活动 Notebook，不提供独立的运行环境隔离。结果交接表示人工审阅和文件引用状态，不代表统计或科学验证。

### 源码构建与运行

需要 Git、Node.js。建议使用 Node 22.22.x，以符合所选 <code>Rho-plugins</code> 源码包的 Node 范围。<code>Rho</code> 与 <code>Rho-plugins</code> 必须放在同级目录。工作台使用 <code>components.json</code> 固定的 Plugins 提交 <code>2baa7e032c74bafafe1e3e499bd1520e558f5507</code>，并附带经过哈希校验的媒体、Activity、Files 和 Markdown 源码补丁。补丁只应用于对应的 Plugins 提交。

在 PowerShell 中执行：

~~~powershell
mkdir rho-workbench-source
cd rho-workbench-source
git clone https://github.com/lineex/Rho-research-workbench.git Rho-research-workbench
git clone https://github.com/YuLab-SMU/Rho-plugins.git Rho-plugins
git -C Rho-plugins checkout 2baa7e032c74bafafe1e3e499bd1520e558f5507

cd Rho-research-workbench
node scripts/setup/apply-plugins-patch.mjs
cd ..\Rho-plugins
npm ci
npm run build
cd ..\Rho-research-workbench
npm ci
npm run build
~~~

补丁脚本会检查 <code>components.json</code>、上游提交、补丁 SHA-256 和目标文件哈希；已应用且匹配时可重复运行。若插件 checkout 中的目标文件有其他改动，脚本会停止并保留现状供检查。

构建后启动开发服务并指定项目根目录和状态目录：

~~~powershell
npm run dev -- --root "D:\Rho\projects" --state-dir "D:\Rho\state" --open
~~~

也可使用构建后的 CLI 打开项目：

~~~powershell
node dist/cli.js open "D:\Rho\projects\my-study" --state-dir "D:\Rho\state" --root "D:\Rho\projects" --agent-backend codex-acp --rscript "C:\Program Files\R\R-4.6.0\bin\Rscript.exe"
~~~

<code>--agent-backend</code>、<code>--rscript</code> 和 Zotero MCP 地址按实际环境配置。R 是可选依赖；Windows 可在所选 R 环境中安装 <code>jsonlite</code>：

~~~powershell
Rscript -e "if (!requireNamespace('jsonlite', quietly = TRUE)) install.packages('jsonlite', repos = 'https://cloud.r-project.org')"
~~~

### 文档与开发

- [架构说明](docs/ARCHITECTURE.md)
- [递归对话分支与交接](docs/CONVERSATION-BRANCHES.md)
- [Notes、Zotero、Manuscript 与 DOCX](docs/WRITING.md)
- [运行与命令参考](docs/HEADLESS.md)
- [当前状态与已知边界](docs/STATUS.md)
- [完整文档目录](docs/README.md)

常用检查命令：<code>npm run build</code>、<code>npm run docs:check</code>。对话分支功能测试命令为 <code>npm run test:conversation-branches</code>。

### 许可证

本项目采用 [GNU Affero General Public License v3.0 only](LICENSE)（AGPL-3.0-only）。

## English

### About

Rho Research Workbench is a research work tree built from Rho 0.5.23 source. It brings research questions, task decomposition, conversation branches, project files, Notebook analysis, result review and manuscript revision into one local workspace. Researchers and AI agents share project context and files while pursuing independent lines of work in separate branches.

The workbench keeps Rho's local-first model: users manage project files in their folders, Rho stores conversations and workspace state, and analysis and manuscript artifacts stay with the project. It organizes work, files and handoffs. Researchers validate study design, statistical interpretation, citations and scientific conclusions.

This repository contains the source for the integrated workbench. Installing the upstream npm package <code>@rho-workspace/rho</code> alone does not include all changes described here.

### Research work tree

1. Record research questions, goals, decisions and next steps in project Notes.
2. Create child conversations from completed, failed or stopped messages, then create further descendants to work on separate questions.
3. Run scripts and Notebooks in the shared workspace, and inspect tables, figures, documents and project files.
4. A child submits a summary and file references. The parent reviews the handoff before using the result in further work.
5. Search Zotero and insert citations in Notes or Markdown, then select and open the current manuscript from the Manuscript category in Files.
6. Open DOCX files in Rho's existing file preview window to edit the document, review tracked changes and save versions.

### Features

- **Recursive conversation branches**: up to 32 levels, 16 context snapshots per branch and 64 retained handoffs per parent. A child can synchronize newer parent context and continue in its own conversation.
- **Traceable result handoffs**: summaries include project-relative file paths, SHA-256 hashes and sizes; files are referenced in place rather than copied. Each handoff supports up to eight regular files, each up to 8 MiB. Missing or changed source files make a handoff stale.
- **Shared project workspace**: branches keep separate conversation histories and Agent sessions while sharing project files, permissions and live Notebook sessions. Each branch gets an output directory at <code>research/branches/&lt;conversation-id&gt;/</code> without a duplicate project.
- **Notes and Zotero citations**: search records through the local Zotero MCP service, choose an installed CSL style, and insert in-text citations or a bibliography in Notes or Markdown. The default endpoint is <code>http://127.0.0.1:23120/mcp</code>.
- **Manuscript selection and synchronization**: select a final draft for each project from the project folder or an attached source folder. The selection persists per project, displays disk status and uses the Documents buffer to manage external updates and unsaved edit conflicts.
- **DOCX preview, editing and review**: <code>.docx</code> files open through SuperDoc inside Rho's existing file preview window. Edit and search the document, show tracked changes, accept or reject individual changes, use comments and save to the original path. Saves compare the on-disk digest and preserve the draft when a concurrent change is detected. Up to 32 historical versions are retained and can be loaded as drafts.
- **Image, PDF and Activity previews**: Activity captures CSV, TSV and supported media files. Media preview supports PDF, PNG, JPEG, GIF, SVG, WebP, BMP, AVIF, APNG, TIFF and icon formats. EPS files render with the bundled WebAssembly Ghostscript package. Multi-page <code>.tif</code> and <code>.tiff</code> files support page navigation; each page is limited to 40 megapixels.
- **Chinese and English interface**: switch between English and Simplified Chinese under **Settings & tools &gt; Language / 语言**. The language setting leaves document text and bibliographic titles intact.

### Citations, versions and file retention

Zotero citations and bibliographies are formatted plain text rather than live Zotero fields. Changing a CSL style or editing a Zotero record does not regenerate earlier insertions. Bibliography insertion formats the currently selected records. Review metadata and formatting before submission.

Creating a branch, selecting a Manuscript draft or submitting a handoff does not automatically delete or archive old files. A later write to the same path may replace the file. Use dated or versioned filenames and Git or another backup method for important work. Rho retains up to 32 DOCX versions that can be loaded as drafts.

### Supported scope and limits

- DOCX editing supports <code>.docx</code> files up to 64 MiB. Expanded content is limited to 256 MiB, XML parts to 32 MiB, and packages to 4,096 entries. Other Word, Excel and PowerPoint formats use their existing preview or native application flow; they are not edited by the SuperDoc editor.
- TIFF pages are limited to 40 megapixels. Preview decoding runs in the browser; large files and uncommon encodings can be affected by browser memory and format support.
- Zotero features require a local Zotero installation and a running Zotero MCP service. Set <code>RHO_ZOTERO_MCP_URL</code> to use another local loopback MCP endpoint.
- R Notebooks and R analyses require R and <code>jsonlite</code>. Other Agent backends are provided by their corresponding local clients.
- Branches share project files and live Notebook sessions; they do not have isolated execution environments. Handoffs record human review and file state and do not establish statistical or scientific validity.

### Build and run from source

Requirements: Git and Node.js. Node 22.22.x is recommended to match the selected <code>Rho-plugins</code> source package. <code>Rho</code> and <code>Rho-plugins</code> must be sibling directories. This workbench pins Plugins at <code>2baa7e032c74bafafe1e3e499bd1520e558f5507</code> in <code>components.json</code> and includes a hash-verified source patch for media, Activity, Files and Markdown. The patch applies only to that Plugins revision.

From PowerShell:

~~~powershell
mkdir rho-workbench-source
cd rho-workbench-source
git clone https://github.com/lineex/Rho-research-workbench.git Rho-research-workbench
git clone https://github.com/YuLab-SMU/Rho-plugins.git Rho-plugins
git -C Rho-plugins checkout 2baa7e032c74bafafe1e3e499bd1520e558f5507

cd Rho-research-workbench
node scripts/setup/apply-plugins-patch.mjs
cd ..\Rho-plugins
npm ci
npm run build
cd ..\Rho-research-workbench
npm ci
npm run build
~~~

The patch script checks <code>components.json</code>, the upstream commit, the patch SHA-256 and target file hashes. It can be rerun after a successful application. If a targeted plugin file has other changes, the script stops and leaves the checkout intact for review.

Start the development service with a project root and state directory:

~~~powershell
npm run dev -- --root "D:\Rho\projects" --state-dir "D:\Rho\state" --open
~~~

Or open a project with the built CLI:

~~~powershell
node dist/cli.js open "D:\Rho\projects\my-study" --state-dir "D:\Rho\state" --root "D:\Rho\projects" --agent-backend codex-acp --rscript "C:\Program Files\R\R-4.6.0\bin\Rscript.exe"
~~~

Configure <code>--agent-backend</code>, <code>--rscript</code> and the Zotero MCP endpoint for the local environment. R is optional. On Windows, install <code>jsonlite</code> in the selected R environment with:

~~~powershell
Rscript -e "if (!requireNamespace('jsonlite', quietly = TRUE)) install.packages('jsonlite', repos = 'https://cloud.r-project.org')"
~~~

### Documentation and development

- [Architecture](docs/ARCHITECTURE.md)
- [Recursive conversation branches and handoffs](docs/CONVERSATION-BRANCHES.md)
- [Notes, Zotero, Manuscript and DOCX](docs/WRITING.md)
- [Runtime and command reference](docs/HEADLESS.md)
- [Current status and known limits](docs/STATUS.md)
- [Full documentation index](docs/README.md)

Common checks: <code>npm run build</code> and <code>npm run docs:check</code>. The conversation-branch test command is <code>npm run test:conversation-branches</code>.

### License

This project is licensed under [GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only).
