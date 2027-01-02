import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Conversation, Disk, FileChange } from '../conversation-types.js';
import { disk } from '../conversation-files.js';
import { privateEvidencePath } from '../evidence-capture.js';
import { isIgnoredProjectPath } from '../project-ignore.js';

export const CHECKPOINT_DIR = path.join('.rho', 'cache', 'turn-checkpoints');
export const MAX_CHECKPOINT_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_CHECKPOINT_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_CHECKPOINT_FILES = 4000;

export interface TurnCheckpointEntry {
  sha256: string;
  bytes: number;
}

export interface TurnCheckpointManifest {
  format: 1;
  conversationId: string;
  turnId: string;
  capturedAt: string;
  partial: boolean;
  files: Record<string, TurnCheckpointEntry>;
  skippedLarge: string[];
}

export interface RevertSkippedFile {
  path: string;
  reason: 'no-checkpoint' | 'missing-blob' | 'file-too-large' | 'unsafe-path' | 'io-error';
}

export interface TurnRevertFilePlan {
  toRestore: string[];
  toDelete: string[];
  skipped: RevertSkippedFile[];
  hasCheckpoint: boolean;
  manifest: TurnCheckpointManifest | null;
}

export interface TurnRevertFileResult {
  restored: string[];
  deleted: string[];
  skipped: RevertSkippedFile[];
  hasCheckpoint: boolean;
}

interface StatHashEntry {
  modified: number;
  bytes: number;
  sha256: string;
}

// Per-project in-memory hash cache keyed by project root so consecutive turns only re-hash
// files whose mtime/size actually changed. Bounded to 32 projects to prevent unbounded growth.
const projectHashCache = new Map<string, Map<string, StatHashEntry>>();

function getHashCache(projectRoot: string): Map<string, StatHashEntry> {
  let cache = projectHashCache.get(projectRoot);
  if (cache) {
    projectHashCache.delete(projectRoot);
    projectHashCache.set(projectRoot, cache);
    return cache;
  }
  cache = new Map();
  projectHashCache.set(projectRoot, cache);
  if (projectHashCache.size > 32) {
    const oldest = projectHashCache.keys().next().value;
    if (oldest !== undefined) projectHashCache.delete(oldest);
  }
  return cache;
}

function safeToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
}

function checkpointRoot(projectRoot: string): string {
  return path.join(projectRoot, CHECKPOINT_DIR);
}

function blobPath(projectRoot: string, sha256: string): string {
  return path.join(checkpointRoot(projectRoot), 'blobs', sha256);
}

function manifestPath(projectRoot: string, conversationId: string, turnId: string): string {
  return path.join(
    checkpointRoot(projectRoot),
    'manifests',
    `${safeToken(conversationId)}__${safeToken(turnId)}.json`,
  );
}

export function isSafeProjectRelativePath(relPath: string): boolean {
  if (!relPath || typeof relPath !== 'string') return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (path.isAbsolute(relPath)) return false;
  if (relPath.startsWith('@')) return false;
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes(':')) return false;
  }
  if (isIgnoredProjectPath(relPath)) return false;
  return true;
}

async function isInsideRealRoot(realRoot: string, candidatePath: string): Promise<boolean> {
  try {
    const resolved = await fs.realpath(candidatePath);
    const rel = path.relative(realRoot, resolved);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  } catch {
    return false;
  }
}

async function ensureSafeParentDir(realRoot: string, relPath: string): Promise<string | null> {
  const parts = relPath.split('/');
  let current = realRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]!);
    const stat = await fs.lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!stat) {
      await fs.mkdir(current).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return null;
    }
    if (!(await isInsideRealRoot(realRoot, current))) return null;
  }
  return current;
}

async function writeAtomicFile(dest: string, data: Buffer | string): Promise<void> {
  const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`;
  await fs.writeFile(tmp, data);
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function sha256OfFile(absPath: string): Promise<{ sha256: string; data: Buffer } | null> {
  try {
    const data = await fs.readFile(absPath);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return { sha256, data };
  } catch {
    return null;
  }
}

async function ensureBlobStored(projectRoot: string, sha256: string, data: Buffer): Promise<void> {
  const dest = blobPath(projectRoot, sha256);
  const exists = await fs.stat(dest).then(() => true, () => false);
  if (exists) return;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await writeAtomicFile(dest, data).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST') return;
    // Another concurrent writer may have won the rename on Windows.
    const nowExists = await fs.stat(dest).then(() => true, () => false);
    if (!nowExists) throw err;
  });
}

/**
 * Capture a deduplicated pre-turn checkpoint of non-ignored project files right before
 * an Agent turn begins executing. Uses an in-memory mtime/size hash cache so subsequent
 * turns only hash and store newly modified files.
 */
export async function captureTurnCheckpoint(
  projectRoot: string,
  conversationId: string,
  turnId: string,
  beforeDisk: Disk,
  limits: {
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxFiles?: number;
  } = {},
): Promise<TurnCheckpointManifest> {
  const maxFileBytes = limits.maxFileBytes ?? MAX_CHECKPOINT_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_CHECKPOINT_TOTAL_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_CHECKPOINT_FILES;

  const files: Record<string, TurnCheckpointEntry> = {};
  const skippedLarge: string[] = [];
  let partial = beforeDisk.partial;
  let storedCount = 0;
  let storedBytes = 0;

  const cache = getHashCache(projectRoot);
  const realRoot = await fs.realpath(projectRoot).catch(() => projectRoot);

  const entries = [...beforeDisk.files.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [rel, meta] of entries) {
    if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) continue;
    if (meta.bytes > maxFileBytes) {
      skippedLarge.push(rel);
      continue;
    }
    if (storedCount >= maxFiles || storedBytes + meta.bytes > maxTotalBytes) {
      partial = true;
      continue;
    }
    const abs = path.join(realRoot, ...rel.split('/'));
    const cached = cache.get(rel);
    if (cached && cached.modified === meta.modified && cached.bytes === meta.bytes) {
      const blobPresent = await fs.stat(blobPath(projectRoot, cached.sha256)).then(() => true, () => false);
      if (blobPresent) {
        files[rel] = { sha256: cached.sha256, bytes: cached.bytes };
        storedCount++;
        storedBytes += cached.bytes;
        continue;
      }
    }
    const stat = await fs.lstat(abs).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.size > maxFileBytes) {
      skippedLarge.push(rel);
      continue;
    }
    const read = await sha256OfFile(abs);
    if (!read) continue;
    await ensureBlobStored(projectRoot, read.sha256, read.data);
    cache.set(rel, { modified: stat.mtimeMs, bytes: read.data.byteLength, sha256: read.sha256 });
    files[rel] = { sha256: read.sha256, bytes: read.data.byteLength };
    storedCount++;
    storedBytes += read.data.byteLength;
  }

  const manifest: TurnCheckpointManifest = {
    format: 1,
    conversationId,
    turnId,
    capturedAt: new Date().toISOString(),
    partial,
    files,
    skippedLarge,
  };
  const dest = manifestPath(projectRoot, conversationId, turnId);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await writeAtomicFile(dest, JSON.stringify(manifest, null, 2));
  return manifest;
}

export async function readTurnCheckpointManifest(
  projectRoot: string,
  conversationId: string,
  turnId: string,
): Promise<TurnCheckpointManifest | null> {
  try {
    const raw = await fs.readFile(manifestPath(projectRoot, conversationId, turnId), 'utf8');
    const parsed = JSON.parse(raw) as Partial<TurnCheckpointManifest>;
    if (parsed?.format !== 1 || typeof parsed.files !== 'object' || !parsed.files) return null;
    return {
      format: 1,
      conversationId: String(parsed.conversationId ?? conversationId),
      turnId: String(parsed.turnId ?? turnId),
      capturedAt: String(parsed.capturedAt ?? ''),
      partial: Boolean(parsed.partial),
      files: parsed.files as Record<string, TurnCheckpointEntry>,
      skippedLarge: Array.isArray(parsed.skippedLarge) ? parsed.skippedLarge.map(String) : [],
    };
  } catch {
    return null;
  }
}

export async function hasTurnCheckpoint(
  projectRoot: string,
  conversationId: string,
  turnId: string,
): Promise<boolean> {
  return fs.stat(manifestPath(projectRoot, conversationId, turnId)).then(() => true, () => false);
}

export async function pruneTurnCheckpoints(
  projectRoot: string,
  conversationId: string,
  removedTurnIds: readonly string[],
): Promise<void> {
  for (const turnId of removedTurnIds) {
    await fs.unlink(manifestPath(projectRoot, conversationId, turnId)).catch(() => {});
  }
}

function collectEarliestTurnChanges(conversation: Conversation, turnIndex: number): Map<string, FileChange['change']> {
  const earliest = new Map<string, FileChange['change']>();
  for (const turn of conversation.turns.slice(turnIndex)) {
    for (const item of turn.files?.changed ?? []) {
      if (!earliest.has(item.path)) earliest.set(item.path, item.change);
    }
  }
  return earliest;
}

/**
 * Compute the exact file restore/delete plan for reverting `conversation` back to `turnIndex`
 * (undoing `conversation.turns[turnIndex .. end]`). Pure read-only — never mutates disk.
 */
export async function planTurnRevertFiles(
  projectRoot: string,
  conversation: Conversation,
  turnIndex: number,
  maxComparedFiles: number,
): Promise<TurnRevertFilePlan> {
  const targetTurn = conversation.turns[turnIndex];
  if (!targetTurn) {
    return { toRestore: [], toDelete: [], skipped: [], hasCheckpoint: false, manifest: null };
  }
  const manifest = await readTurnCheckpointManifest(projectRoot, conversation.id, targetTurn.id);
  const currentDisk = await disk(projectRoot, maxComparedFiles);
  const earliestChanges = collectEarliestTurnChanges(conversation, turnIndex);
  const realRoot = await fs.realpath(projectRoot).catch(() => projectRoot);

  const toRestore: string[] = [];
  const toDelete: string[] = [];
  const skipped: RevertSkippedFile[] = [];

  if (manifest) {
    const skippedLargeSet = new Set(manifest.skippedLarge);

    // 1. Check files that existed at pre-turn checkpoint: restore any that are missing or modified.
    for (const [rel, entry] of Object.entries(manifest.files)) {
      if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) {
        skipped.push({ path: rel, reason: 'unsafe-path' });
        continue;
      }
      const abs = path.join(realRoot, ...rel.split('/'));
      const curMeta = currentDisk.files.get(rel);
      let needsRestore = false;
      if (!curMeta) {
        const stat = await fs.lstat(abs).catch(() => null);
        if (!stat) needsRestore = true;
        else if (stat.isSymbolicLink() || !stat.isFile()) {
          skipped.push({ path: rel, reason: 'unsafe-path' });
          continue;
        } else if (stat.size !== entry.bytes) {
          needsRestore = true;
        } else {
          const cur = await sha256OfFile(abs);
          needsRestore = !cur || cur.sha256 !== entry.sha256;
        }
      } else if (curMeta.bytes !== entry.bytes) {
        needsRestore = true;
      } else {
        const cur = await sha256OfFile(abs);
        needsRestore = !cur || cur.sha256 !== entry.sha256;
      }

      if (needsRestore) {
        const blobOk = await fs.stat(blobPath(projectRoot, entry.sha256)).then(() => true, () => false);
        if (blobOk) toRestore.push(rel);
        else skipped.push({ path: rel, reason: 'missing-blob' });
      }
    }

    // 2. Identify files newly created since the pre-turn checkpoint.
    if (!manifest.partial && !currentDisk.partial) {
      for (const rel of currentDisk.files.keys()) {
        if (rel in manifest.files) continue;
        if (skippedLargeSet.has(rel)) continue;
        if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) continue;
        toDelete.push(rel);
      }
    } else {
      // Partial scan safety: only delete files explicitly recorded as 'added' by reverted turns.
      for (const [rel, change] of earliestChanges) {
        if (change !== 'added') continue;
        if (rel in manifest.files || skippedLargeSet.has(rel)) continue;
        if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) continue;
        const abs = path.join(realRoot, ...rel.split('/'));
        const stat = await fs.lstat(abs).catch(() => null);
        if (stat && stat.isFile() && !stat.isSymbolicLink()) toDelete.push(rel);
      }
    }

    // 3. Report any large files that changed during the reverted turns honestly.
    for (const rel of manifest.skippedLarge) {
      if (earliestChanges.has(rel)) {
        skipped.push({ path: rel, reason: 'file-too-large' });
      }
    }
  } else {
    // Legacy turn without a pre-turn checkpoint manifest: we can still safely remove newly
    // added files recorded in turn diffs, while honestly reporting modified/removed files.
    for (const [rel, change] of earliestChanges) {
      if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) continue;
      if (change === 'added') {
        const abs = path.join(realRoot, ...rel.split('/'));
        const stat = await fs.lstat(abs).catch(() => null);
        if (stat && stat.isFile() && !stat.isSymbolicLink()) toDelete.push(rel);
      } else {
        skipped.push({ path: rel, reason: 'no-checkpoint' });
      }
    }
  }

  toRestore.sort((a, b) => a.localeCompare(b));
  toDelete.sort((a, b) => a.localeCompare(b));
  skipped.sort((a, b) => a.path.localeCompare(b.path));
  return { toRestore, toDelete, skipped, hasCheckpoint: manifest !== null, manifest };
}

async function pruneEmptyParents(realRoot: string, fileAbsPath: string): Promise<void> {
  let dir = path.dirname(fileAbsPath);
  while (dir !== realRoot) {
    const rel = path.relative(realRoot, dir);
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) break;
    const entries = await fs.readdir(dir).catch(() => null);
    if (!entries || entries.length > 0) break;
    const removed = await fs.rmdir(dir).then(() => true, () => false);
    if (!removed) break;
    dir = path.dirname(dir);
  }
}

/**
 * Restore project workspace files back to the exact pre-turn state captured before `turnIndex`.
 */
export async function applyTurnRevertFiles(
  projectRoot: string,
  conversation: Conversation,
  turnIndex: number,
  maxComparedFiles: number,
): Promise<TurnRevertFileResult> {
  const plan = await planTurnRevertFiles(projectRoot, conversation, turnIndex, maxComparedFiles);
  const realRoot = await fs.realpath(projectRoot).catch(() => projectRoot);
  const cache = getHashCache(projectRoot);

  const restored: string[] = [];
  const deleted: string[] = [];
  const skipped: RevertSkippedFile[] = [...plan.skipped];

  // 1. Restore modified or deleted files from content-addressed checkpoint blobs.
  if (plan.manifest) {
    for (const rel of plan.toRestore) {
      const entry = plan.manifest.files[rel];
      if (!entry) continue;
      if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) {
        skipped.push({ path: rel, reason: 'unsafe-path' });
        continue;
      }
      try {
        const blobData = await fs.readFile(blobPath(projectRoot, entry.sha256));
        const parentDir = await ensureSafeParentDir(realRoot, rel);
        if (!parentDir) {
          skipped.push({ path: rel, reason: 'unsafe-path' });
          continue;
        }
        const abs = path.join(realRoot, ...rel.split('/'));
        const existing = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null;
          throw err;
        });
        if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
          skipped.push({ path: rel, reason: 'unsafe-path' });
          continue;
        }
        await writeAtomicFile(abs, blobData);
        const stat = await fs.stat(abs).catch(() => null);
        if (stat) cache.set(rel, { modified: stat.mtimeMs, bytes: blobData.byteLength, sha256: entry.sha256 });
        restored.push(rel);
      } catch {
        skipped.push({ path: rel, reason: 'io-error' });
      }
    }
  }

  // 2. Delete files newly created since the checkpoint, then prune empty directories they created.
  for (const rel of plan.toDelete) {
    if (!isSafeProjectRelativePath(rel) || privateEvidencePath(rel)) {
      skipped.push({ path: rel, reason: 'unsafe-path' });
      continue;
    }
    try {
      const abs = path.join(realRoot, ...rel.split('/'));
      const stat = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isFile()) {
        skipped.push({ path: rel, reason: 'unsafe-path' });
        continue;
      }
      if (!(await isInsideRealRoot(realRoot, path.dirname(abs)))) {
        skipped.push({ path: rel, reason: 'unsafe-path' });
        continue;
      }
      await fs.unlink(abs);
      cache.delete(rel);
      await pruneEmptyParents(realRoot, abs);
      deleted.push(rel);
    } catch {
      skipped.push({ path: rel, reason: 'io-error' });
    }
  }

  return {
    restored,
    deleted,
    skipped,
    hasCheckpoint: plan.hasCheckpoint,
  };
}
