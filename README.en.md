# Rho Research Workbench

<div align="center">
  <img src="desktop/icon.svg" alt="Rho logo" width="76" />
  <p><strong>Bring your research questions, conversations, data, code, literature, and documents into one traceable project.</strong></p>
  <p>Built on Rho · Local-first · Designed for human–Agent research</p>
  <p><a href="README.md">简体中文</a> · <a href="docs/README.md">Documentation</a> · <a href="docs/RESEARCH-WORKBENCH.md">Workbench guide</a></p>
</div>


Rho Research Workbench brings long-running human–Agent research into a shared
project workspace. Keep the question, conversations, files, code, analyses,
documents and review trail together, while keeping project data on your machine.

This repository integrates Rho with the research-workbench features and
compatibility patches recorded in the source. It is a source integration, not
another name for an upstream npm package or a prebuilt desktop installer.

## Screenshots

<p align="center">
  <img src="site/content/public/shots/overview.png" alt="Project overview with a research question, Agent conversation, project data, and results" width="100%" />
</p>
<p align="center"><sub>Project overview: inspect the research question, conversation, data, and results together.</sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="site/content/public/shots/studio.png" alt="Studio workspace with data, variables, and Agent collaboration" width="100%" />
      <sub>Studio: browse data and variables alongside Agent collaboration.</sub>
    </td>
    <td width="50%" align="center">
      <img src="site/content/public/shots/graph.png" alt="Research graph showing recursive conversation branches and work history" width="100%" />
      <sub>Graph: follow research branches, recorded work, and their links.</sub>
    </td>
  </tr>
</table>

## What you can do

- **Follow a research work tree.** Branch a settled conversation into focused
  child conversations, nest branches recursively, refresh a child's context
  explicitly and submit file-hash-checked results for the parent to review.
  Branches share project files and active notebooks; they do not create a
  separate execution sandbox.
- **Work with a person and an Agent in the same project.** Continue conversations
  across sessions, inspect recorded activity and handoffs, and work with project
  notes and the existing Work Graph.
- **Analyze project data.** Use R and Python notebooks, inspect tables and
  figures, and keep analysis files and outputs with the project. Execution,
  output-file presence and scientific interpretation are distinct facts.
- **Search and analyze a Zotero library.** Use the Zotero Library view for manual
  or connected-Agent searches, formatted citations, bibliography and export.
  Scan the full library's metadata and abstracts and report attachment coverage.
  Import individual project attachments into Zotero. Library scanning does not
  read full text or establish that an attachment can be opened.
- **Edit and review documents.** Edit DOCX files in the document editor, track
  changes, add comments, accept or reject revisions, and reopen retained
  versions. On Windows, convert a legacy DOC into a separate DOCX copy and
  retain the original.
- **Keep encrypted WebDAV snapshots.** Upload incremental, encrypted snapshots
  and restore a separate local copy. This is backup and restore, not live
  bidirectional synchronization.
- **Use English or Simplified Chinese.**

The workbench organizes research and preserves provenance; it does not certify
study design, source accuracy, statistical validity or scientific conclusions.

## Quick start

### Requirements

- Git.
- Node.js `22.22.3+` on Node 22, `24.15.0+` on Node 24, or Node 26.
- A sibling checkout of the Rho plugins repository, at the pinned revision below.
- R and `jsonlite` for R notebooks and R analyses.
- A locally running Zotero MCP service for Zotero features.
- On Windows, Microsoft Word and PowerShell 7 for the legacy DOC conversion
  workflow. Rho edits DOCX files; the conversion produces a copy.

### Clone and build

Keep the application and plugin checkouts as sibling directories. The application
pins its plugin source through `components.json`; the two setup scripts verify
the upstream revision, patch and file hashes before applying the integration.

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

On Windows PowerShell, use `npm.cmd` where the PowerShell execution policy or
PATH requires it. The setup scripts are repeatable after a successful
application. If a target file differs from both the pinned upstream and the
expected patched version, they stop without replacing it. Review
[`docs/RESEARCH-WORKBENCH.md`](docs/RESEARCH-WORKBENCH.md) before updating
source pins or patches.

### Open a project

Create or select a project directory and an independent service-state directory.
For example:

```sh
node dist/cli.js open "/path/to/my-research-project" \
  --root "/path/to/my-projects" \
  --state-dir "/path/to/my-rho-state"
```

The CLI opens a local Rho workspace. In PowerShell, put the path on one line or
use PowerShell's backtick for line continuation. Use separate state directories
when running independent workspaces. Read [`docs/HEADLESS.md`](docs/HEADLESS.md)
for CLI, service, backend and runtime setup.

For development:

```sh
npm run dev -- --root "/path/to/my-projects" --state-dir "/path/to/my-rho-state" --open
```

## Zotero and document workflows

1. Start Zotero and the local Zotero MCP service. The default endpoint is
   `http://127.0.0.1:23120/mcp`; set `RHO_ZOTERO_MCP_URL` before starting Rho to
   select another supported local endpoint.
2. In a project, open **Plugins**, find **Zotero**, then show
   **Documents → Zotero Library** in the workspace.
3. Search by title, author, DOI or keyword. Format citations and bibliographies,
   or export selected references as BibLaTeX, BibTeX, CSL-JSON or CSL-YAML.
4. Run **Full-library analysis → Analyze entire library** to page through
   metadata and abstracts and download a JSONL report with coverage and
   completeness information. Attachment coverage counts reported attachments;
   it is not a full-text scan.
5. Import individual attachments from a project into Zotero when needed.
   This operation does not turn an exported bibliography into newly created
   Zotero reference records.

See [`docs/WRITING.md`](docs/WRITING.md) for supported formats, citation
behavior, scan limits, document revisions and the Windows DOC workflow.

## WebDAV backup

Open **Settings & tools → WebDAV sync** in the local workspace. Supply a
writable HTTPS folder, WebDAV credentials, and a separate encryption passphrase
of at least 10 characters. Review the displayed project scope before saving,
then test the connection and explicitly confirm an upload. Optional scheduled
uploads run while the Rho service is running.

Snapshots can include saved project files, project history and portable
project metadata. Unsaved edits, external Zotero libraries, linked files,
read-only mounts, caches, session leases and machine credentials are not a
portable backup. Keep the encryption passphrase independently: it is needed to
restore data on another device. Restoring makes a separate project copy; it
does not merge edits between machines. See
[`docs/RESEARCH-WORKBENCH.md`](docs/RESEARCH-WORKBENCH.md#webdav-snapshots)
for scope, security and restore details.

## Verification and documentation

```sh
npm run build
npm run check:contracts
npm run check:pack
npm run docs:build
npm run docs:check
node --test test/*.test.mjs
```

The plugin checkout has its own build and test suite. Its tests are separate
from the application command above. Platform-specific tests may be skipped on
operating systems they do not target. A local pass does not imply that CI has
run or that a desktop release has been produced.

- [Documentation index](docs/README.md)
- [Architecture and source ownership](docs/ARCHITECTURE.md)
- [Research workbench, source pins and WebDAV](docs/RESEARCH-WORKBENCH.md)
- [Recursive conversations and result handoffs](docs/CONVERSATION-BRANCHES.md)
- [Zotero, manuscript and Word documents](docs/WRITING.md)
- [Current behavior and known boundaries](docs/STATUS.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) ·
  [Privacy](PRIVACY.md)

## Source and license

This project integrates the [Rho application](https://github.com/YuLab-SMU/Rho),
the [Rho plugins](https://github.com/YuLab-SMU/Rho-plugins), and the
research-workbench changes in this repository. Selected source revisions and
patch hashes are recorded in [`components.json`](components.json) and
[`docs/RESEARCH-WORKBENCH.md`](docs/RESEARCH-WORKBENCH.md). Keep upstream
attribution and licensing notices intact when redistributing.

Licensed under [AGPL-3.0-only](LICENSE).
