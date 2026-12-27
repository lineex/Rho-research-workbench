import * as fs from 'node:fs/promises';
import path from 'node:path';
import { atomicBytes, atomicJson, confined, digest, Fault, now, readJson, requireThat, stateDirectory } from '@rho-workspace/plugin-contracts';
import { inflateRawSync } from 'node:zlib';
import type { Project } from './state.js';

export const docxLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 256 * 1024 * 1024,
  maxXmlBytes: 32 * 1024 * 1024,
  maxEntries: 4096,
  maxHistory: 32,
};

export interface DocxVersionRef { id: string; version: string; bytes: number; createdAt: string }
export interface DocxStatus { path: string; digest: string; bytes: number; modifiedAt: string }
export interface DocxSaveResult { path: string; digest: string; bytes: number; previous: DocxVersionRef; savedAt: string; idempotent?: boolean }
interface DocxReceipt {
  state: 'pending' | 'saved';
  request: { path: string; expectedDigest: string; contentDigest: string; bytes: number; changeId: string; author: string };
  result: DocxSaveResult;
}
interface ResolvedDocx { file: string; relative: string; stat: import('node:fs').Stats }

function validDigest(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

function safePath(reported: unknown) {
  const normalized = String(reported ?? '').replace(/\\/g, '/').trim();
  requireThat(normalized.length > 0 && normalized.length <= 1024 && !normalized.startsWith('/') && !/[:\u0000]/.test(normalized), 'scope', 'Choose a project-relative DOCX path.');
  const parts = normalized.split('/');
  requireThat(parts.every(part => part && !['.', '..', '.rho', '.git'].includes(part.toLowerCase())), 'scope', 'Choose an ordinary DOCX file inside the project or an attached source folder.');
  requireThat(/\.docx$/i.test(normalized), 'invalid', 'SuperDoc opens DOCX files only.');
  return { normalized };
}

async function resolve(project: Project, reported: unknown): Promise<ResolvedDocx> {
  const { normalized } = safePath(reported);
  const alias = /^@([^/]+)\/(.+)$/.exec(normalized);
  const source = alias ? project.sources?.find(item => item.id === alias[1]) : undefined;
  requireThat(!alias || source, 'scope', 'That source folder is not attached to this project.');
  const root = source?.root ?? project.root;
  requireThat(await fs.realpath(root) === root, 'scope', 'This folder changed location. Select its current location first.');
  const relative = alias ? alias[2]! : normalized;
  const file = await confined(root, relative);
  const stat = await fs.lstat(file);
  requireThat(stat.isFile() && !stat.isSymbolicLink(), 'invalid', 'Select a DOCX file, not a folder or link.');
  requireThat(stat.size <= docxLimits.maxArchiveBytes, 'limit', 'The DOCX file exceeds the 64 MiB file limit.', { limit: 'maxArchiveBytes', maximum: docxLimits.maxArchiveBytes });
  requireThat(await fs.realpath(file) === file, 'scope', 'Symbolic links are not supported for DOCX editing.');
  const canonical = source ? '@' + source.id + '/' + path.relative(root, file).split(path.sep).join('/') : path.relative(root, file).split(path.sep).join('/');
  requireThat(canonical === normalized, 'invalid', 'Use the canonical project-relative DOCX path.');
  return { file, relative: canonical, stat };
}

interface ArchivePart { name: string; start: number; packed: number; unpacked: number; method: number; crc: number }
function crc32(data: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function archiveParts(bytes: Uint8Array): ArchivePart[] {
  requireThat(bytes.length >= 22 && bytes.length <= docxLimits.maxArchiveBytes, 'limit', 'The DOCX file must be between 1 byte and 64 MiB.', { limit: 'maxArchiveBytes', maximum: docxLimits.maxArchiveBytes });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), invalid = (): never => { throw new Fault('invalid', 'The file is not a readable DOCX package.'); };
  let end = bytes.length - 22, first = Math.max(0, end - 65535);
  while (end >= first && !(view.getUint32(end, true) === 0x06054b50 && end + 22 + view.getUint16(end + 20, true) === bytes.length)) end--;
  if (end < first || view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) return invalid();
  const count = view.getUint16(end + 10, true), centralSize = view.getUint32(end + 12, true), centralStart = view.getUint32(end + 16, true);
  if (count !== view.getUint16(end + 8, true) || count === 65535 || centralStart + centralSize !== end) return invalid();
  requireThat(count <= docxLimits.maxEntries, 'limit', 'The DOCX package has too many entries.', { limit: 'maxEntries', maximum: docxLimits.maxEntries });
  let offset = centralStart, expanded = 0;
  const parts: ArchivePart[] = [], names = new Set<string>(), occupied: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return invalid();
    const flags = view.getUint16(offset + 8, true), method = view.getUint16(offset + 10, true), crc = view.getUint32(offset + 16, true);
    const packed = view.getUint32(offset + 20, true), unpacked = view.getUint32(offset + 24, true), nameLength = view.getUint16(offset + 28, true);
    const next = offset + 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true), local = view.getUint32(offset + 42, true);
    if (next > end || flags & (1 | 0x40) || flags & ~0x080e || ![0, 8].includes(method) || unpacked === 0xffffffff || local + 30 > centralStart || view.getUint32(local, true) !== 0x04034b50) return invalid();
    let name: string;
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset + 46, offset + 46 + nameLength)); } catch { return invalid(); }
    const normalizedName = name.toLowerCase();
    if (names.has(normalizedName) || name.split('/').includes('..') || name.includes('\\') || name.startsWith('/')) return invalid();
    names.add(normalizedName);
    const localNameLength = view.getUint16(local + 26, true), content = local + 30 + localNameLength + view.getUint16(local + 28, true);
    if (content + packed > centralStart || localNameLength !== nameLength || view.getUint16(local + 8, true) !== method || view.getUint16(local + 6, true) !== flags) return invalid();
    for (let j = 0; j < nameLength; j++) if (bytes[local + 30 + j] !== bytes[offset + 46 + j]) return invalid();
    if (method === 0 && packed !== unpacked) return invalid();
    if (!(flags & 8) && (view.getUint32(local + 14, true) !== crc || view.getUint32(local + 18, true) !== packed || view.getUint32(local + 22, true) !== unpacked)) return invalid();
    if (occupied.some(part => local < part.end && content + packed > part.start)) return invalid();
    occupied.push({ start: local, end: content + packed });
    expanded += unpacked;
    requireThat(expanded <= docxLimits.maxExpandedBytes, 'limit', 'The DOCX package expands beyond the configured limit.', { limit: 'maxExpandedBytes', maximum: docxLimits.maxExpandedBytes });
    if (/\.(xml|rels)$/i.test(name)) requireThat(unpacked <= docxLimits.maxXmlBytes, 'limit', 'A DOCX XML part exceeds the configured limit.', { limit: 'maxXmlBytes', maximum: docxLimits.maxXmlBytes, part: name });
    parts.push({ name, start: content, packed, unpacked, method, crc }); offset = next;
  }
  if (offset !== end || !['[content_types].xml', '_rels/.rels', 'word/document.xml'].every(name => names.has(name))) return invalid();
  return parts;
}
function assertArchive(bytes: Uint8Array) {
  const parts = archiveParts(bytes);
  for (const part of parts) {
    let expanded: Uint8Array;
    try {
      const packed = Buffer.from(bytes.subarray(part.start, part.start + part.packed));
      expanded = part.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, part.unpacked) });
    } catch { requireThat(false, 'invalid', 'A DOCX package entry could not be decompressed.'); }
    requireThat(expanded!.byteLength === part.unpacked && crc32(expanded!) === part.crc, 'invalid', 'A DOCX package entry has an invalid size or checksum.');
  }
}
export class DocxState {
  // `.rho/rho` is Rho's storage-format marker after SQLite migration, so DOCX
  // history must live beside (not under) that marker.
  private async stateRoot(project: Project) { return stateDirectory(project.root, '.rho/docx'); }
  private async paths(project: Project, relative: string) {
    const root = await this.stateRoot(project), key = digest(relative), directory = path.join(root, key);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    return { directory, history: path.join(directory, 'history.json'), receipts: path.join(directory, 'receipts'), versions: path.join(directory, 'versions') };
  }
  private async history(project: Project, relative: string): Promise<DocxVersionRef[]> {
    const paths = await this.paths(project, relative);
    return readJson<DocxVersionRef[]>(paths.history, []).then(value => Array.isArray(value) ? value : []);
  }
  async status(project: Project, reported: unknown): Promise<DocxStatus> {
    const resolved = await resolve(project, reported), bytes = new Uint8Array(await fs.readFile(resolved.file));
    return { path: resolved.relative, digest: digest(bytes), bytes: bytes.byteLength, modifiedAt: resolved.stat.mtime.toISOString() };
  }
  async read(project: Project, reported: unknown): Promise<{ status: DocxStatus; bytes: Uint8Array }> {
    const resolved = await resolve(project, reported), bytes = new Uint8Array(await fs.readFile(resolved.file));
    assertArchive(bytes);
    return { status: { path: resolved.relative, digest: digest(bytes), bytes: bytes.byteLength, modifiedAt: (await fs.stat(resolved.file)).mtime.toISOString() }, bytes };
  }
  async versions(project: Project, reported: unknown): Promise<{ path: string; versions: DocxVersionRef[] }> {
    const resolved = await resolve(project, reported);
    return { path: resolved.relative, versions: await this.history(project, resolved.relative) };
  }
  async readVersion(project: Project, reported: unknown, version: unknown): Promise<{ path: string; version: DocxVersionRef; bytes: Uint8Array }> {
    const resolved = await resolve(project, reported);
    requireThat(validDigest(version), 'invalid', 'A DOCX history version must be a SHA-256 digest.');
    const versions = await this.history(project, resolved.relative), entry = versions.find(item => item.version === version);
    requireThat(entry, 'not_found', 'That DOCX history version is no longer retained.');
    const paths = await this.paths(project, resolved.relative);
    const bytes = new Uint8Array(await fs.readFile(path.join(paths.versions, entry.version + '.docx')).catch(() => { throw new Error('DOCX history content is missing.'); }));
    assertArchive(bytes);
    requireThat(digest(bytes) === entry.version, 'storage', 'The retained DOCX history version failed its digest check.');
    return { path: resolved.relative, version: entry, bytes };
  }
  async save(project: Project, input: { path: string; expectedDigest: string; contentDigest: string; bytes: Uint8Array; changeId: string }, author: string): Promise<DocxSaveResult> {
    const resolved = await resolve(project, input.path);
    requireThat(validDigest(input.expectedDigest) && validDigest(input.contentDigest), 'invalid', 'DOCX saves require SHA-256 expectedDigest and contentDigest.');
    requireThat(typeof input.changeId === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(input.changeId), 'invalid', 'DOCX changeId is malformed.');
    requireThat(input.bytes.byteLength <= docxLimits.maxArchiveBytes, 'limit', 'The edited DOCX exceeds the 64 MiB file limit.', { limit: 'maxArchiveBytes', maximum: docxLimits.maxArchiveBytes });
    requireThat(digest(input.bytes) === input.contentDigest, 'condition', 'DOCX contentDigest differs from the uploaded bytes.');
    assertArchive(input.bytes);
    const paths = await this.paths(project, resolved.relative);
    await fs.mkdir(paths.receipts, { recursive: true, mode: 0o700 });
    await fs.mkdir(paths.versions, { recursive: true, mode: 0o700 });
    const receiptFile = path.join(paths.receipts, digest(author + ':' + input.changeId) + '.json');
    const existing = await readJson<DocxReceipt | null>(receiptFile, null);
    const request = { path: resolved.relative, expectedDigest: input.expectedDigest, contentDigest: input.contentDigest, bytes: input.bytes.byteLength, changeId: input.changeId, author };
    if (existing) {
      requireThat(JSON.stringify(existing.request) === JSON.stringify(request), 'condition', 'This DOCX changeId belongs to a different save request.');
      if (existing.state === 'saved') return { ...existing.result, idempotent: true };
    }
    const current = new Uint8Array(await fs.readFile(resolved.file)), currentDigest = digest(current);
    if (existing?.state === 'pending' && currentDigest === input.contentDigest) {
      existing.state = 'saved'; await atomicJson(receiptFile, existing); return { ...existing.result, idempotent: true };
    }
    requireThat(currentDigest === input.expectedDigest, 'stale', 'The DOCX changed on disk. Reopen it before saving these edits.', { path: resolved.relative, expectedDigest: input.expectedDigest, currentDigest });
    const previous: DocxVersionRef = { id: currentDigest, version: currentDigest, bytes: current.byteLength, createdAt: now() };
    let history = await this.history(project, resolved.relative);
    if (!history.some(item => item.version === currentDigest)) {
      await atomicBytes(path.join(paths.versions, currentDigest + '.docx'), current);
      history = [previous, ...history].slice(0, docxLimits.maxHistory);
      const keep = new Set(history.map(item => item.version));
      for (const item of await fs.readdir(paths.versions)) if (/^[a-f0-9]{64}\.docx$/.test(item) && !keep.has(item.slice(0, -5))) await fs.unlink(path.join(paths.versions, item)).catch(() => {});
      await atomicJson(paths.history, history);
    } else previous.createdAt = history.find(item => item.version === currentDigest)!.createdAt;
    const result: DocxSaveResult = { path: resolved.relative, digest: input.contentDigest, bytes: input.bytes.byteLength, previous, savedAt: now() };
    await atomicJson(receiptFile, { state: 'pending', request, result } satisfies DocxReceipt);
    const temporary = path.join(path.dirname(resolved.file), '.rho-docx-' + digest(author + ':' + input.changeId) + '-' + crypto.randomUUID() + '.tmp');
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(temporary, 'wx', resolved.stat.mode & 0o777);
      await handle.writeFile(input.bytes); await handle.sync(); await handle.close(); handle = undefined;
      const beforeRename = new Uint8Array(await fs.readFile(resolved.file)), beforeDigest = digest(beforeRename);
      requireThat(beforeDigest === input.expectedDigest, 'stale', 'The DOCX changed during save. The edited bytes remain available for retry.', { path: resolved.relative, expectedDigest: input.expectedDigest, currentDigest: beforeDigest });
      await fs.rename(temporary, resolved.file);
    } finally {
      if (handle) await handle.close();
      await fs.unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
    }
    await atomicJson(receiptFile, { state: 'saved', request, result } satisfies DocxReceipt);
    return result;
  }
}
