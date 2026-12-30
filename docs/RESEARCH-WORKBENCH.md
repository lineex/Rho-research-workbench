# Research workbench

Rho's Research page reads existing project state. It does not maintain a second
study database. The optional external tools and the Zotero Library view described
below are separate from the Research page's project records.

## Local source selection

See the [illustrated custom feature and upgrade checklist](CUSTOM-FEATURES.md).
This integration builds on `lineex/Rho-research-workbench` at `dab42009`
and uses the following upstream sources:

| Component | Source revision |
| --- | --- |
| `YuLab-SMU/Rho` (Rho 0.5.52, Desktop source 0.5.54) | `ac7cc3f89cfa21cb83595851e05d0165b6ecb050` |
| `YuLab-SMU/Rho-core` | `f80083ab3ca15bab2c0f874f6fe51f49ccecd6f6` |
| `YuLab-SMU/Rho-plugins` before the two workbench patches | `9a3b9878d093cd1583ddf478ea582ec37dcc062a` |

`components.json` pins Core and Plugins. The application and lockfile resolve
plugin packages from **`../Rho-plugins-integrated`**. The source versions do not
identify the service already running on your machine or update an installed
desktop application.

Start in a **fresh copy of this integrated workbench**, with an unused sibling
directory for Plugins. Use Node 22.22.3+ on 22.x, 24.15.0+ on 24.x, or 26.x.
In Windows PowerShell, use `npm.cmd` in place of `npm` where required.

```sh
git clone https://github.com/YuLab-SMU/Rho-plugins.git ../Rho-plugins-integrated
git -C ../Rho-plugins-integrated switch --detach 9a3b9878d093cd1583ddf478ea582ec37dcc062a
node scripts/setup/apply-plugins-patch.mjs
node scripts/setup/apply-codex-writer-lock-patch.mjs
npm --prefix ../Rho-plugins-integrated ci
npm --prefix ../Rho-plugins-integrated run build
npm ci
npm run build
npm run check:contracts
npm run check:pack
```

The scripts apply two independent patches from `patches/`:

- `rho-plugins-workbench.patch` supplies the Zotero Library UI package, Markdown
  citations, media formats, file handling, Agent activity, translations and tests.
- `rho-plugins-codex-writer-lock.patch` updates Windows native session handling
  and its tests. See the [writer-lock incident](records/CODEX-WRITER-LOCK.md)
  for background; use the pin and paths above for this build.

Each matching `.json` manifest records the patch SHA-256 and the before/after
hashes for its files. Both scripts leave the changes staged at the pinned HEAD.
They can run in either order and verify an already applied patch on repeat.
If a target differs from both the base and the expected result, preserve the
local changes and review them before proceeding. Build Plugins first: the
application needs the additional packages and format exports.

For a separate local trial, use fresh project and state directories with the
built CLI. This starts the workbench service and opens the browser, not Electron:

```sh
node dist/cli.js --root ../trial-projects --state-dir ../trial-state --example on --open
```

## Native state

| Research view | Rho owner |
| --- | --- |
| Research question and task status | `task.map.read` and the existing Task Map / Graph |
| Durable ideas and study notes | Shared `project-notes.md`, through the Documents buffer |
| Work and Agent activity | `task.map.read` and `project.work.read` |
| Execution and declared output records | `project.runs` |
| Review decisions | Existing annotations in the Sticky notes panel |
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
selected. See [Writing](WRITING.md) for the Zotero Library, metadata and
abstract scans, DOCX review, and Windows conversion of a legacy DOC to an
editable DOCX copy. See
[Research work tree](CONVERSATION-BRANCHES.md) for returning branch results.

## WebDAV snapshots

Open **Settings & tools → WebDAV sync** in the local browser, not a paired
tab. Each Rho service has its own profile. Use a separate remote directory
for each independent workspace.

1. Enter an existing writable HTTPS folder, your WebDAV username and app
   password. Choose a separate encryption passphrase of at least 10 characters.
   Keep the passphrase somewhere independent of the computer and the server.
   Windows protects the local settings for the current Windows account. When
   Rho's user-data folder is retained during an app reinstall, the saved
   connection profile loads again automatically; **Restore latest backup**
   checks the remote versions and asks for confirmation before restoring a
   separate local copy. If the user-data folder was removed (for example,
   with `rho uninstall --purge`) or the Windows account changed, enter the
   WebDAV address, login and encryption passphrase again. Remote snapshots do
   not include these connection credentials.
2. Expand **Projects included**. By default, only registered projects under
   the root and managed workspaces are selected. **Include registered projects
   outside the root** also covers future registrations outside it. Save edits
   and pause jobs that write related files: SQLite databases use online
   backups, but the snapshot is not a transaction across files.
3. **Test connection** creates the `rho-sync-v1` directories and checks a
   temporary object, not project files. The server must support strong ETags
   and conditional writes. **Save settings** does not start an upload.
   Choose **Sync now → Confirm upload**. Optional uploads run every 5–1440
   minutes while the service is running. Each successful upload publishes
   a verified index last; unchanged content reuses existing encrypted blocks.
4. Choose **View snapshots → Restore a copy** and confirm a version. The list
   shows up to 100 recent versions. Use **Open folder** on a project under
   `Rho-WebDAV-restore-…/projects/`. The copy has a new project identity;
   original events may retain their source IDs. It does not merge changes
   between devices. **Forget settings** leaves the remote files intact.
   **Restore latest backup** is a shortcut that selects the newest listed
   snapshot, then shows the same confirmation before downloading it.

The upload includes saved project files, project history, a portable catalogue,
available layout templates and filtered Agent settings. Plugin inventory and
aggregate receipt counts are for reference only, not automatic reinstallation
or replay. Attached sources are not followed, including nested source folders.
A directory explicitly registered as its own project is evaluated separately.
External Zotero libraries are not scanned. To include a metadata export, save
the [JSONL file](WRITING.md#scan-metadata-abstracts-and-attachment-coverage)
inside a selected project before uploading.

Unsaved buffers, browser preferences, machine credentials, session leases,
linked files, Git metadata and caches are outside the backup. Filename filters
do not redact private information embedded in ordinary files or project history.
Check the excluded path count and test a restore before relying on a remote copy.

## Checks

`npm run build` checks the service and browser composition. `node --test
test/project-notes.test.mjs` checks append formatting and that an idea does not
become a conversation; `node --test test/run-export.test.mjs` checks the export
boundary, portable default folder names and provenance. `npm run
test:research-workbench` runs the paired-browser workflow in a disposable project:
it executes a base-R fixture, saves an idea to shared notes, reads the task map,
exports a result with one intentionally absent output, opens the exported table
in Studio, opens and closes the Sticky notes panel, and checks the narrow viewport for horizontal
overflow. It needs a local Rho Core, Rscript and Chrome or Edge; configure
`RHO_CORE_BINARY`, `RHO_RSCRIPT`, or `RHO_UI_CHROME` when they are not discoverable.
The check owns its service and state directory and does not restart a user's Rho.
The other browser scenario changes language while editing an idea, selects
a Chinese-named manuscript and opens the DOCX citation controls. It verifies
that merely opening the document leaves the file byte-for-byte unchanged.

After building both repositories, run the focused checks from this directory:

```sh
node --test test/plugin-view-selection.test.mjs test/zotero.test.mjs ../Rho-plugins-integrated/test/zotero-ui.test.mjs
node --test test/word-copy.test.mjs test/docx-review.test.mjs test/docx-zotero-browser.test.mjs test/docx-zotero-controls.test.mjs
```

These tests use fixtures, not your Zotero library. For a separate Windows
round trip, save and close Word first, then run `node scripts/checks/word-roundtrip.mjs`
with desktop Word, PowerShell 7 and Chrome available. It creates a temporary
DOC, converts it, edits and reviews the DOCX in Rho, and checks a legacy export
in Word. It does not exercise a live Zotero citation dialog.
