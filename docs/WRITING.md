# Notes, Zotero citations, Manuscript and DOCX

Project Notes and Markdown files use the shared Documents buffer. Notes save automatically; ordinary Markdown documents expose their existing Save control. Editing, citation insertion and undo use the Documents owner.

## Cite a local Zotero record in Notes and Markdown

1. Keep Zotero and its Zotero MCP service running. The default endpoint is <code>http://127.0.0.1:23120/mcp</code>.
2. Open **Notes**, or open a Markdown file in the workspace, and choose **Cite**.
3. Search by title, author, DOI or keyword. Select records and an installed CSL citation style.
4. Place the editor cursor where the text belongs, then choose **Insert citation** or **Insert bibliography**. Bibliographies start in a separate Markdown block; a References heading is added when needed.
5. Use the normal editor undo to revert an insertion. Project Notes saves the resulting text automatically.

These Notes and Markdown citations remain formatted plain text. A style change or later Zotero record edit does not regenerate earlier insertions. Bibliography insertion formats the selected records at the cursor; it does not collect every earlier citation or update an existing list. Review metadata and formatting before submission. Citation operations read and format library data without modifying Zotero.

The local browser service uses <code>RHO_ZOTERO_MCP_URL</code> when configured; it must be an HTTP loopback URL ending in <code>/mcp</code>. Requests time out after 8 seconds, responses are limited to 2 MiB, formatted text to 32,000 characters, and a request can select up to 100 records. Oversized content reports an error rather than silently truncating the bibliography.

## Cite directly in a DOCX

Rho's existing SuperDoc file-preview window now has a **Zotero Citations / 文献引用** control. This is a separate native DOCX path; it does not require the Zotero MCP plugin or an Office extension.

1. Start the Zotero desktop application on the same machine and open the DOCX in **Files**.
2. Place a collapsed cursor in the document body, open **Zotero Citations**, and choose **Add / edit citation**. Rho keeps the cursor before the native dialog opens.
3. Choose items and a CSL style in Zotero. The citation is written as a structured DOCX field (`ADDIN ZOTERO_ITEM CSL_CITATION`), not as an untracked text-only insertion.
4. Use **Bibliography** to insert or update a structured bibliography field (`ADDIN ZOTERO_BIBL`). **Refresh citations** updates existing Zotero fields, and **Citation style** stores the Zotero document preferences in the DOCX.
5. Choose **Save** in Rho to persist the edited DOCX. The existing single-buffer owner, save digest check, retained versions, undo grouping and tracked revisions remain active. A failed or cancelled citation transaction rolls back its grouped in-memory changes and leaves the draft available for retry or download.

Rho uses Zotero's loopback HTTP integration on port `23119` by default. If Zotero is configured for another local port, set `RHO_ZOTERO_HTTP_PORT` to that numeric port before starting Rho. The service accepts only loopback connector URLs and keeps one active native transaction per service; an unavailable or busy connector reports an actionable error rather than silently writing a citation.

The implemented DOCX path supports in-text citation styles, cached HTML text with basic bold/italic/underline/superscript/subscript and line breaks, multiple fields in one document and persistent document preferences. Footnote citation styles, nested or cross-paragraph imported fields, fields inside pending revisions and exact bibliography paragraph geometry are not supported. Word/Zotero desktop round-trip interoperability has not been certified; review the saved DOCX before submission. See the [DOCX Zotero citation episode](records/DOCX-ZOTERO-CITATIONS.md) for executed checks and the remaining native-desktop boundary.

## Keep the final manuscript in reach

1. In **Files**, choose **Manuscript**.
2. Use **Select final manuscript** to choose the current draft from the project or an attached source folder. The selection is saved per project.
3. Choose **Open in workspace**. The status card shows disk availability, modification time and size, alongside the shared draft version and unsaved changes.
4. Rho checks the selected file about every 3 seconds. Text files use the Documents buffer: clean buffers adopt disk updates, disjoint edits can merge, and overlapping unsaved edits stay protected and report a conflict on save.
5. If the file is moved or deleted, the selection remains visible with an unavailable status. Restore the file or choose its new location. Clearing the selection does not delete the file.

## Edit and review a DOCX

<code>.docx</code> files open in Rho's existing file preview window, powered by SuperDoc. The editor supports document editing and search, tracked-change display, accepting or rejecting individual revisions, comments, saving to the original project path and loading retained versions as drafts.

A fresh DOCX editing session starts in **Track changes (automatic) / 修订（自动留痕）** with markup visible. New insertions, deletions and replacements are recorded without choosing a mode first. Insertions use an underline and deletions a strike-through. **Preview / 预览** is read-only. **Direct edit (untracked) / 直接编辑（不留痕）** is an explicit exception for changes that should not become revisions; both Rho controls and the native mode menu label that exception. Both controls update the same mode. Returning to an existing unsaved buffer preserves its selected mode; another fresh document or a fresh browser session starts with tracking on, independently of that choice.

**Show markup / 显示留痕** changes the display independently in preview, editing and track-changes modes. Hiding markup shows the final text without accepting the revisions or switching off recording. New edits in automatic tracking mode are recorded even while markup is hidden. Saving or downloading while markup is hidden still preserves recorded revisions and comments. Accepting or rejecting a revision keeps the selected mode, so later edits continue to be tracked if track-changes mode was active. The revision list shows removed and inserted text separately for replacements.

A document can have a revised filename or retained file versions without containing tracked changes. The markup switch displays records already embedded in the DOCX; it does not reconstruct past edits made in ordinary editing mode, by external tools or by an Agent writing the file directly. The revision list explains this when no records exist. The [display and automatic-tracking episode](records/DOCX-REVIEW-DISPLAY.md) records the tested behavior and remaining boundaries. Recording into the unsaved buffer is immediate; use **Save** to persist the document, including its revisions, to disk. This setting governs the Rho DOCX editor, not an external Agent or another application writing the file directly.

Before a save, Rho compares the current file digest with the version loaded in the editor. If another process has changed the file, the editor retains the unsaved draft and reports the conflict. A successful save retains the replaced file in project state; up to 32 versions are available in the history panel. A historical version is loaded as a draft, so it is written to the manuscript only when the user saves it.

If the connection drops during a save, the file may already have been written. Rho pauses editing, revision decisions and citation changes until the outcome is resolved. **Retry save** sends the same request and document bytes. **Download copy** keeps those bytes separately. **Reopen** asks before discarding the pending draft. Switching views keeps the draft in this browser window; closing the window can still lose unsaved data.

DOCX files are limited to 64 MiB; expanded content is limited to 256 MiB, XML parts to 32 MiB and ZIP package entries to 4,096. The SuperDoc editor handles <code>.docx</code>; other Word, spreadsheet and presentation formats continue through their existing preview or native application flow. Notes and Markdown citations remain plain text, while the DOCX Zotero path above writes structured cached Zotero fields.

## Recursive work and writing

The research work tree nests child conversations beneath their parents. A child can create further children up to 32 levels. Each branch can retain up to 16 context snapshots, and a parent can retain up to 64 result handoffs. Select a settled source message and use **Create child conversation** within the branch to extend. Context snapshots, explicit parent synchronization and reviewed result handoffs are described in [Research work tree](CONVERSATION-BRANCHES.md). Branches share project files and live Notebook sessions.

The local interface adds English and Simplified Chinese labels for writing controls through **Settings & tools > Language / 语言**. Language changes preserve document text and bibliographic titles.

## Retention and verification boundaries

Creating a branch, selecting a manuscript or submitting a handoff does not remove or archive prior files. A later write to the same path can replace existing content. Use dated or versioned filenames and Git or another backup method for important files. The Manuscript selection is a pointer to the chosen file, not an automatic filename-based choice.

A handoff records an Agent result summary, file references and a human review decision. It does not verify analysis methods, statistical correctness, citation accuracy or scientific conclusions.
