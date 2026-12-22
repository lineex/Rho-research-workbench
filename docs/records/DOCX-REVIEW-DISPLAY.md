# DOCX review display regression

Updated: 2026-12-22.

## Observed episode

The local SuperDoc 2.41.1 integration could show a pressed markup button while rendering a different projection. In editing or suggesting mode, hiding markup left insertion decoration visible. Entering suggesting did not reveal markup. Accepting or rejecting one revision also switched future work to ordinary editing.

Before changing the application, `origin/main` was fetched and merged into the existing local branch; it was already up to date at `47cab2dbc2c2e29790854997533e2e30ba37bde8`. Unrelated contract/plugin changes were left intact. The change stays in the application-owned DOCX view; there is no new plugin or server endpoint.

## Cause and bounded change

`setViewingOptions` controls the viewing-mode projection, but SuperDoc 2.41.1 mode changes also reset its mounted editing projection. Applying only the viewing option did not control editing/suggesting display. The integration now applies the selected document mode and then the public v2 `setTrackedChangesPreferences` review/final projection. A small helper and regression tests keep this ordering explicit. This compatibility call is version-specific and must be rechecked when upgrading SuperDoc.

- A new session shows existing revisions. Entering suggesting reveals markup; repeating the same mode preserves an explicit hide choice.
- The public document observer synchronizes native toolbar mode changes with Rho's controls. Temporary save/review modes do not replace the person's requested mode.
- Public document-scoped decoration variables underline insertions and strike deletions. Existing run text colors can remain; colored decoration, not a guaranteed recoloring of every text run, is the display cue.
- Save and download explicitly use `isFinalDoc: false` and external comments, regardless of display choice.
- Replacement items show both deleted and inserted text, with localized type labels. Empty revision lists distinguish ordinary edits from recorded revisions.
- Accept/reject restores the chosen mode so later suggesting edits are still recorded.

See [writing controls](../WRITING.md#edit-and-review-a-docx) for the user-facing distinction between recording revisions and showing them.

## Executed checks

A disposable `DOCX Revision QA` project and minimal OOXML fixtures were used; the formal manuscript was never edited.

| Check | Observation |
| --- | --- |
| `node --test test/docx-review.test.mjs` | 10/10 passed: six mode/display combinations, mode entry, display retention, temporary save lock and export options. |
| `npm.cmd exec -- tsc -p tsconfig.web.json` | Passed. |
| `npm.cmd run build:web` | Passed; 274 assets, manifest SHA-256 `91b6184c0b5f800cc3a548f291d2bbd4d3aa4f02d2ccbdddb3466bfe4ea368d5`. |
| Existing revisions | Imported adjacent deletion/insertion displayed as one replacement; both removed and inserted text appeared with visible decorations. |
| Display matrix | Actual browser checks in viewing, editing and suggesting: hidden display removed deleted text and insertion decoration; showing markup restored them. Button/frame state matched. |
| Native toolbar | Selecting editing in the native mode menu updated Rho's mode control and status. |
| New revisions | Actual keyboard input created a replacement and an insertion; the panel reported two review items. |
| Save/reopen with markup hidden | Both revisions survived and were visible again after revealing markup. |
| Download with markup hidden | Downloaded OOXML retained two `w:ins`, one `w:del`, author and timestamp. Download SHA-256: `d7d102c52d512841dfa0ba88de6e199eab5807e26f71e569b60348c7bb442fd7`. |
| Accept/reject | Accepted replacement retained new text; rejected insertion disappeared. Each decision survived save/reopen; suggesting mode stayed selected. |
| Ordinary vs. tracked edits | Ordinary test text generated zero revisions. Subsequent suggesting text generated exactly one insertion. Final OOXML contained that insertion, but not the ordinary text inside it. |
| Continued tracking | Suggesting still recorded new input after both review decisions. |
| Browser errors | No captured console errors during the post-fix QA run. |
| Formal manuscript | Read-only XML scan found no embedded insertion/deletion, move, cell or property-change records. Its pre-check SHA-256 remained unchanged. No past revisions were synthesized. |

Documentation assembly, link/anchor checks and the VitePress build passed (40 pages, 220 rewritten links). The initial check detected the new page missing from generated navigation; regenerating with `docs:assemble` resolved it. Writing guidance, this record and Status were inspected in the rendered site.

Local evidence is retained outside source control under `D:/software/Rho/work/docx-review-qa-20261220/`: the markup-hidden download, the post-decision document and `xml-evidence.json`. The web build log is `D:/software/Rho/work/docx-review-build.log`.

## Local deployment and limits

Web assets were copied into the selected local runtime, with its prior web directory backed up and old hashed chunks retained for already-open tabs. HTML is copied last. The actual browser loaded `index-DBIzfJoo.js` and `docx-editor-BXLiNm66.js`; it was not testing only source files. The service and user R sessions were not restarted. The CLI startup fingerprint is older than the on-disk fingerprint because `dist/web/composition.json` participates in that fingerprint; this is recorded rather than reported as a fully restarted service.

Save any unsaved work before refreshing an already-open page to load the new assets. The patch does not reconstruct untracked historical edits or infer revisions from a filename, snapshot or Agent-written replacement. Desktop Word interoperability, formatting-only/comment regression scenarios and the entire application test suite were not exercised in this episode. README was left unchanged. At the time this episode was recorded, the local fix had not yet been published.

## Automatic recording follow-up

Date: 2026-12-22. The user asked that **new** edits automatically retain revisions, like Word's track-changes mode. Before modifying core code, the upstream remote was fetched (the default Schannel transport failed; OpenSSL succeeded). The selected upstream main was already an ancestor of this checkout, so the merge required no conflict resolution. Existing unrelated working changes were retained.

### Cause and bounded change

The repaired display still opened a fresh document in `viewing`, and the ambiguous **Edit** control selected `editing`, which deliberately does not record revisions. Enabling the SuperDoc track-changes extension is not itself a replacement for selecting `suggesting`.

`createDocxReviewState()` now gives each fresh session independent `{ mode: 'suggesting', markup: true }` state. The SuperDoc constructor uses that same state rather than starting in preview and relying on a later toggle. Both Rho's controls and native mode labels identify **Track changes (automatic)** versus **Direct edit (untracked)**; the localized native menu labels were also checked in the live browser. The status makes clear that hiding markup does not stop recording. Preview, deliberate direct editing, shared buffer ownership, undo, digest-based conflicts, explicit saving and revision-preserving export remain in place. An existing buffered document retains a deliberate mode selection; that selection does not propagate to another fresh document or a cold browser session.

### Executed follow-up checks

Two new minimal DOCX fixtures with no pre-existing revisions were created in the disposable `DOCX Revision QA` project. No tracking-mode button was used before the initial edit in either file.

| Check | Observation |
| --- | --- |
| Focused tests | `node --test test/docx-review.test.mjs`: 13/13 passed, adding default recording, independent session state and repeated temporary locks while markup is hidden. |
| Web typecheck/build | `npm.cmd exec -- tsc -p tsconfig.web.json` and `npm.cmd run build:web` passed. Build inventory: 274 assets; SHA-256 `aba824d00c27c2addd5621829713411f3299f623ba8a88d1de29049b8ec0b477`. |
| Fresh open and first input | The initial selected mode was suggesting with markup shown. The first typed insertion immediately appeared in the review list without a manual mode selection. |
| Replacement and deletion | Replacing the baseline heading produced a replacement; deleting a separate original line produced a deletion. The review list showed three changes in total, with visible insertion/deletion decorations. |
| Hidden markup | Further typed text was included in the tracked insertion while final text was displayed. Mode stayed suggesting. |
| Save/reopen/download | Saving while markup was hidden and reopening retained all three review items. Downloaded OOXML contained two `w:ins` and two `w:del` elements, all with author `Rho` and timestamps. The hidden-input marker was inside `w:ins`. |
| Accept/reject and more input | Accepting the heading replacement and rejecting the standalone deletion restored the intended text; suggesting remained selected. Further input in another paragraph created another insertion, which was saved. |
| Independent documents | After explicitly selecting direct editing in the first document, a fresh second document still opened in suggesting. Its first input generated an insertion. |
| Deliberate untracked edit | Explicit direct-edit input in the second file was outside `w:ins`; the previously tracked insertion remained. |
| Cold browser reload | After saving and refreshing the QA tab, reopening the second document started in suggesting with markup on, rather than inheriting its previous direct-edit choice. Its saved insertion remained. |
| Runtime and screenshots | The live page loaded `index-DYShJbUq.js` and the deployed DOCX chunk was `docx-editor-JFFXusVr.js`. Screenshots of visible markup, the review panel and the post-reload default state were inspected. No captured console errors in the post-reload QA tab. |
| User manuscript | Read-only SHA-256 check remained `8e3a64b94a4d8087a0573c0a07ead1dece98e309d3e2b06d93f70cd940f8bb15`. The formal document was not edited. |

Follow-up evidence is retained at `D:/software/Rho/work/docx-auto-track-qa-20261222/`: `markup-hidden-download.docx`, `after-decisions.docx`, `second-document.docx` and the asserted `xml-evidence.json`. The build log is `D:/software/Rho/work/docx-auto-track-build.log`.

Documentation assembly and link/anchor checks passed for 40 pages and 221 rewritten links; `npm.cmd run docs:build` passed. The changed writing guide, follow-up record and current Status were inspected in the rendered site.

### Deployment and boundaries

The prior web directory was backed up to `D:/software/Rho/local-runtime-0.5.22/web-backup-docx-auto-track-20261222`. Assets, the Vite manifest and build records were copied before HTML; old hashed chunks were retained for already-open tabs. The service and user R sessions were not restarted. Save any unsaved work before refreshing an existing Rho page; old in-memory sessions do not receive new defaults merely because files on disk changed. The earlier startup-versus-disk fingerprint caveat still applies to this asset-only deployment.

Automatic recording here applies to edits made in the Rho DOCX editor. It is not autosave, retroactive recovery, a file-system diff service or an external Agent write interceptor. Desktop Word interaction, formatting-only changes, comments and the full application suite were not re-tested in this follow-up. README remains unchanged.
