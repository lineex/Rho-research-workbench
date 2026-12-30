# DOCX Zotero citations

Updated: 2026-12-30.

## Scope

This episode adds Zotero's native HTTP integration protocol to Rho's existing SuperDoc DOCX preview. The browser owns the editor and cursor; Rho's local service owns the authenticated, project-scoped transaction with Zotero. The DOCX adapter writes structured Zotero fields and stores document preferences in a namespaced custom XML part. It does not add an Office extension or route citation work through the Zotero MCP search service.

## Executed checks

The following checks ran in the Windows source checkout:

```powershell
npm.cmd exec -- tsc
node --preserve-symlinks --test test/zotero-documents.test.mjs test/zotero-document-routes.test.mjs
node --preserve-symlinks --test test/docx-zotero-browser.test.mjs
node --preserve-symlinks --test test/docx-zotero-controls.test.mjs
```

The combined focused invocation finished with **33/33 tests passed**, with no skips. The results were:

- 12/12 backend transaction checks passed: fixed loopback routes, replay identity, one active dialog, cancellation draining, disconnect cleanup, bounded responses and configurable local port.
- The route check passed: cross-origin, remote browser, wrong project/path, non-DOCX and wrong credentials were rejected; the route did not start a Host or save a DOCX implicitly.
- The real SuperDoc browser check passed: a Zotero item field retained an italic cached citation, preferences, grouped undo, an existing `w:ins` revision and the structured field after DOCX export/reopen. Updating and rolling back the field preserved the earlier tracked insertion. HTML scripts/images were ignored and supported typography/line breaks were applied as explicit editor formatting.
- The real Rho controls check passed with a scripted native-protocol peer: add/edit citation, explicit field edit, bibliography, style change, refresh, save/reopen, ZIP-level field checks and failed-operation rollback. The test used the actual Rho HTTP routes, BrowserClient, React controls and SuperDoc engine.

The broader application suite was not used as a release gate. Existing unrelated research-workbench and recursive-branch fixtures still have their previously recorded failures. The README files were not changed.

## Native desktop boundary

The installed Zotero desktop was inspected read-only. Its extracted source exposes the expected `/connector/document/execCommand` and `/connector/document/respond` protocol. A local Zotero HTTP server returned `X-Zotero-Version: 10.0.11` and `X-Zotero-Connector-API-Version: 3` on `/connector/ping` after an isolated local port was selected. A real `execCommand` request opened the native integration transaction and remained pending as expected while no citation choice was made.

A full picker-to-save desktop run was not certified in this episode: the default `23119` port was occupied by another local process, and a pre-existing Zotero integration transaction had to be left untouched rather than force-closing the user's application. Configure `RHO_ZOTERO_HTTP_PORT` to Zotero's active loopback port and complete a manual chooser/save pass before treating desktop Zotero/Word interoperability as certified. This limitation does not invalidate the deterministic Rho route and SuperDoc checks above.

## Preservation and failure behavior

- One lease is allowed per Rho service, with a stable request identity and replayed start/reply results.
- Native command packets are bounded to 2 MiB, cleanup is bounded to 512 commands and completed transactions never receive a second response.
- The DOCX adapter opens a history group before mutation, uses explicit direct field operations while the editor is in a temporary input lock, persists only after native completion and undoes the group on failure. Existing pending revisions around a Zotero field are rejected before destructive replacement.
- Saving remains a separate user action. Rho's normal DOCX digest/concurrency check and retained-file history continue to apply.

## Compact citation tools

The review legend, success notice and Zotero instructions used to stack above the page. In the 1440 × 940 Chinese workbench fixture, the top of the white document page moved from y=380 to y=223 after the change. The review list now owns the legend. The citation panel and notices float above the editor instead of resizing it.

The Windows web build passed. The Chinese manuscript check exercised the assembled workbench at widths of 1440 and 390 pixels without changing the DOCX bytes. The 28 focused DOCX, conversion and connector checks included a real SuperDoc editor with a scripted Zotero peer. Opening help left the document rectangle unchanged. Returning to the document, scrolling, typing, choosing a command or pressing Escape dismissed the tools. Typed text was still recorded as a revision. The success notice expired while the unsaved indicator remained. A pending save retained its retry bytes, and a separate external write left the draft protected with a persistent conflict warning.

These checks did not use a live Zotero chooser or a personal manuscript.
