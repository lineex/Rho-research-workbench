# Rho Research Workbench

<div align="center">
  <img src="desktop/icon.svg" alt="Rho" width="72" />
  <p><strong>From the first research question to the last manuscript revision.</strong></p>
  <p><a href="README.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="docs/WECHAT-ARTICLE.md">Illustrated tutorial (中文)</a> · <a href="docs/CUSTOM-FEATURES.md">Upgrade checklist (中文)</a> · <a href="docs/README.md">Docs</a></p>
</div>

Rho keeps conversations, scripts, data tables, figures, references and manuscripts in one local project. Branch from an earlier reply to check a result, then send the evidence back to the main conversation. When you return, you can trace a table to its run, see who reviewed it and pick up the unanswered questions.

This is a **source integration** based on [Rho](https://github.com/YuLab-SMU/Rho), with workbench patches and an optional Clab plugin. It differs from the upstream npm package and is not a desktop installer. The interface supports Simplified Chinese and English.

![Bike-share project overview with conversations, research question, data table and project records](site/content/public/shots/overview.png)

*City bike-share demand: start with the question and existing results, then decide where to continue.*

## What this edition adds

| Goal | Start here |
| --- | --- |
| Check a question without interrupting the main thread | [Conversation branches](#conversation-branches): start at a settled reply and send findings back for review |
| Trace a table to its source | [Research workspace](#research-workspace): inspect tasks and runs, then export outputs with provenance |
| Find papers, cite sources and review a draft | [Zotero and Word](#zotero-and-word): search, measure library coverage and track DOCX revisions |
| Ask multiple agents to compare approaches | [Clab collaboration](#clab-collaboration): optional delegation, independent review, knowledge search and native chat |
| Recover projects after reinstalling or switching computers | [WebDAV backup and restore](#webdav-backup-and-restore): encrypted incremental snapshots restored as separate copies |

## Quick start

### 1. Prepare your environment

For the base build, install Git and Node.js: `22.22.3` or newer on 22.x, `24.15.0` or newer on 24.x, or 26.x. Use `npm.cmd` if Windows PowerShell blocks the npm script. Start in an empty parent directory.

Install runtimes as needed. R Notebooks require R and `jsonlite`; Python analysis needs Python. Agent conversations require a configured, signed-in client. Opening the workspace does not require Core. Managed runs and Host activity need a matching [Rho Core](https://github.com/YuLab-SMU/Rho-core). Set `RHO_RSCRIPT`, `RHO_PYTHON` or `RHO_CORE_BINARY` to select executables. See the [runtime reference](docs/HEADLESS.md).

### 2. Clone and build

Keep the two repositories **side by side**. Name the plugin checkout `Rho-plugins-integrated`. Select the revision pinned in [`components.json`](components.json), apply both patches and build in this order:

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

The scripts integrate the workbench features and native session compatibility fixes, respectively. They verify revisions and file hashes, support repeat runs and stop on unfamiliar local changes. Preserve your edits and review the [source and patch guide](docs/RESEARCH-WORKBENCH.md#local-source-selection) before resolving a mismatch.

### 3. Open the example or your own project

Run this command from the app repository root and leave the terminal open. Select **City bike-share demand** in the browser. The project files and service state live in separate directories.

```sh
node dist/cli.js --root ../trial-projects --state-dir ../trial-state --example on --open
```

To open your own project, substitute an existing folder below. Give separate workspaces separate state directories.

```sh
node dist/cli.js open "../my-projects/my-study" --root "../my-projects" --state-dir "../my-rho-state"
```

**First exercise:** Open the sample trip table and find the station column. Write “Do all stations have the same number of records?” in Project Notes. If you have an agent, ask how to check, then branch from the reply. You can browse projects, tables and documents without an agent.

## Conversation branches

![Chinese UI: branch from an older answer, follow two levels in the sidebar and navigate the parent and main conversations](docs/assets/conversation-lineage.png)

1. In a local conversation, find a completed, stopped or failed reply. Select **Create branch**, enter “Check sample sizes by station” and choose **Start branch**. The inherited conversation history ends at the selected reply, even if newer replies exist.
2. Branch again if needed. Indentation shows parentage. **Main** returns to the root, **Parent conversation** goes up one level and **Child branches** lists direct children. Double-click or press `F2` to change a local alias. The `×` button hides an entry without stopping work. Reopen it from the full conversation list.
3. Later parent messages do not overwrite the original snapshot. **Sync latest parent context** records a new snapshot for future messages only.
4. In the child, select a source reply and submit a summary with optional project-relative file paths to the parent. The parent can accept it or request changes. Rho records file sizes and hashes. A current, accepted result enters the parent's next message without starting a task automatically.

**A conversation branch is not a Git branch.** Each has its own conversation, agent session and `research/branches/<id>/` output directory. Files, permissions and running Notebooks are shared. Use different filenames for parallel work and a separate Notebook or project for isolated computation. [Branch rules and limits](docs/CONVERSATION-BRANCHES.md)

## Research workspace

![Studio showing a script, Notebook, data table and project notes side by side](docs/assets/studio-five-views.png)

- **Record the question.** Save ideas in the shared `project-notes.md`. Follow discussion, pending work and review decisions through Task Map, Work Graph and Sticky notes.
- **Analyze data.** Open code, R or Python Notebooks, variables, tables and figures side by side in Studio. Preview EPS and multipage TIFF files. Region annotations are limited to the first TIFF page.
- **Deliver results.** In **Results → Export run files**, create a new folder with the actual retained outputs and provenance. Missing outputs are reported instead of substituting a current file with the same name.

<table>
  <tr>
    <td width="50%" align="center"><img src="site/content/public/shots/studio.png" alt="Studio with a table, variables and conversation" width="100%" /><br/><sub>Studio: compare data, variables and discussion.</sub></td>
    <td width="50%" align="center"><img src="site/content/public/shots/graph.png" alt="Related lines of work in Graph" width="100%" /><br/><sub>Graph: follow a question through related work.</sub></td>
  </tr>
</table>

Run completion, file availability, matching numbers and scientific validity are separate judgments. The workbench preserves evidence for review. Researchers still need to assess study design and statistical interpretation.

## Zotero and Word

### Search, cite and scan the library

1. Start Zotero and the local Zotero MCP service. The default address is `http://127.0.0.1:23120/mcp`. To change it, set `RHO_ZOTERO_MCP_URL` before starting Rho. Use a loopback address with the `/mcp` path.
2. In the local browser, search **Plugins** for Zotero and choose **Documents → Zotero Library → Show it here**. Search by title, author, DOI or keyword. Inspect abstracts and reported attachments, then select a CSL style to format a citation or bibliography.
3. Export selected records as BibLaTeX, BibTeX, CSL-JSON or CSL-YAML. The local browser can copy or link **one project attachment** into Zotero. This does not bulk-import bibliographic records.
4. Choose **Full-library analysis → Analyze entire library**. The scan ignores search filters and pages through metadata and abstracts. Download JSONL before closing the view. Inspect `complete`, `coverage.itemsScanned` and `coverage.detailsFailures` on the first line. An unfinished scan or a failed detail lookup produces `complete: false`.

**Attachment coverage** is the share of all scanned records with at least one reported attachment. Unknown counts are distinct from confirmed absences. The scan does not open files or analyze full text.

You can also ask an agent with the relevant permissions:

> Look up this DOI in Zotero. Verify the title, authors and year before formatting a Vancouver citation. If there are multiple candidates, show me the differences first.

### Write and review

| Format | Editing and citations |
| --- | --- |
| Notes / Markdown | Insert formatted plain text or a bibliography at the cursor. Changing styles later does not update earlier text. |
| `.docx` | Fresh sessions track revisions by default. Comment, accept or reject changes, save and reopen retained versions. Hiding markup does not accept edits. A separate Zotero desktop connector inserts and refreshes structured citations and bibliographies without MCP. |
| `.doc` | On Windows with desktop Word and PowerShell 7, choose **Convert to DOCX and edit**. Edit `paper.rho.docx` while retaining the original `paper.doc`. |

Pin the draft in **Files → Manuscript**. Check layout, revisions and citations in Word and Zotero before submission. Footnote styles and complex nested fields have limitations. See the [writing guide](docs/WRITING.md).

## Clab collaboration

The optional [`lineex.clab`](integrations/rho-clab-plugin/README.md#english) plugin is included as source. Install and start [Clab](https://github.com/Rimagination/clab) separately. Leave the example service running and open a second terminal at the app repository root:

```sh
npm --prefix integrations/rho-clab-plugin ci
npm --prefix integrations/rho-clab-plugin test
node dist/cli.js plugin check ./integrations/rho-clab-plugin
node dist/cli.js plugin add ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
node dist/cli.js plugin list --connection ../trial-state/connection.json
```

If already installed, use `plugin update` instead of `plugin add`. Change the connection file path for a different service:

```sh
node dist/cli.js plugin update lineex.clab --source ./integrations/rho-clab-plugin --connection ../trial-state/connection.json
```

- **Delegate when appropriate.** Enable A2A in Clab. In **Plugins → Clab Workbench**, sync local settings and check connectivity. When enabled, the routing Skill in new sessions suggests handling simple questions directly and using individual planning, comparisons, blind review, cross-checks or knowledge search for complex tasks. The agent decides when to call Clab.
- **Chat directly.** In **Agents → Add an Agent**, choose `node` with the absolute path to `integrations/rho-clab-plugin/bin/clab-acp.mjs` as its argument. Select Clab in a new conversation. Start with `/status` and `/agents`, then try `/kb`, `/compare`, `/blind-review` or `/cross-check`.
- **Handle unavailable members.** An eligible member can give a directed reply in the original group for an ordinary question. Without a Git commit, ordinary tasks requiring parallel worktrees use a serial relay. Independent review reports insufficient membership rather than treating a relay as a blind review.

A2A delegation uses read-only `plan` mode. Keep automatic delegation to the current question and project path, allow project reads and require separate confirmation for writes or commands. Native ACP can include workspace context and follows the client's permission settings. See the [14 operations and connection guide](integrations/rho-clab-plugin/README.md).

![Clab Specialized Review draft with two agents checking data and reasoning separately](docs/assets/clab-review-en.png)

*Does the station with the most rides also have the highest bike utilization? Choose Specialized Review to have the first agent check the evidence and the second examine the reasoning. This offline draft has not been sent to a model.*

## WebDAV backup and restore

**These are encrypted incremental snapshots, not live two-way merges.** Open **Settings & tools → WebDAV sync** in the local browser. Use a separate remote directory for each workspace.

1. Enter an existing writable HTTPS directory, username and app password. Choose a separate encryption passphrase of at least 10 characters and store it independently. The server must support strong ETags and conditional writes.
2. Save edits, pause jobs writing related files and check the project list. Registered projects outside the root require opt-in. **Test connection** and **Save settings** do not upload projects. Choose **Sync now → Confirm upload**. Scheduled uploads run only while the service is running.
3. Reinstalling under the same Windows account can reload retained Rho user data. On another computer or after clearing that data, re-enter the address, account, app password and **original passphrase**. Choose **Restore latest backup** or select a snapshot. Confirm and open the new copy. The original project stays intact.

Snapshots can contain saved project files, project history and portable metadata. Unsaved changes, browser preferences, external Zotero libraries, link targets, caches, machine credentials and plugin packages are excluded. To back up a library scan, save the JSONL inside a selected project. Test a restore before relying on a backup. [Scope and recovery steps](docs/RESEARCH-WORKBENCH.md#webdav-snapshots)

## Verification and upgrades

Run these commands from the built app repository. Focused checks require a matching Core, Rscript and Chromium. Set `RHO_UI_CHROME` if needed. The separate Clab tests are above.

```sh
npm run test:custom-features
npm run test:contracts
npm run docs:build
npm run docs:check
```

For development, run `npm run dev -- --root ../trial-projects --state-dir ../dev-state --open`. Run the full application suite with `npm test`. Use disposable projects. Simulated peers do not verify live Word, Zotero, WebDAV, Clab or every platform.

**Before upgrading**, save your projects and uncommitted edits. Check the remotes and revisions of both repositories. Follow the [custom feature checklist (中文)](docs/CUSTOM-FEATURES.md) to verify branches, manuscripts, backup and plugins. Test a fresh installation before switching your everyday service. Maintain desktop shortcuts and local launch settings separately.

### Upgrading an existing Notebook

Starting with Rho 0.5.34, **opening an older local project automatically migrates its records to SQLite**. Before opening it, save your work, stop the previous service, pause cloud sync and back up the entire project (including `.rho`) and its matching service state directory.

To migrate manually, keep the service stopped. Replace `PROJECT` with the local project path and choose a new sibling directory for the backup. Review the read-only `plan` first, then migrate, check and back up the result:

```sh
node dist/cli.js storage plan PROJECT
node dist/cli.js storage upgrade PROJECT
node dist/cli.js storage check PROJECT
node dist/cli.js storage backup PROJECT --to PROJECT-backup
```

If interrupted, keep the entire `.rho` directory, run `plan` again and resume with `upgrade`. To return to 0.5.33, stop the service first. Use `node dist/cli.js storage rollback PROJECT` in place only if the migrated records are unchanged. Otherwise, use `node dist/cli.js storage export PROJECT --to PROJECT-legacy` to write a separate legacy copy.

## Troubleshooting

- **A plugin is missing during the build.** Check the sibling directory name, pinned commit, both patches and the build order. Do not substitute upstream HEAD for the selected revision.
- **The old interface still appears.** Use `node dist/cli.js` from this checkout. Check the service state directory and running version. Updating the source does not replace a running process or a global `rho` command.
- **Clab is online but a member does not respond.** Check A2A, Workspace and the member's sign-in independently. Inspect existing tasks before resubmitting. Older conversations retain their original agent command.

## Sources, privacy and licensing

The selected baseline is Rho `0.5.52` (`ac7cc3f8`), Desktop source `0.5.54`, Core `f80083ab` and Plugins `9a3b9878` with two patches. See [source selection](docs/RESEARCH-WORKBENCH.md#local-source-selection) for complete revisions. Check the [upstream app](https://github.com/YuLab-SMU/Rho), [upstream plugins](https://github.com/YuLab-SMU/Rho-plugins) and this repository independently.

Local-first does not mean that all data stays on your computer. Review destinations, permissions and data-sharing scope before using hosted models, Clab or WebDAV. Keep study data, connection files, tokens and passphrases out of Git. The app uses [AGPL-3.0-only](LICENSE). The independent Clab plugin uses [MIT](integrations/rho-clab-plugin/LICENSE). Retain attribution and license notices when redistributing.

[Docs](docs/README.md) · [Architecture](docs/ARCHITECTURE.md) · [Status](docs/STATUS.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Privacy](PRIVACY.md)
