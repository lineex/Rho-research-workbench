# Project document and preview budgets

Observed on Windows on 2026-12-22 during publication of the automatic DOCX revision-recording change.

## Publication gap

The working installation had two source changes that had not been committed. The application documentation described a default of 1024 retained document buffers, but the application constructor passed only its 4 MiB per-buffer override to Documents. The selected component otherwise defaults to 64 buffers. The browser build also contains a 17,724,407-byte DOCX engine chunk, exceeding the service's previous 16 MiB static-asset ceiling. Publishing only the frontend changes would leave these backend corrections out of a fresh build.

The application now explicitly selects `documents.maxDocuments: 1024`, before operator overrides. Existing total-byte and undo budgets still apply; reaching the configured count rejects new buffers without deleting existing work. The static-file server permits at most 32 MiB per asset, checking both file metadata and bytes read. This is a per-file browser build budget, not an increase in document, archive or request budgets. The static path/type allowlist is unchanged.

## Executed checks

`test/application-budgets.test.mjs` checks actual loopback HTTP and disposable project state:

- Opening 65 distinct documents succeeds; the first remains readable. An unsaved edit and its undo state in the last document survive service close/reopen.
- An explicit two-document budget still rejects the third document with a bounded `limit` response; both existing buffers remain accessible.
- GET returns all bytes of a 17 MiB JavaScript asset; HEAD returns the same content length and no body. Both methods reject an asset one byte above 32 MiB.

Service TypeScript compilation passed. The budget, U2 document and DOCX review tests passed together: 19/19, no skips. The linked local dependency setup resolves plugin and application contracts through different physical directories without `--preserve-symlinks`; an initial limit assertion received a storage-classified response because the two copies have distinct `Fault` constructors. The successful command was:

```powershell
npm.cmd exec -- tsc
node --preserve-symlinks --test test/application-budgets.test.mjs test/docx-review.test.mjs test/document-u2.test.mjs
```

This test invocation preserves one contracts-module identity in this source checkout. No change to error handling was made to conceal the initial failure. The tests do not start or restart a user Host or R session, and do not modify research manuscripts.

## Publication boundaries

Upstream Rho `main` was fetched and verified at `47cab2dbc2c2e29790854997533e2e30ba37bde8`; it is already an ancestor of this branch, so no merge or conflict resolution was needed for that fetch. The destination was fetched before publication and is the user's `lineex/Rho-research-workbench` repository. Unrelated generated protocol/contract changes were backed up and retained locally, not staged with these fixes. README files remain unchanged. This source publication does not restart the running service or establish a new binary release.
