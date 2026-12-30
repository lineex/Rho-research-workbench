import { useEffect, useMemo, useRef, useState } from 'react';
import { SuperDoc } from 'superdoc/url';
import type { TrackChangesItem, TrackChangesSlice } from 'superdoc/ui';
import 'superdoc/style.css';
import type { BrowserClient, DocxSaveResult, DocxVersionRef } from '../src/browser.js';
import './docx-editor.css';
import { uiText } from './i18n/messages.js';
import { isImeComposing } from './platform.js';
import { ZoteroDocxAdapter, runZoteroDocx } from './docx-zotero.js';
import { applyDocxReviewDisplay, createDocxReviewState, docxReviewExport, selectDocxMode, type DocxMode as Mode } from './docx-review.js';

type Pending = { bytes: Uint8Array; expectedDigest: string; contentDigest: string; changeId: string };
type Session = {
  key: string; frame: HTMLDivElement; toolbar: HTMLDivElement; canvas: HTMLDivElement; editor?: SuperDoc;
  client: BrowserClient; projectId: string; path: string; principalId?: string; digest: string;
  ready: boolean; busy: boolean; dirty: boolean; conflict: boolean; mode: Mode; markup: boolean;
  citing?: AbortController; citationFields?: { id: string; text: string }[];
  error: string; message: string; history: DocxVersionRef[]; review?: TrackChangesSlice; pending?: Pending;
  listeners: Set<() => void>; touched: number; dead: boolean; suppressUpdates: number; opening?: Promise<void>; stopReview?: () => void; stopMode?: () => void; applyingMode: boolean;
};
const sessions = new Map<string, Session>(), maxSessions = 8;
const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const isChinese = () => /^zh/i.test(document.documentElement.lang);
const label = (en: string, cn: string) => isChinese() ? cn : en;
const detail = (error: unknown) => String((error as any)?.error?.message ?? (error as any)?.message ?? error);
// Cached drafts outlive their mounted frame. Protect them until all are clean.
function beforeUnload(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ''; }
function notify(session: Session) {
  session.touched = Date.now();
  if ([...sessions.values()].some(s => s.dirty || s.pending)) window.addEventListener('beforeunload', beforeUnload);
  else window.removeEventListener('beforeunload', beforeUnload);
  for (const listener of session.listeners) listener();
}
const formatBytes = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
const sha = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer)), n => n.toString(16).padStart(2, '0')).join('');
function setMode(s: Session, mode = s.mode) {
  selectDocxMode(s, mode);
  s.applyingMode = true;
  // The server may already have committed the save. Keep both the request
  // and the corresponding editor contents unchanged until retry or reopen.
  const frozen = s.busy || !!s.pending;
  s.frame.inert = frozen;
  try { if (s.editor) applyDocxReviewDisplay(s.editor, s, frozen); }
  finally { s.applyingMode = false; }
  s.frame.dataset.mode = s.mode;
  s.frame.dataset.markup = String(s.markup);
}
function dispose(s: Session) { s.citing?.abort(); s.dead = true; s.stopReview?.(); s.stopMode?.(); s.editor?.destroy(); s.editor = undefined; s.frame.remove(); sessions.delete(s.key); }
function download(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mime }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function createSession(client: BrowserClient, projectId: string, path: string, principalId?: string): Session {
  const key = JSON.stringify([projectId, principalId ?? '', path]);
  const frame = document.createElement('div'); frame.className = 'rho-docx-frame'; frame.translate = false;
  const toolbar = document.createElement('div'); toolbar.className = 'rho-docx-native-toolbar';
  const scroller = document.createElement('div'); scroller.className = 'rho-docx-scroll';
  const canvas = document.createElement('div'); canvas.className = 'rho-docx-canvas'; scroller.append(canvas); frame.append(toolbar, scroller);
  const s: Session = { key, frame, toolbar, canvas, client, projectId, path, principalId, digest: '', ready: false, busy: false, dirty: false, conflict: false, ...createDocxReviewState(), error: '', message: '', history: [], listeners: new Set(), touched: Date.now(), dead: false, suppressUpdates: 0, applyingMode: false };
  sessions.set(key, s); return s;
}
function translations() {
  return { en: { 'toolbar.documentEditingMode': 'Direct edit (untracked)', 'toolbar.documentSuggestingMode': 'Track changes (automatic)' }, 'zh-CN': {
    'toolbar.toolbarAriaLabel':'格式工具栏','toolbar.bold':'加粗','toolbar.italic':'斜体','toolbar.underline':'下划线','toolbar.strikethrough':'删除线','toolbar.fontFamily':'字体','toolbar.fontSize':'字号','toolbar.highlight':'高亮颜色','toolbar.color':'文字颜色','toolbar.search':'查找','toolbar.link':'链接','toolbar.image':'插入图片','toolbar.table':'插入表格','toolbar.undo':'撤销','toolbar.redo':'重做','toolbar.trackChanges':'修订','toolbar.trackChangesAccept':'接受所选修订','toolbar.trackChangesReject':'拒绝所选修订','toolbar.trackChangesOriginal':'显示原始版本','toolbar.trackChangesFinal':'显示最终版本','toolbar.documentEditingMode':'直接编辑（不留痕）','toolbar.documentSuggestingMode':'修订（自动留痕）','toolbar.documentViewingMode':'预览','toolbar.formattingMarks':'显示或隐藏格式标记','toolbar.zoom':'缩放','toolbar.measurementUnit':'度量单位',
    'contextMenu.acceptChange':'接受修订','contextMenu.rejectChange':'拒绝修订','contextMenu.comment':'批注','contextMenu.cut':'剪切','contextMenu.copy':'复制','contextMenu.undo':'撤销','contextMenu.redo':'重做','search.findPlaceholder':'查找','search.replacePlaceholder':'替换','search.noResultsLabel':'无匹配结果',
    'loading.title':'正在打开文档','loading.openingMessage':'正在读取文档…','loading.preparingMessage':'正在准备页面…','loading.almostReadyMessage':'即将完成…','loading.failureTitle':'文档打开失败','loading.failureDefault':'打开文档时出错。','comments.addComment':'批注','comments.addReply':'回复','comments.cancel':'取消','comments.update':'更新','comments.retry':'重试','comments.showMore':'展开','comments.showLess':'收起','comments.inputPlaceholder':'添加批注','comments.acceptChange':'接受修订','comments.rejectChange':'拒绝修订'
  } };
}
async function openSession(s: Session, initial = false) {
  s.error = ''; s.message = ''; notify(s);
  const current = await s.client.docxRead(s.projectId, s.path);
  if (s.dead) return;
  if (!s.editor || initial) {
    s.editor?.destroy(); s.canvas.replaceChildren();
    let resolveReady!: () => void, rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    s.editor = new SuperDoc({
      selector: s.canvas,
      document: new File([current.bytes.slice().buffer], s.path.split('/').at(-1)!, { type: mime }),
      documentMode: s.mode, viewing: { trackedChanges: s.markup ? 'markup' : 'final', comments: true }, trackChanges: { enabled: true }, allowSelectionInViewMode: true, locale: isChinese() ? 'zh-CN' : 'en',
      telemetry: { enabled: false }, user: { name: 'Rho' }, translations: translations(),
      ui: { toolbar: { container: s.toolbar, responsiveTo: 'container' }, search: true },
      onReady: ({ superdoc }) => {
        if (s.dead) return;
        s.editor = superdoc; s.stopReview?.(); s.stopMode?.();
        s.stopReview = superdoc.ui.trackChanges.observe(review => { s.review = review; notify(s); });
        s.stopMode = superdoc.ui.document.observe(state => {
          if (s.dead || !s.ready || s.busy || s.pending || s.applyingMode || !state.mode || state.mode === s.mode) return;
          // The native toolbar and Rho controls own the same mode, not two toggles.
          setMode(s, state.mode); notify(s);
        });
        resolveReady();
      },
      onEditorUpdate: () => { if (!s.dead && s.ready && s.suppressUpdates === 0 && !s.busy) { s.dirty = true; s.message = ''; notify(s); } },
      onException: error => { if (!s.dead) { s.error = detail(error); notify(s); rejectReady(error); } },
      onContentError: error => { if (!s.dead) { s.error = detail(error); notify(s); rejectReady(error); } },
    });
    let timeout = 0;
    try {
      await Promise.race([ready, new Promise<never>((_, reject) => { timeout = window.setTimeout(() => reject(new Error(label('Opening the DOCX timed out.', '打开 DOCX 超时。'))), 60000); })]);
    } finally { window.clearTimeout(timeout); }
  } else {
    s.suppressUpdates++;
    try {
      const result = await s.editor.replaceDocument(new File([current.bytes.slice().buffer], s.path.split('/').at(-1)!, { type: mime }));
      if (!result.ok) throw new Error(label('The DOCX could not be reopened.', 'DOCX 重新打开失败。'));
    } finally { s.suppressUpdates--; }
  }
  s.digest = current.status.digest; s.conflict = false; s.dirty = false; s.pending = undefined; s.error = ''; s.ready = true;
  setMode(s); notify(s); void refreshHistory(s);
}
async function refreshHistory(s: Session) {
  try { s.history = (await s.client.docxHistory(s.projectId, s.path)).versions; notify(s); }
  catch (error) { if (!s.dead) { s.error = detail(error); notify(s); } }
}
async function save(s: Session) {
  if (!s.editor || !s.ready || s.busy || !s.dirty && !s.pending) return;
  s.busy = true; s.error = ''; s.message = ''; setMode(s); notify(s);
  try {
    let pending = s.pending;
    if (!pending) {
      const blob = await s.editor.export(docxReviewExport);
      if (!blob) throw new Error(label('SuperDoc did not export the edited document.', 'SuperDoc 未能导出修改后的文档。'));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength > 64 * 1024 * 1024) throw new Error(label('The edited DOCX exceeds 64 MiB.', '编辑后的 DOCX 超过 64 MiB。'));
      pending = { bytes, expectedDigest: s.digest, contentDigest: await sha(bytes), changeId: 'docx-' + crypto.randomUUID() };
      s.pending = pending;
    }
    const result: DocxSaveResult = await s.client.docxSave({ projectId: s.projectId, path: s.path, expectedDigest: pending.expectedDigest, contentDigest: pending.contentDigest, changeId: pending.changeId, bytes: pending.bytes });
    s.digest = result.digest; s.pending = undefined; s.dirty = false; s.conflict = false; s.message = label('Saved. Previous version retained.', '已保存，旧版本已保留。');
    await refreshHistory(s);
  } catch (error) {
    s.error = detail(error); s.conflict = (error as any)?.error?.kind === 'stale' || (error as any)?.error?.kind === 'conflict';
  } finally { s.busy = false; setMode(s); notify(s); }
}
async function reload(s: Session) {
  if ((s.dirty || s.pending) && !confirm(label('Discard unsaved edits and reopen the current file from disk?', '放弃未保存的修改并从磁盘重新打开当前文件？'))) return;
  s.busy = true; setMode(s); notify(s);
  try { await openSession(s); s.message = label('Reopened the current file from disk.', '已从磁盘重新打开当前文件。'); }
  catch (error) { s.error = detail(error); }
  finally { s.busy = false; setMode(s); notify(s); }
}
async function restoreVersion(s: Session, version: DocxVersionRef) {
  if (!s.editor || s.busy || s.pending) return;
  const date = new Date(version.createdAt).toLocaleString();
  if (!confirm(label('Load the ' + date + ' version as a draft? Saving will replace the current file and retain it first.', '载入 ' + date + ' 的版本作为草稿？保存前会先保留当前文件。'))) return;
  s.busy = true; setMode(s); notify(s);
  try {
    const [old, current] = await Promise.all([s.client.docxHistoryRead(s.projectId, s.path, version.version), s.client.docxStatus(s.projectId, s.path)]);
    s.suppressUpdates++;
    const loaded = await s.editor.replaceDocument(new File([old.bytes.slice().buffer], s.path.split('/').at(-1)!, { type: mime }));
    if (!loaded.ok) throw new Error(label('The retained DOCX version could not be loaded.', '无法载入所选历史版本。'));
    s.digest = current.digest; s.dirty = true; s.pending = undefined; s.conflict = false; s.message = label('Historical version loaded as an unsaved draft.', '历史版本已载入为未保存草稿。');
  } catch (error) { s.error = detail(error); }
  finally { s.suppressUpdates = Math.max(0, s.suppressUpdates - 1); s.busy = false; setMode(s); notify(s); }
}
async function decide(s: Session, item: TrackChangesItem, action: 'accept' | 'reject') {
  if (!s.editor || !s.ready || s.busy || s.pending) return;
  s.busy = true; s.applyingMode = true; notify(s);
  try {
    s.editor.setDocumentMode('editing');
    const result = action === 'accept' ? await s.editor.ui.trackChanges.acceptAsync(item.id) : await s.editor.ui.trackChanges.rejectAsync(item.id);
    if (result === false || typeof result === 'object' && result !== null && 'ok' in result && !result.ok) throw new Error(label('The revision could not be applied.', '修订处理失败，请重试。'));
    s.dirty = true;
  } finally {
    // Reviewing one change must not silently turn off recording future edits.
    s.applyingMode = false; s.busy = false; setMode(s); notify(s);
  }
}
async function citationFields(s: Session) {
  if (!s.editor?.activeEditor?.doc) return;
  const fields = await s.editor.activeEditor.doc.fields.list({ limit: 1001 });
  s.citationFields = fields.items.filter(f => /^\s*ADDIN\s+ZOTERO_ITEM\s/.test(f.instruction)).map(f => ({ id: f.address.fieldId ?? '', text: f.resolvedText }));
  notify(s);
}
async function cite(s: Session, command: 'addEditCitation' | 'addEditBibliography' | 'refresh' | 'setDocPrefs', selectedField?: string) {
  if (!s.ready || !s.editor?.activeEditor?.doc || s.busy || s.mode === 'viewing' || s.pending) return;
  const previousDirty = s.dirty;
  s.busy = true; s.error = ''; s.message = label('Complete the citation or style dialog in Zotero. Keep this view open.', '请在 Zotero 中完成文献或格式选择，并保持此窗口打开。');
  s.citing = new AbortController(); notify(s);
  let adapter: ZoteroDocxAdapter | undefined, completed = false;
  try {
    const cursor = await s.editor.activeEditor.doc.selection.current();
    // Public field/history mutations require an editable engine. Lock only human
    // input while Zotero runs; viewing mode would reject every native callback.
    s.canvas.inert = true; s.toolbar.inert = true;
    s.editor.setDocumentMode('editing');
    adapter = new ZoteroDocxAdapter(s.editor, cursor, selectedField); await adapter.begin();
    await runZoteroDocx(s.client, s.projectId, s.path, adapter, command, s.citing.signal);
    s.dirty = previousDirty || adapter.mutations > 0; completed = true;
    s.message = label('Zotero citations updated in the current draft. Save to write the DOCX.', 'Zotero 引用已更新到当前草稿，请保存 DOCX。');
  } catch (error) {
    try { await adapter?.finish(false); } catch (rollback) { s.dirty = true; s.error = detail(rollback); }
    s.error ||= detail(error); s.message = '';
    if (!s.error.includes('rollback')) s.dirty = previousDirty;
  } finally {
    s.canvas.inert = false; s.toolbar.inert = false;
    s.citing = undefined; s.busy = false; setMode(s); notify(s);
    if (completed) await citationFields(s);
  }
}
function revisionLabel(type: string) {
  return ({ insertion: label('Insertion', '新增'), deletion: label('Deletion', '删除'), replacement: label('Replacement', '替换'), formatting: label('Formatting', '格式修改') } as Record<string, string>)[type] ?? type;
}
function RevisionPanel({ session: s, run }: { session: Session; run: (action: () => Promise<unknown>) => void }) {
  const changes = s.review?.items ?? [];
  return <aside className="rho-docx-revisions" aria-label={label('Tracked changes', '修订留痕')}>
    <header><strong>{label('Tracked changes', '修订记录')}</strong><span>{s.review?.total ?? changes.length}</span></header>
    <div className="rho-docx-review-status" role="status">
      <span>{s.mode === 'suggesting' ? label('Automatic tracking on — new edits are recorded even when markup is hidden', '自动留痕已开启：新修改会记录修订，隐藏留痕仍继续记录') : s.mode === 'editing' ? label('Direct editing — new edits are not tracked', '普通编辑：新修改不记录留痕') : label('Read-only preview', '只读预览')}</span>
      <span>{s.markup ? label('Markup shown: ', '留痕已显示：') : label('Final text shown; revisions retained', '当前显示终稿；修订记录仍保留')}{s.markup && <><ins>{label('insertions', '新增下划线')}</ins> · <del>{label('deletions', '删除线')}</del></>}</span>
    </div>
    {!changes.length ? <p>{s.review?.status === 'pending' ? label('Loading revisions…', '正在读取修订…') : label('No tracked changes yet. Track changes is on by default for new edits in this editor. Earlier direct or external edits are not recorded retroactively.', '此文档暂无修订记录。在本编辑器内新修改默认自动留痕；此前直接编辑或外部修改不会补记。')}</p>
      : <ol>{changes.map(item => {
        const text = item.excerpt || item.insertedText || item.deletedText || item.formattingDeltaSummary || item.listLabel || item.subtype || item.type;
        return <li key={item.id} className={item.id === s.review?.activeId ? 'active' : ''}>
          <button className="rho-docx-revision-target" onClick={() => run(async () => { await s.editor?.ui.trackChanges.scrollTo(item.id); })}>
            <span>{revisionLabel(item.type)}</span><small>{item.author || label('Unknown author', '未知作者')}{item.date ? ' · ' + new Date(item.date).toLocaleString() : ''}</small>{item.deletedText && <p className="rho-docx-deleted">{label('Deleted: ', '删除：')}<del>{item.deletedText}</del></p>}{item.insertedText && <p className="rho-docx-inserted">{label('Inserted: ', '新增：')}<ins>{item.insertedText}</ins></p>}{!item.deletedText && !item.insertedText && <p>{text}</p>}
          </button>
          <div><button disabled={s.busy || !!s.pending} onClick={() => run(() => decide(s, item, 'accept'))}>{label('Accept', '接受')}</button><button disabled={s.busy || !!s.pending} onClick={() => run(() => decide(s, item, 'reject'))}>{label('Reject', '拒绝')}</button></div>
        </li>;
      })}</ol>}
  </aside>;
}
function keyHash(value: string) { let hash = 2166136261; for (let i=0;i<value.length;i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619); return (hash >>> 0).toString(36); }
export function DocxEditor({ client, projectId, path, principalId }: { client: BrowserClient; projectId: string; path: string; principalId?: string }) {
  const [session, setSession] = useState<Session>(), [problem, setProblem] = useState(''), [showHistory, setShowHistory] = useState(false), [showRevisions, setShowRevisions] = useState(false), [showCitations, setShowCitations] = useState(false), [selectedVersion, setSelectedVersion] = useState(''), [, render] = useState(0);
  const cleanup = useRef<(() => void) | null>(null);
  const citationToggle = useRef<HTMLButtonElement>(null), citationPanel = useRef<HTMLElement>(null);
  const key = useMemo(() => JSON.stringify([projectId, principalId ?? '', path]), [projectId, principalId, path]);
  useEffect(() => {
    let live = true, active: Session | undefined;
    void (async () => {
      try {
        active = sessions.get(key);
        if (!active) {
          if (sessions.size >= maxSessions) {
            const oldest = [...sessions.values()].filter(item => !item.listeners.size && !item.busy && !item.opening && !item.dirty && !item.pending).sort((a,b) => a.touched-b.touched)[0];
            if (!oldest) throw new Error(label('Eight DOCX files have unsaved work. Save one or download its draft before opening another.', '已有 8 个 DOCX 文件含未保存修改，请先保存或下载草稿。'));
            dispose(oldest);
          }
          active = createSession(client, projectId, path, principalId);
        } else active.client = client;
        if (!active.ready) {
          const opening = active.opening ?? (active.opening = openSession(active, true));
          try { await opening; }
          finally { if (active.opening === opening) active.opening = undefined; }
        }
        if (!live || !active) return;
        const s = active, listener = () => render(n => n + 1);
        s.listeners.add(listener); setSession(s); setProblem('');
        const host = document.getElementById('rho-docx-host-' + keyHash(key));
        if (host && !host.contains(s.frame)) host.append(s.frame);
        const timer = window.setInterval(() => {
          if (s.busy) return;
          const observed = s.digest;
          void s.client.docxStatus(s.projectId, s.path).then(status => {
            // A lost acknowledgement may leave our exact save on disk.
            if (s.dead || s.busy || observed !== s.digest || status.digest === s.digest || status.digest === s.pending?.contentDigest) return;
            s.conflict = true; s.message = ''; notify(s);
          }).catch(error => { if (!s.dead) { s.error = detail(error); notify(s); } });
        }, 4000);
        cleanup.current = () => { s.listeners.delete(listener); window.clearInterval(timer); s.frame.remove(); };
      } catch (error) {
        if (active && !active.ready && sessions.get(key) === active) dispose(active);
        if (live) setProblem(detail(error));
      }
    })();
    return () => { live = false; cleanup.current?.(); cleanup.current = null; };
  }, [client, key, projectId, path, principalId]);
  const run = (action: () => Promise<unknown>) => void action().catch(error => { if (session) { session.error = detail(error); notify(session); } });
  const s = session?.key === key ? session : undefined, name = path.split('/').at(-1) ?? path;
  const frozen = !s?.ready || s.busy || !!s.pending;
  const message = s?.message, citing = s?.citing;
  useEffect(() => {
    if (!s || !message || citing) return;
    const timer = window.setTimeout(() => {
      if (!s.dead && !s.citing && s.message === message) { s.message = ''; notify(s); }
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [s, message, citing]);
  useEffect(() => {
    if (!showCitations || !s) return;
    const panel = citationPanel.current, toggle = citationToggle.current;
    if (!panel || !toggle) return;
    // Mouse activation keeps SuperDoc's selection. Keyboard activation enters the tools.
    if (document.activeElement === toggle) panel.querySelector<HTMLElement>('button:enabled, summary')?.focus();
    const dismiss = () => setShowCitations(false);
    const outside = (event: Event) => {
      if (!event.composedPath().includes(panel) && !event.composedPath().includes(toggle)) dismiss();
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImeComposing(event)) {
        event.preventDefault(); event.stopPropagation();
        if (panel.contains(document.activeElement)) toggle.focus({ preventScroll: true });
        dismiss();
      } else if (s.canvas.contains(event.target as Node) && event.key !== 'Tab') dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', keyDown, true);
    s.canvas.addEventListener('beforeinput', dismiss, true);
    s.frame.addEventListener('wheel', dismiss, { passive: true, capture: true });
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', keyDown, true);
      s.canvas.removeEventListener('beforeinput', dismiss, true);
      s.frame.removeEventListener('wheel', dismiss, true);
    };
  }, [s, showCitations]);
  const startCitation = (command: Parameters<typeof cite>[1], fieldId?: string) => {
    setShowCitations(false);
    if (s) run(() => cite(s, command, fieldId));
  };
  return <div className="rho-docx" data-docx-state={s?.conflict ? 'conflict' : s?.error || problem ? 'error' : s?.ready ? 'ready' : 'loading'}>
    <div className="rho-docx-controls">
      <div className="rho-docx-modes" role="group" aria-label={label('Document mode', '文档模式')}>
        <button aria-pressed={s?.mode === 'viewing'} disabled={frozen} onClick={() => s && (setMode(s, 'viewing'), notify(s))}>{label('Preview', '预览')}</button>
        <button aria-pressed={s?.mode === 'editing'} disabled={frozen} onClick={() => s && (setMode(s, 'editing'), notify(s))}>{label('Direct edit (untracked)', '直接编辑（不留痕）')}</button>
        <button aria-pressed={s?.mode === 'suggesting'} disabled={frozen} onClick={() => s && (setMode(s, 'suggesting'), notify(s))}>{label('Track changes (automatic)', '修订（自动留痕）')}</button>
      </div>
      <button aria-pressed={!!s?.markup} disabled={frozen} onClick={() => s && (s.markup = !s.markup, setMode(s), notify(s))}>{s?.markup ? label('Hide changes', '隐藏留痕') : label('Show changes', '显示留痕')}{(s?.review?.total ?? 0) ? ' (' + s!.review!.total + ')' : ''}</button>
      <button aria-pressed={showRevisions} onClick={() => setShowRevisions(value => !value)}>{showRevisions ? label('Hide review list', '隐藏修订列表') : label('Review list', '修订列表')}</button>
      <button ref={citationToggle} aria-expanded={showCitations} aria-controls={showCitations ? 'rho-docx-citations-' + keyHash(key) : undefined} disabled={!s?.ready || s.busy} onMouseDown={event => event.preventDefault()} onClick={() => { setShowCitations(!showCitations); if (s && !showCitations) run(() => citationFields(s)); }}>Zotero {label('Citations', '文献引用')}</button>
      <button className="rho-docx-save" disabled={!s?.ready || s.busy || s.conflict || !s.dirty && !s.pending} onClick={() => s && void save(s)}>{s?.citing ? label('Zotero…', 'Zotero 处理中…') : s?.busy ? label('Saving…', '保存中…') : s?.pending ? label('Retry save', '重试保存') : label('Save', '保存')}</button>
      <button disabled={!s?.ready || s.busy} onClick={() => s && run(async () => { if (s.pending) download(s.pending.bytes, name); else { const blob = await s.editor!.export(docxReviewExport); if (!blob) throw new Error('SuperDoc did not export the document.'); download(new Uint8Array(await blob.arrayBuffer()), name); } })}>{label('Download copy', '下载副本')}</button>
      <button disabled={!s || s.busy} onClick={() => s && void reload(s)}>{label('Reopen', '重新打开')}</button>
      <button aria-expanded={showHistory} disabled={!s?.ready} onClick={() => { setShowHistory(value => !value); if (s) void refreshHistory(s); }}>{label('History', '历史版本')} {s?.history.length ? '(' + s.history.length + ')' : ''}</button>
      {s?.dirty && <span className="rho-docx-dirty" role="status">{label('Unsaved edits', '有未保存修改')}</span>}
    </div>
    {(problem || s?.error || s?.pending) && <p className="rho-docx-alert" role="alert">{problem || s?.error}{s?.pending && <span> {label('Editing paused until save completes or you reopen the file.', '编辑已暂停，请完成保存或重新打开文件。')} {label('The same save is retained for retry.', '当前保存请求已保留，可重试。')}</span>}</p>}
    {s?.conflict && <p className="rho-docx-alert" role="alert">{label('This file changed on disk. Your edited bytes are retained; download a copy or reopen the latest file.', '磁盘文件已变更。编辑内容仍保留；请下载副本或重新打开最新版。')}</p>}
    {showHistory && s && <section className="rho-docx-history" aria-label={label('DOCX history', 'DOCX 历史版本')}>
      <strong>{label('Retained versions', '已保留版本')}</strong>
      {!s.history.length ? <span>{label('No saved history yet. The first save creates a retained version.', '暂无历史版本；首次保存时将先保留当前文件。')}</span> : <>
        <select aria-label={label('Historical version', '历史版本')} value={selectedVersion} onChange={event => setSelectedVersion(event.target.value)}><option value="">{label('Choose a version', '选择版本')}</option>{s.history.map(version => <option key={version.version} value={version.version}>{new Date(version.createdAt).toLocaleString()} · {formatBytes(version.bytes)} · {version.version.slice(0,10)}</option>)}</select>
        <button disabled={!selectedVersion || frozen} onClick={() => { const version = s.history.find(item => item.version === selectedVersion); if (version) void restoreVersion(s, version); }}>{label('Load as draft', '载入为草稿')}</button>
      </>}
    </section>}
    <div className="rho-docx-main">
      {showCitations && s && <section ref={citationPanel} id={'rho-docx-citations-' + keyHash(key)} className="rho-docx-citations" aria-label={label('Zotero citations', 'Zotero 文献引用')}>
        <div className="rho-docx-citation-actions">
          <strong>Zotero</strong>
          {([['addEditCitation', 'Add / edit citation', '添加 / 编辑引用'], ['addEditBibliography', 'Bibliography', '参考文献列表'], ['refresh', 'Refresh citations', '刷新引用'], ['setDocPrefs', 'Citation style', '引用格式']] as const).map(([command, en, cn]) => <button key={command} disabled={frozen || s.mode === 'viewing'} onMouseDown={event => event.preventDefault()} onClick={() => startCitation(command)}>{label(en, cn)}</button>)}
          <details>
            <summary>{uiText('Instructions')}</summary>
            <p>{label('Open Zotero desktop on this machine. Place the cursor in the document body, then add a citation. Uses Zotero’s native chooser and CSL styles; no MCP plugin required. Generated fields update directly; ordinary typing still follows the selected track-changes mode. Rho uses Zotero’s loopback HTTP port 23119 by default; set RHO_ZOTERO_HTTP_PORT when Zotero is configured for another local port.', '请在本机打开 Zotero 桌面端，将光标放在正文中后添加引用。使用 Zotero 原生选文献窗口及 CSL 格式，无需 MCP 插件。自动生成的引用域直接更新，普通正文输入仍遵循所选修订模式。Rho 默认使用 Zotero 本地回环 HTTP 端口 23119；如果 Zotero 使用其他端口，请将 RHO_ZOTERO_HTTP_PORT 设置为同一端口。')}</p>
            <p>{label('In-text citation styles are supported. Footnotes, cross-paragraph imported fields and exact bibliography paragraph layout are not supported. Rho preserves structured fields and preferences in DOCX; Word/Zotero round-trip interoperability is not certified.', '支持正文内引用格式；暂未接入脚注引用、跨段导入域及参考文献精确段落排版。结构化引用与设置保存在 DOCX 中，尚未认证 Word/Zotero 往返兼容性。')}</p>
          </details>
        </div>
        {!!s.citationFields?.length && <ul>{s.citationFields.map(field => <li key={field.id}><button disabled={frozen || s.mode === 'viewing'} onMouseDown={event => event.preventDefault()} onClick={() => startCitation('addEditCitation', field.id)}>{label('Edit citation: ', '编辑引用：')}{field.text || '(Zotero)'}</button></li>)}</ul>}
      </section>}
      <div id={'rho-docx-host-' + keyHash(key)} className="rho-docx-host" aria-busy={!s?.ready} />
      {showRevisions && s && <RevisionPanel session={s} run={run} />}
      {message && <div className="rho-docx-message" role="status">
        {message}
        {citing && <button onClick={() => citing.abort()}>{label('Cancel Zotero operation', '取消 Zotero 操作')}</button>}
      </div>}
    </div>
    {!s?.ready && !problem && <div className="rho-docx-loading" role="status">{label('Opening DOCX…', '正在打开 DOCX…')}</div>}
  </div>;
}
