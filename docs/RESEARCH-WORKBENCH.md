# Research workbench

Rho's Research page is a first-party view over existing project state. It adds no
parallel study database, server, plugin, or DSH compatibility path.

## Local source selection

This workbench integrates `lineex/Rho-research-workbench` at `b3704fb6` with
`YuLab-SMU/Rho` at `e0df57ddab88f8356c7bef460440f477d55309af` (Rho 0.5.45,
Desktop source 0.5.49). `components.json` selects Rho Core `19b7ed71` and the
Plugins revision below. Use these pins instead of the older 0.5.23 example
in the repository README. The source version does not indicate that a running
service or a desktop installation has been replaced.

Start in a **fresh copy of this workbench revision**, with an unused sibling
directory for Plugins. The Windows checks used Node 24.24.0. In PowerShell,
use `npm.cmd` in place of `npm` where required.

```sh
git clone https://github.com/YuLab-SMU/Rho-plugins.git ../Rho-plugins
git -C ../Rho-plugins checkout --detach 9e24173f48a789f34be34f2608381882b136138a
node scripts/setup/apply-plugins-patch.mjs
# Optional Windows Codex writer check, selected in the local verification:
node scripts/setup/apply-codex-writer-lock-patch.mjs
npm --prefix ../Rho-plugins ci
npm --prefix ../Rho-plugins run build
npm ci
npm run build
npm run check:contracts
npm run check:pack
```

The first patch supplies the workbench's media formats, file handling, activity
and Markdown citation support. It includes the former Zotero patch. The second
is the independent [Codex writer check](records/CODEX-WRITER-LOCK.md).
Both scripts verify their own input and output hashes. They leave the selected
changes staged in the Plugins checkout, whose HEAD stays at the upstream pin.
Build Plugins before the application: an unpatched checkout lacks the format
exports used by the workbench.

## Native state

| Research view | Rho owner |
| --- | --- |
| Research question and task status | `task.map.read` and the existing Task Map / Graph |
| Durable ideas and study notes | Shared `project-notes.md`, through the Documents buffer |
| Work and Agent activity | `task.map.read` and `project.work.read` |
| Execution and declared output records | `project.runs` |
| Review decisions | Existing annotations in the Review drawer |
| Output inspection | `action.export` creates an ordinary project folder with output and provenance files; those files open through `project.openFile` into Rho Studio |

The view is a navigation and presentation surface; it does not declare or infer
scientific validity. Run execution, declared-file presence, artifact integrity,
domain checks, and scientific interpretation remain distinct facts.

`project.runs` exposes declared artifact names relative to their run output
directory, not as files at the project root. The Results view therefore does not
open those names directly. A person chooses **Export run files**; Rho's existing
`action.export` checks the retained run, writes into a new project folder, and
records provenance. The view then opens only files reported as exported, including
the provenance report. Unsaved script text is explicitly left out; the code from
the run's own record and its outputs remain separate from current working files.

Ideas are ordinary level-2 sections such as `## Idea: ...` in project notes, with
`### Question` and optional `### Data & method` subsections. They have no
`rho:session` marker and therefore do not masquerade as Agent conversations.
Edits use the shared Documents buffer's expected version and revision, preserve
existing unsaved edits, and save only when the buffer was already clean.

Use **Settings & tools** to switch between English and Simplified Chinese.
An editable local project exposes **Manuscript** even before a final draft is
selected. See [Writing](WRITING.md) for the DOCX and citation controls and
[Research work tree](CONVERSATION-BRANCHES.md) for returning branch results.

## Checks

`npm run build` checks the service and browser composition. `node --test
test/project-notes.test.mjs` checks append formatting and that an idea does not
become a conversation; `node --test test/run-export.test.mjs` checks the export
boundary, portable default folder names and provenance. `npm run
test:research-workbench` runs the paired-browser workflow in a disposable project:
it executes a base-R fixture, saves an idea to shared notes, reads the task map,
exports a result with one intentionally absent output, opens the exported table
in Studio, opens and closes the Review drawer, and checks the narrow viewport for horizontal
overflow. It needs a local Rho Core, Rscript and Chrome or Edge; configure
`RHO_CORE_BINARY`, `RHO_RSCRIPT`, or `RHO_UI_CHROME` when they are not discoverable.
The check owns its service and state directory and does not restart a user's Rho.
The second browser scenario changes language while editing an idea, selects
a Chinese-named manuscript and opens the DOCX citation controls. It verifies
that merely opening the document leaves the file byte-for-byte unchanged.
