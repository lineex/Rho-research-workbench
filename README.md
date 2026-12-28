# Rho 研究工作台

<div align="center">
  <img src="desktop/icon.svg" alt="Rho 图标" width="76" />
  <p><strong>把问题、对话、数据、代码、文献与文档，放进同一个可追溯的研究项目。</strong></p>
  <p>基于 Rho 构建 · 本地优先 · 面向人机协作研究</p>
  <p><a href="README.en.md">English</a> · <a href="docs/README.md">文档索引</a> · <a href="docs/RESEARCH-WORKBENCH.md">工作台说明</a></p>
</div>

Rho 研究工作台将长期的人机协作研究组织在同一项目工作区中：研究问题、
对话、文件、代码、分析、文档和审阅记录彼此衔接，同时让项目数据保留在
本机项目目录中。

本仓库是 Rho 与研究工作台功能及兼容补丁组成的源码整合版本，不等同于
Rho 上游 npm 包，也不是一个已打包的桌面安装程序。

## 界面一览

<p align="center">
  <img src="site/content/public/shots/overview.png" alt="研究项目概览：问题、Agent 对话、项目数据和研究结果" width="100%" />
</p>
<p align="center"><sub>项目概览：在同一处查看研究问题、对话、数据表与结果。</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="site/content/public/shots/studio.png" alt="Studio 工作区：数据表、变量和 Agent 协作" width="100%" />
      <sub>Studio：浏览数据、变量，并与 Agent 协作。</sub>
    </td>
    <td width="50%" align="center">
      <img src="site/content/public/shots/graph.png" alt="Graph 研究图：递归对话分支与工作过程" width="100%" />
      <sub>Graph：查看研究分支、工作过程及其关联。</sub>
    </td>
  </tr>
</table>

## 功能概览

- **递归研究分支。** 从已完成的对话消息创建子分支，继续拆分独立问题；
  按需明确同步父级新上下文，并提交带文件哈希的结果供父分支审阅。
  各分支共享项目文件及活动中的 Notebook，不会获得隔离的执行环境。
- **人与智能体在同一项目中协作。** 延续对话，查看活动及结果交接，
  使用项目笔记和现有的 Work Graph。
- **分析项目数据。** 使用 R 与 Python Notebook，查看表格和图形，
  将分析脚本、输出和结果保存在项目中。任务执行、输出文件存在和科学解释
  是不同的事实，需要分别核查。
- **检索与分析 Zotero 文献。** 通过 Zotero 文献库视图手动或由已连接的
  智能体检索，格式化引用和书目并导出文献。按页分析全库元数据和摘要，
  报告附件覆盖率；也可将项目内的单个附件导入 Zotero。全库分析不读取全文，
  附件统计也不代表附件可打开。
- **编辑和审阅文档。** 在 DOCX 编辑器中修改文档、追踪修订、添加批注、
  接受或拒绝修订，并重开留存版本。Windows 上可将旧版 DOC 转换为新的
  DOCX 副本编辑，原件保持独立。
- **加密备份到 WebDAV。** 上传加密的增量快照，并在本机恢复独立副本。
  这是备份和恢复，不是设备间的实时双向同步。
- **支持简体中文与英文界面。**

工作台旨在整理研究过程和保存溯源信息，不代替研究者判断研究设计、数据
准确性、统计有效性或科学结论。

## 快速开始

### 环境要求

- Git。
- Node.js：22 版本需 `22.22.3` 及以上；24 版本需 `24.15.0` 及以上；或
  Node.js 26。
- 与应用并列放置、并切换到指定提交的 Rho 插件源码。
- R 和 `jsonlite`：运行 R Notebook 与 R 分析时需要。
- 本机 Zotero MCP 服务：使用 Zotero 功能时需要。
- Windows 旧版 DOC 转换流程需要 Microsoft Word 和 PowerShell 7；
  Rho 编辑的是转换后的 DOCX 副本。

### 克隆并构建

应用与插件源码应作为同级目录放置。应用通过 `components.json` 固定插件
提交；两个设置脚本会先校验上游版本、补丁和目标文件哈希，再执行整合。

```sh
git clone https://github.com/lineex/Rho-research-workbench.git Rho-research-workbench
git clone https://github.com/YuLab-SMU/Rho-plugins.git Rho-plugins-integrated
git -C Rho-plugins-integrated switch --detach 102b517eb2e44df672feb0280b97fabdd11d7395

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

Windows PowerShell 下，若需要通过 `.cmd` 启动 npm，请使用 `npm.cmd`。
成功应用后，可以重复运行补丁脚本。如果目标文件既不匹配指定上游版本，
也不匹配预期补丁结果，脚本会停止并保留文件供检查。更改版本固定或补丁前，
请先阅读[研究工作台说明](docs/RESEARCH-WORKBENCH.md)。

### 打开项目

创建或选择一个项目目录，并为 Rho 服务使用独立状态目录。例如：

```sh
node dist/cli.js open "/path/to/my-research-project" \
  --root "/path/to/my-projects" \
  --state-dir "/path/to/my-rho-state"
```

CLI 会启动本机 Rho 工作区。在 PowerShell 中，可以将命令写在一行，或使用
PowerShell 的反引号续行。不同工作区请使用不同的服务状态目录。CLI、服务、
智能体后端和运行环境设置请参阅[命令行与运行参考](docs/HEADLESS.md)。

开发时运行：

```sh
npm run dev -- --root "/path/to/my-projects" --state-dir "/path/to/my-rho-state" --open
```

## Zotero 与文档工作流

1. 启动 Zotero 和本机 Zotero MCP 服务。默认端点为
   `http://127.0.0.1:23120/mcp`；可在启动 Rho 前设置
   `RHO_ZOTERO_MCP_URL`，选择其他受支持的本机端点。
2. 在项目内打开**插件**，查找 **Zotero**，然后在工作区显示
   **文档 → Zotero 文献库**。
3. 按标题、作者、DOI 或关键词检索，格式化文内引用及参考文献表，或将
   选中的书目导出为 BibLaTeX、BibTeX、CSL-JSON 或 CSL-YAML。
4. 选择**全库分析 → 分析整个文献库**，分页获取元数据和摘要，并下载包含
   覆盖率及完整性信息的 JSONL 报告。附件覆盖率是服务报告的附件计数，
   不是全文扫描。
5. 需要时可将项目中的单个附件导入 Zotero。此操作不会把书目导出文件
   自动解析成新建的 Zotero 文献条目。

支持格式、引用行为、全库扫描限制、DOCX 修订及 Windows DOC 工作流详见
[文档与引用说明](docs/WRITING.md)。

## WebDAV 备份

在本机工作区打开**设置与工具 → WebDAV 同步**。输入可读写的 HTTPS 目录、
WebDAV 账户，以及至少 10 个字符且与登录密码分开的加密口令。保存前核对
显示的项目同步范围；测试连接后，仍需明确确认上传。可选的定时上传仅在
Rho 服务运行期间执行。

快照可纳入已保存的项目文件、项目历史和可移植的项目元数据。未保存编辑、
外置 Zotero 文献库、链接文件、只读挂载、缓存、会话租约和本机凭据不属于
可移植备份。请将加密口令独立保管，以便在其他设备恢复。恢复会建立独立的
项目副本，不会合并不同设备上的编辑。同步范围、安全边界和恢复步骤见
[WebDAV 说明](docs/RESEARCH-WORKBENCH.md#webdav-snapshots)。

## 测试与文档

```sh
npm run build
npm run check:contracts
npm run check:pack
npm run docs:build
npm run docs:check
node --test test/*.test.mjs
```

插件源码有独立的构建和测试套件；上述应用命令不会运行插件全部测试。
与特定操作系统相关的测试在不匹配的平台上可能被跳过。本机检查通过不代表
已经运行远程 CI 或生成桌面发布安装包。

- [完整文档索引](docs/README.md)
- [架构与源码职责](docs/ARCHITECTURE.md)
- [研究工作台、源码固定版本与 WebDAV](docs/RESEARCH-WORKBENCH.md)
- [递归对话与结果交接](docs/CONVERSATION-BRANCHES.md)
- [Zotero、稿件及 Word 文档](docs/WRITING.md)
- [当前功能与已知边界](docs/STATUS.md)
- [贡献指南](CONTRIBUTING.md) · [安全](SECURITY.md) · [隐私](PRIVACY.md)

## 源码与许可证

本项目整合了 [Rho 应用](https://github.com/YuLab-SMU/Rho)、
[Rho 插件](https://github.com/YuLab-SMU/Rho-plugins)，以及本仓库中的研究
工作台功能。选定的上游提交与补丁哈希记录在 [`components.json`](components.json)
和[研究工作台说明](docs/RESEARCH-WORKBENCH.md)中。分发时请保留上游署名和
许可证声明。

本项目使用 [AGPL-3.0-only](LICENSE) 许可证。
