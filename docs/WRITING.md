# Zotero Library, Notes, Manuscript and Word documents

Use **Zotero Library** to search, export or scan records. **Cite** in Notes and Markdown inserts plain text. **Zotero Citations** in a DOCX writes structured fields through a separate desktop connector. For a legacy `.doc`, create a DOCX copy before editing.

## Browse, cite, export and import with Zotero Library

1. Start Zotero and the Zotero MCP service on the Rho machine. The default endpoint is `http://127.0.0.1:23120/mcp`. To change it, set `RHO_ZOTERO_MCP_URL` before starting Rho. Use an HTTP loopback address with the exact path `/mcp`, without credentials, a query or a fragment.
2. In a local project, open **Plugins**, search for `Zotero` and choose **Documents / 文档**. Under **Views**, click **Show it here / 在此显示** beside **Zotero Library / Zotero 文献库**. This is the compiled `zotero.library` view of Documents, not a separate server or a Zotero desktop add-on.
3. In **Browse & cite**, optionally select a collection, enter a title, author, DOI or keyword, and choose **Search**. Click a title for the abstract and reported attachment metadata. Use **More results** for another page.
4. Select records and an installed CSL style. **Format citation** and **Format bibliography** produce text you can copy. To download bibliographic data instead, choose BibLaTeX, BibTeX, CSL-JSON or CSL-YAML and **Export selected**.

**Import a project attachment** (`zotero.import`) writes to Zotero. Enter a project-relative path such as `papers/article.pdf`, optionally supply an existing parent item key, then choose **Copy into Zotero** or **Link to project file** and **Import attachment**. A link depends on the project file staying at that location. Import accepts a regular file inside the project up to 100 MiB. It does not parse a bibliography into new reference records. Only the local browser can import; paired browsers have no access to these Zotero operations.

An export accepts up to 500 distinct keys and 4 MiB of output. If the default MCP service specifically reports that Better BibTeX is unavailable, Rho tries Zotero Desktop's local API on `127.0.0.1:23119` for the selected items in the personal library. Enable that API or install Better BibTeX. Rho does not switch a custom MCP endpoint to this library. This export port is separate from the configurable DOCX connector below.

## Scan metadata, abstracts and attachment coverage

Choose **Full-library analysis → Analyze entire library**. The scan ignores the collection and search filters in **Browse & cite**. It requests up to 30 records per page from the library exposed by the MCP service, then retrieves item details. Avoid changing the library during this offset-based scan. It is not a frozen snapshot.

- **Pause scan** stops after the current page. **Continue scan** requests the next page in this view; **Analyze entire library** starts over. Results live in the view, so download them before closing it or reloading the browser.
- **Download JSONL** saves a summary followed by scanned item records, including available abstracts. The display filter does not limit the download. If pages remain or any detail lookup failed, the download has `-partial` in its filename and `complete: false` in the summary. Review the failed keys in `coverage.detailsFailures`; continuing to the next page does not retry them.
- The view rejects duplicate or missing keys, unexpected offsets, changing reported totals and a last page that falls short of a known total. Restart after an inconsistency. If `totalReported` is `null`, there is no independent total to reconcile against the number of unique records.
- Both the view and the JSONL summary use **all scanned records** (`coverage.itemsScanned`) as the denominator. `coverage.abstractPercent` counts the percentage with abstracts; `coverage.attachmentPercent` counts the percentage with at least one reported attachment. Both are rounded to two decimal places. A complete scan can still have missing abstracts or unknown attachment coverage.
- `attachmentCountsKnown` counts records with an attachment list, including empty lists. Unknowns are `itemsScanned - attachmentCountsKnown`, not confirmed absences. The scan does not open files, verify readability or analyze full text.

A connected Agent with access to the project can call `zotero.collections`, `zotero.search`, `zotero.details`, `zotero.styles`, `zotero.citation`, `zotero.export` and `zotero.analysis.page`. For example, ask it to search for a DOI, check the returned title and authors, then format the selected reference. For a library scan, ask it to follow `pagination.nextOffset` until `hasMore` is false and report failures and unknown coverage. These operations read and format data; they neither import attachments nor insert live Word fields.

The browser and Agent clients allow 45 seconds for search, 90 seconds for export and 110 seconds **per analysis page** by default. Individual MCP responses are limited to 2 MiB. The MCP calls allow 30 seconds for search and export and 8 seconds for other tools. Split large selections if an export or citation exceeds the limits.

## Cite a local Zotero record in Notes and Markdown

Project Notes and Markdown files use the shared Documents buffer. Notes save automatically; ordinary Markdown documents expose their existing Save control. Editing, citation insertion and undo use the Documents owner.

1. Keep Zotero and its Zotero MCP service running as described above.
2. Open **Notes**, or open a Markdown file in the workspace, and choose **Cite**.
3. Search by title, author, DOI or keyword. Select records and an installed CSL citation style.
4. Place the editor cursor where the text belongs, then choose **Insert citation** or **Insert bibliography**. Bibliographies start in a separate Markdown block; a References heading is added when needed.
5. Use the normal editor undo to revert an insertion. Project Notes saves the resulting text automatically.

These Notes and Markdown citations remain formatted plain text. A style change or later Zotero record edit does not regenerate earlier insertions. Bibliography insertion formats the selected records at the cursor; it does not collect every earlier citation or update an existing list. Review metadata and formatting before submission. Citation operations read and format library data without modifying Zotero.

One plain-text formatting request accepts up to 100 distinct records and 32,000 characters of formatted output. Oversized content reports an error rather than silently truncating the bibliography.

## Cite directly in a DOCX

Open **Zotero Citations / Zotero 文献引用** in the DOCX toolbar. The floating controls include **Instructions / 使用说明** and existing citations. Choosing a command, returning to the document or pressing **Esc** closes the controls without moving the page. This path uses Zotero Desktop, not the Zotero MCP plugin or an Office extension.

1. Start the Zotero desktop application on the same machine and open the DOCX in **Files**.
2. Place a collapsed cursor in the document body, open **Zotero Citations**, and choose **Add / edit citation**. Rho keeps the cursor before the native dialog opens.
3. Choose items and a CSL style in Zotero. The citation is written as a structured DOCX field (`ADDIN ZOTERO_ITEM CSL_CITATION`), not as an untracked text-only insertion.
4. Use **Bibliography** to insert or update a structured bibliography field (`ADDIN ZOTERO_BIBL`). **Refresh citations** updates existing Zotero fields, and **Citation style** stores the Zotero document preferences in the DOCX.
5. Choose **Save** in Rho to persist the edited DOCX. The success notice disappears after 3.5 seconds; **Unsaved edits** stays visible until you save. The existing single-buffer owner, save digest check, retained versions, undo grouping and tracked revisions remain active. A failed or cancelled citation transaction rolls back its grouped in-memory changes and leaves the draft available for retry or download.

Rho uses Zotero's loopback HTTP integration on port `23119` by default. If Zotero is configured for another local port, set `RHO_ZOTERO_HTTP_PORT` to the matching port (1024–65535) before starting Rho. The service accepts only loopback connector URLs and keeps one active native transaction per service; an unavailable or busy connector reports an actionable error rather than silently writing a citation.

The implemented DOCX path supports in-text citation styles, cached HTML text with basic bold/italic/underline/superscript/subscript and line breaks, multiple fields in one document and persistent document preferences. Footnote citation styles, nested or cross-paragraph imported fields, fields inside pending revisions and exact bibliography paragraph geometry are not supported. Word/Zotero desktop round-trip interoperability has not been certified; review the saved DOCX before submission. See the [DOCX Zotero citation episode](records/DOCX-ZOTERO-CITATIONS.md) for executed checks and the remaining native-desktop boundary.

## Keep the final manuscript in reach

1. In **Files**, choose **Manuscript**.
2. Use **Select final manuscript** to choose the current draft from the project or an attached source folder. The selection is saved per project.
3. Choose **Open in workspace**. The status card shows disk availability, modification time and size. For text files with a shared draft, it also shows its version and unsaved changes. Use the DOCX editor itself for Word draft status.
4. Rho checks the selected file about every 3 seconds. Text files use the Documents buffer: clean buffers adopt disk updates, disjoint edits can merge, and overlapping unsaved edits stay protected and report a conflict on save.
5. If the file is moved or deleted, the selection remains visible with an unavailable status. Restore the file or choose its new location. Clearing the selection does not delete the file.

## Edit a legacy DOC as a DOCX copy

The local Windows workflow requires Microsoft Word desktop and PowerShell 7. Make `pwsh.exe` available on `PATH` or set `RHO_PWSH` to its full path before starting Rho. Opening an existing DOCX in the Rho editor does not require Word.

1. In **Files** or **Manuscript**, open a trusted Word 97–2003 binary `.doc` inside the local project. Select **Convert to DOCX and edit / 转换为 DOCX 并编辑** and confirm. Cancelling leaves the original alone.
2. For `paper.doc`, Word converts a private copy with macros disabled. Rho opens `paper.rho.docx` beside the original. An existing copy is never replaced; choose **Open existing DOCX copy** or rename it first.
3. Edit, review and **Save** in the DOCX editor. Saving affects the copy, not `paper.doc`. If this is now the final draft, select the DOCX under **Manuscript**.

Conversion accepts a regular local project file up to 64 MiB, not a link, network path or attached source. Review downloaded, protected or macro-enabled documents in Word. For supported files, the converter reopens the output and checks its format and revision and comment counts before publishing it. Matching counts do not guarantee identical layout, fields or revision contents. Keep the original and inspect the result in Word.

If you need a separate legacy export, save the DOCX and run the following from the workbench source directory in PowerShell 7 on Windows:

```powershell
.\scripts\convert-word-copy.ps1 -Path 'D:\project\paper.rho.docx'
```

This creates `paper.rho.legacy.doc` without overwriting an existing file. There is no in-place `.doc` save in SuperDoc.

## Edit and review a DOCX

<code>.docx</code> files open in Rho's existing file preview window, powered by SuperDoc. The editor supports document editing and search, tracked-change display, accepting or rejecting individual revisions, comments, saving to the original project path and loading retained versions as drafts.

A fresh DOCX editing session starts in **Track changes (automatic) / 修订（自动留痕）** with markup visible. New insertions, deletions and replacements are recorded without choosing a mode first. Insertions use an underline and deletions a strike-through. **Preview / 预览** is read-only. **Direct edit (untracked) / 直接编辑（不留痕）** is an explicit exception for changes that should not become revisions; both Rho controls and the native mode menu label that exception. Both controls update the same mode. Returning to an existing unsaved buffer preserves its selected mode; another fresh document or a fresh browser session starts with tracking on, independently of that choice.

**Show markup / 显示留痕** changes the display independently in preview, editing and track-changes modes. Hiding markup shows the final text without accepting the revisions or switching off recording. New edits in automatic tracking mode are recorded even while markup is hidden. Saving or downloading while markup is hidden still preserves recorded revisions and comments. Accepting or rejecting a revision keeps the selected mode, so later edits continue to be tracked if track-changes mode was active. The revision list shows removed and inserted text separately for replacements.

Open **Review list / 修订列表** for the current editing mode and markup legend. Closing the list does not change recording or markup.

A document can have a revised filename or retained file versions without containing tracked changes. The markup switch displays records already embedded in the DOCX; it does not reconstruct past edits made in ordinary editing mode, by external tools or by an Agent writing the file directly. The revision list explains this when no records exist. The [display and automatic-tracking episode](records/DOCX-REVIEW-DISPLAY.md) records the tested behavior and remaining boundaries. Recording into the unsaved buffer is immediate; use **Save** to persist the document, including its revisions, to disk. This setting governs the Rho DOCX editor, not an external Agent or another application writing the file directly.

Before a save, Rho compares the current file digest with the version loaded in the editor. If another process has changed the file, the editor retains the unsaved draft and reports the conflict. A successful save retains the replaced file in project state; up to 32 versions are available in the history panel. A historical version is loaded as a draft, so it is written to the manuscript only when the user saves it.

If the connection drops during a save, the file may already have been written. Rho pauses editing, revision decisions and citation changes until the outcome is resolved. **Retry save** sends the same request and document bytes. **Download copy** keeps those bytes separately. **Reopen** asks before discarding the pending draft. Switching views keeps the draft in this browser window; closing the window can still lose unsaved data.

DOCX files are limited to 64 MiB; expanded content is limited to 256 MiB, XML parts to 32 MiB and ZIP package entries to 4,096. SuperDoc edits `.docx` files, including converted copies. It does not edit legacy `.doc` files, spreadsheets or presentations directly.

## Recursive work and writing

The research work tree nests child conversations beneath their parents. A child can create further children up to 32 levels. Each branch can retain up to 16 context snapshots, and a parent can retain up to 64 result handoffs. Select a settled source message and use **Create child conversation** within the branch to extend. Context snapshots, explicit parent synchronization and reviewed result handoffs are described in [Research work tree](CONVERSATION-BRANCHES.md). Branches share project files and live Notebook sessions.

The local interface adds English and Simplified Chinese labels for writing controls through **Settings & tools > Language / 语言**. Language changes preserve document text and bibliographic titles.

## Retention and verification boundaries

Creating a branch, selecting a manuscript or submitting a handoff does not remove or archive prior files. A later write to the same path can replace existing content. Use dated or versioned filenames and Git or another backup method for important files. The Manuscript selection is a pointer to the chosen file, not an automatic filename-based choice.

A handoff records an Agent result summary, file references and a human review decision. It does not verify analysis methods, statistical correctness, citation accuracy or scientific conclusions.
