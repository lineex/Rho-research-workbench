import type { SuperDoc } from 'superdoc/url';
import type { BrowserClient } from '../src/browser.js';

type Doc = NonNullable<NonNullable<SuperDoc['activeEditor']>['doc']>;
type FieldAddress = { kind: 'field'; blockId: string; occurrenceIndex: number; nestingDepth: number; fieldId?: string; storyId?: string };
type Field = { id: string; address: FieldAddress; code: string; text: string };
const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const storageNamespace = 'urn:rho:zotero-document:1';
const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const local = (node: Node, name: string) => node.nodeType === 1 && (node as Element).namespaceURI === ns && (node as Element).localName === name;
const required = (result: any) => { if (result?.success === false || result?.outcome === 'rejected') throw new Error(result.failure?.message ?? result.message ?? 'The document engine rejected the citation change.'); return result; };
const toCode = (s: string) => s.replace(/^\s*ADDIN\s+ZOTERO_/, '').trim();
const fromCode = (s: string) => /^ITEM\s+CSL_CITATION\s|^BIBL\s|^TEMP$/.test(s) ? ' ADDIN ZOTERO_' + s + ' ' : (() => { throw new Error('Unexpected Zotero field code.'); })();
const isZotero = (s: string) => /^\s*ADDIN\s+ZOTERO_(ITEM\s+CSL_CITATION\s|BIBL\s|TEMP\s*$)/.test(s);
const point = (blockId: string, offset: number) => ({ kind: 'text' as const, blockId, offset });
const range = (blockId: string, start: number, end: number) => ({ kind: 'selection' as const, start: point(blockId, start), end: point(blockId, end) });

/** Visible offsets around simple/complex fields, without counting deleted text or instructions. */
export function fieldSpans(xml: string) {
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  if (parsed.querySelector('parsererror')) throw new Error('The field paragraph contains invalid OOXML.');
  const spans: { start: number; end: number; nested: boolean; tracked: boolean }[] = [], stack: number[] = [];
  let offset = 0;
  function walk(node: Node, deleted = false, tracked = false) {
    deleted ||= local(node, 'del') || local(node, 'moveFrom'); tracked ||= deleted || local(node, 'ins') || local(node, 'moveTo');
    if (tracked) for (const index of stack) spans[index].tracked = true;
    if (local(node, 'fldSimple')) { const i = spans.length; spans.push({ start: offset, end: offset, nested: stack.length > 0, tracked }); stack.push(i); for (const child of node.childNodes) walk(child, deleted, tracked); stack.pop(); spans[i].end = offset; return; }
    if (local(node, 'fldChar')) {
      const type = (node as Element).getAttributeNS(ns, 'fldCharType');
      if (type === 'begin') { stack.push(spans.length); spans.push({ start: offset, end: -1, nested: stack.length > 1, tracked }); }
      if (type === 'end') { const i = stack.pop(); if (i === undefined) throw new Error('Incomplete Zotero field.'); spans[i].end = offset; }
    }
    if (!deleted && local(node, 't')) offset += node.textContent?.length ?? 0;
    if (!deleted && ['tab', 'br', 'cr', 'drawing', 'footnoteReference', 'endnoteReference'].some(name => local(node, name))) offset++;
    for (const child of node.childNodes) walk(child, deleted, tracked);
  }
  walk(parsed.documentElement);
  if (stack.length || spans.some(s => s.end < 0)) throw new Error('A citation spans multiple paragraphs or has incomplete field markers.');
  return spans;
}

/** Parse only supported citation typography; never mount Zotero-supplied HTML. */
export function citationText(html: string) {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const runs: { start: number; end: number; inline: Record<string, unknown> }[] = [];
  let text = '';
  function walk(node: Node, inline: Record<string, unknown> = {}) {
    if (node.nodeType === 3) { const start = text.length; text += node.textContent ?? ''; if (Object.keys(inline).length) runs.push({ start, end: text.length, inline }); return; }
    if (node.nodeType !== 1) return;
    const e = node as HTMLElement, tag = e.tagName.toLowerCase();
    if (['script', 'style', 'iframe', 'object', 'img'].includes(tag)) return;
    if (tag === 'br') { text += '\n'; return; }
    const block = ['p', 'div', 'li'].includes(tag);
    if (block && text && !text.endsWith('\n')) text += '\n';
    const next = { ...inline };
    if (tag === 'b' || tag === 'strong' || e.style.fontWeight === 'bold') next.bold = true;
    if (tag === 'i' || tag === 'em' || e.style.fontStyle === 'italic') next.italic = true;
    if (tag === 'sup' || e.style.verticalAlign === 'super') next.vertAlign = 'superscript';
    if (tag === 'sub' || e.style.verticalAlign === 'sub') next.vertAlign = 'subscript';
    if (tag === 'u') next.underline = true;
    for (const child of e.childNodes) walk(child, next);
  }
  for (const child of parsed.body.childNodes) walk(child);
  if (text.length > 500_000) throw new Error('Citation output exceeds 500,000 characters.');
  return { text, runs };
}

export class ZoteroDocxAdapter {
  readonly doc: Doc;
  docId = crypto.randomUUID();
  private data = '';
  private part?: { partName: string };
  private group?: { groupId: string };
  private fields = new Map<string, Field>();
  private serial = 0;
  private dataDirty = false;
  mutations = 0;
  constructor(private editor: SuperDoc, private cursor: any, private selectedField?: string) {
    if (!editor.activeEditor?.doc) throw new Error('The DOCX editor is not ready.');
    this.doc = editor.activeEditor.doc;
  }
  async begin() {
    const parts = await this.doc.customXml.parts.list({ rootNamespace: storageNamespace });
    if (parts.total > 1) throw new Error('This DOCX contains conflicting Rho Zotero document data.');
    if (parts.items[0]) {
      this.part = { partName: parts.items[0].partName };
      const part = await this.doc.customXml.parts.get({ target: this.part });
      if (!part) throw new Error('Zotero document data is missing.');
      const xml = new DOMParser().parseFromString(part.content, 'application/xml');
      const id = xml.documentElement.getAttribute('id');
      if (xml.querySelector('parsererror') || !id || !/^[\da-f-]{36}$/i.test(id)) throw new Error('Invalid Rho Zotero document data.');
      this.docId = id as typeof this.docId; this.data = xml.documentElement.textContent ?? '';
    }
    await this.list();
    // Preflight every managed field before opening a native dialog or making changes.
    for (const field of this.fields.values()) await this.location(field);
    this.group = await this.doc.history.beginGroup();
  }
  private async mutate<T>(promise: Promise<T> | T) { const result = required(await promise); this.mutations++; return result; }
  async finish(success: boolean) {
    if (!this.group) return;
    try {
      if (success && (this.mutations || this.dataDirty)) await this.persist();
    } catch (error) { success = false; throw error; }
    finally {
      const group = this.group; this.group = undefined; await this.doc.history.endGroup(group);
      if (!success && this.mutations) {
        const undone = await this.doc.history.undo();
        if (undone.noop || ['rejected', 'partial'].includes(undone.status ?? '')) throw new Error('Citation rollback was incomplete. The unsaved document is retained; download a draft before reopening.');
      }
    }
  }
  private async persist() {
    const content = `<rhoZotero xmlns="${storageNamespace}" id="${this.docId}">${xmlEscape(this.data)}</rhoZotero>`;
    if (this.part) await this.mutate(this.doc.customXml.parts.patch({ target: this.part, content }));
    else { const result = await this.mutate(this.doc.customXml.parts.create({ content })); this.part = { partName: result.partName }; }
  }
  async list() {
    const all = await this.doc.fields.list({ limit: 1001 });
    if (all.total > 1000) throw new Error('Zotero integration supports at most 1,000 fields per DOCX.');
    const fields: Field[] = [];
    for (const item of all.items) {
      if (!isZotero(item.instruction)) continue;
      if (item.nested || item.address.nestingDepth || item.address.storyId && item.address.storyId !== 'main:/word/document.xml') throw new Error('Nested and non-body Zotero fields are not supported in this editor.');
      let field = [...this.fields.values()].find(f => f.address.fieldId === item.address.fieldId);
      if (!field) { field = { id: 'rho-field-' + this.serial++, address: item.address, code: toCode(item.instruction), text: item.resolvedText }; this.fields.set(field.id, field); }
      field.address = item.address; field.code = toCode(item.instruction); field.text = item.resolvedText; fields.push(field);
    }
    const current = new Set(fields.map(f => f.id)); for (const id of this.fields.keys()) if (!current.has(id)) this.fields.delete(id);
    return fields;
  }
  private async location(field: Field) {
    const node = { kind: 'block' as const, nodeType: 'paragraph' as const, nodeId: field.address.blockId };
    const capture = await this.doc.selection.extractOoxml({ at: { kind: 'selection', start: { kind: 'nodeEdge', node, edge: 'before' }, end: { kind: 'nodeEdge', node, edge: 'after' } } });
    const span = fieldSpans(capture.fragment.xml)[field.address.occurrenceIndex];
    if (!span || span.nested || span.tracked) throw new Error('A Zotero field is nested, incomplete or inside a pending revision. Resolve that field revision before editing its citation.');
    return { ...span, blockId: field.address.blockId };
  }
  private json(field: Field) { return { id: field.id, code: field.code, text: field.text, noteIndex: 0, adjacent: false }; }
  private field(id: unknown) { const f = this.fields.get(String(id)); if (!f) throw new Error('The Zotero citation no longer exists.'); return f; }
  private async update(field: Field, code: string, text: string, html?: string) {
    const instruction = fromCode(code); // validate before destructive steps
    const at = await this.location(field);
    await this.mutate(this.doc.fields.remove({ target: field.address, mode: 'raw' }, { changeMode: 'direct' }));
    const result = await this.mutate(this.doc.fields.insert({ at: { kind: 'text', segments: [{ blockId: at.blockId, range: { start: at.start, end: at.start } }] }, instruction, mode: 'raw', updatePolicy: 'preserveCached', cachedResultText: text }, { changeMode: 'direct' }));
    field.address = result.field; field.code = code; field.text = text;
    if (html) for (const run of citationText(html).runs) if (run.end > run.start) await this.mutate(this.doc.format.apply({ target: range(at.blockId, at.start + run.start, at.start + run.end), inline: run.inline }, { changeMode: 'direct' }));
    // Other fields retain session-stable handles but their ordinal addresses may have shifted.
    await this.list();
  }
  async call(request: { command: string; arguments: unknown[] }) {
    const args = [...request.arguments];
    if (request.command.startsWith('Document.') || request.command.startsWith('Field.')) {
      if (args.shift() !== this.docId) throw new Error('Zotero requested a different document.');
    }
    switch (request.command) {
      case 'Application.getActiveDocument': return { documentID: this.docId, outputFormat: 'html', supportedNotes: [], supportsImportExport: false, supportsTextInsertion: false, supportsCitationMerging: false, processorName: 'Rho DOCX' };
      case 'Document.getDocumentData': return this.data;
      case 'Document.setDocumentData': if (typeof args[0] !== 'string' || args[0].length > 500_000) throw new Error('Invalid Zotero document preferences.'); this.data = args[0]; this.dataDirty = true; return null;
      case 'Document.canInsertField': return !!this.cursor?.target && this.cursor.empty;
      case 'Document.cursorInField': {
        for (const field of await this.list()) {
          if (this.selectedField && field.address.fieldId === this.selectedField) return this.json(field);
          if (this.selectedField) continue;
          const at = await this.location(field), segment = this.cursor?.target?.segments?.[0];
          if (segment?.blockId === at.blockId && segment.range.start >= at.start && segment.range.start <= at.end) return this.json(field);
        } return null;
      }
      case 'Document.getFields': return (await this.list()).map(f => this.json(f));
      case 'Document.insertField': {
        if (Number(args[1]) !== 0) throw new Error('Footnote citation styles are not supported in Rho DOCX. Select an in-text style.');
        if (!this.cursor?.target || !this.cursor.empty || this.cursor.target.story && this.cursor.target.story.storyType !== 'body') throw new Error('Place a collapsed cursor in the document body before inserting a citation.');
        const result = await this.mutate(this.doc.fields.insert({ at: this.cursor.target, mode: 'raw', instruction: fromCode('TEMP'), updatePolicy: 'preserveCached', cachedResultText: '{Citation}' }, { changeMode: 'direct' }));
        const field: Field = { id: 'rho-field-' + this.serial++, address: result.field, code: 'TEMP', text: '{Citation}' }; this.fields.set(field.id, field); return this.json(field);
      }
      case 'Document.convert': if ((args[2] as number[]).some(type => type !== 0)) throw new Error('Conversion to footnote citations is not supported.'); return null;
      case 'Document.setBibliographyStyle': return null; // cached bibliography retains line breaks and inline typography, not paragraph geometry
      case 'Document.cleanup': case 'Document.activate': return null;
      case 'Document.displayAlert': {
        const message = citationText(String(args[0])).text, buttons = Number(args[2]);
        if (buttons === 0) { window.alert(message); return 1; }
        if (buttons === 3) { const value = window.prompt(message + '\n2 = Yes / 是, 1 = No / 否, 0 = Cancel / 取消', '0'); return value === '2' ? 2 : value === '1' ? 1 : 0; }
        return window.confirm(message) ? 1 : 0;
      }
      case 'Field.setCode': { const f = this.field(args[0]); await this.update(f, String(args[1]), f.text); return null; }
      case 'Field.setText': { const f = this.field(args[0]); const html = String(args[1]); await this.update(f, f.code, citationText(html).text, html); return null; }
      case 'Field.select': await this.editor.navigateTo({ kind: 'block', nodeId: this.field(args[0]).address.blockId }); return null;
      case 'Field.delete': { const f = this.field(args[0]); await this.mutate(this.doc.fields.remove({ target: f.address, mode: 'raw' }, { changeMode: 'direct' })); this.fields.delete(f.id); await this.list(); return null; }
      case 'Field.removeCode': throw new Error('Unlinking citations is intentionally not exposed by the Rho citation toolbar.');
      default: throw new Error('Unsupported Zotero document command: ' + request.command);
    }
  }
}

export async function runZoteroDocx(client: BrowserClient, projectId: string, path: string, adapter: ZoteroDocxAdapter,
  command: 'addEditCitation' | 'addEditBibliography' | 'refresh' | 'setDocPrefs', signal: AbortSignal) {
  const id = crypto.randomUUID(); const base = { projectId, path, id };
  let failure: unknown, completed = false, lastSequence = 0, cachedReply: unknown;
  try {
    let state = await client.zoteroDocument('start', { ...base, command, docId: adapter.docId });
    const deadline = Date.now() + 15 * 60_000;
    while (!state.done) {
      if (signal.aborted || Date.now() > deadline) { await client.zoteroDocument('cancel', base); throw new Error('Zotero operation cancelled. Close any remaining Zotero citation dialog.'); }
      if (state.request && state.sequence > lastSequence) {
        lastSequence = state.sequence;
        try { cachedReply = failure ? { error: 'Alert', message: 'The Rho document operation failed.', stack: '' } : await adapter.call(state.request); }
        catch (error) { failure = error; cachedReply = { error: 'Alert', message: error instanceof Error ? error.message : String(error), stack: '' }; }
        // Cleanup/alerts must still be acknowledged after an adapter failure.
        if (failure && ['Document.displayAlert', 'Document.activate', 'Document.cleanup'].includes(state.request.command)) cachedReply = state.request.command === 'Document.displayAlert' ? 0 : null;
        state = await client.zoteroDocument('respond', { ...base, sequence: lastSequence, value: cachedReply ?? null });
      } else { await new Promise(resolve => setTimeout(resolve, 400)); state = await client.zoteroDocument('poll', base); }
    }
    if (state.error) throw new Error(state.error);
    if (state.cancelled) throw new Error('Zotero operation cancelled.');
    if (failure) throw failure;
    completed = true;
  } finally {
    if (!completed) await client.zoteroDocument('cancel', base).catch(() => undefined);
    await adapter.finish(completed);
  }
}
