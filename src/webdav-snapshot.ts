import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { confined, requireThat } from '@rho-workspace/plugin-contracts';
import { nodeSqlite } from './sqlite.js';
import type { Project, State } from './state.js';
import { chunkSize, type Remote } from './webdav-remote.js';

interface Entry { name: string; size: number; chunks: string[]; modified?: number }
interface Manifest { format: 1; dirs: string[]; entries: Entry[]; blockTags?: Record<string, string> }
const maxEntries = 250_000;
const badPath = 'The snapshot contains an invalid or non-portable path.';
const inside = (root: string, dir: string) => {
  const rel = path.relative(root, dir);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
export const managed = (state: State, p: Project) => inside(state.root, p.root) ||
  (p.workspace === true && inside(path.join(state.directory, 'workspaces'), p.root));
function portable(name: string) {
  requireThat(typeof name === 'string' && name.split('/').every(s => s && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(s) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)), 'scope', badPath);
}
const excluded = /^(?:\.git|\.rho-app|\.venv|node_modules|__pycache__|\.pytest_cache|\.Rproj\.user|\.DS_Store|Thumbs\.db|desktop\.ini|~\$.*|service\.lock.*|.*\.(?:sqlite\.open|pid|sock|tmp)|.*-(?:wal|shm|journal))$/i;
const credentials = /^(?:\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.Renviron|\.git-credentials|\.envrc|\.pgpass|_netrc|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa)|\.?(?:auth|credentials?|tokens?|secrets?|oauth_creds)\.json)$/i;
const rhoCredentials = /^(?:connection\.json|principals\.json|agent-[a-f0-9]{64}\.json|webdav\.(?:json|dpapi))$/i;
// Kernel leases carry authentication material for a running process. Keep the
// saved notebook, plots and checkpoints, not the ability to attach to it.
const transient = /(?:^|\/)\.rho\/(?:cache|scratch|runtime|hosts|locks|plugins\/kernel\/(?:remote-)?leases|db\/backup-tmp-[^/]+)(?:\/|$)/i;
// Match local-mcp.ts / local-agents.ts configuration paths, not entire agent
// folders: project skills and ordinary research settings are portable.
const mcpSettings = /^(?:\.?mcp(?:_config)?|\.claude|claude_desktop_config|opencode)\.jsonc?$/i;
const agentSettings = /(?:^|\/)(?:\.codex\/config\.toml|\.(?:claude|gemini|workbuddy)\/settings(?:\.local)?\.json|\.cursor\/cli-config\.json|\.config\/opencode\/config\.json|\.dsh\/profiles\/[^/]+\/cordis\.patch\.ya?ml)$/i;
function localOnly(relative: string) {
  // A sync can race an atomic MCP settings write. Apply this policy on restore
  // too, since an older snapshot may predate an exclusion.
  const original = relative.replace(/(?:\.rho-tmp-\d+-[a-f0-9]+|\.bak|\.backup|~)$/i, '');
  return transient.test(original) || agentSettings.test(original) ||
    original.split('/').some(name => excluded.test(name) || credentials.test(name) || rhoCredentials.test(name) || mcpSettings.test(name));
}
// Project wrapper names are generated from the project label, not project
// entries (for instance, a study named ".env.research" is not a dotenv file).
const localInSnapshot = (name: string) => localOnly(name.replace(/^projects\/[^/]+-[a-f0-9]{8}(?:\/|$)/i, ''));
const restored = /^\.?Rho-WebDAV-(?:restore|partial)-/i;

// Snapshots are per file, not one global research transaction. A live SQLite
// database must be copied through the SQLite backup API, including committed WAL.
async function sqliteCopy(file: string, target: string) {
  const { DatabaseSync, backup } = nodeSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try { await backup(db, target); } finally { db.close(); }
  const copy = new DatabaseSync(target, { readOnly: true });
  try { requireThat(copy.prepare('PRAGMA quick_check').get()?.quick_check === 'ok', 'storage', 'SQLite snapshot verification failed.'); }
  finally { copy.close(); }
}

// Produce a reference for manual reinstallation, not a runnable registry or a
// transaction log. Never serialize a source URL, manifest, caller, payload or
// delegation, even when the plugin has since been removed from this machine.
async function pluginRecovery(directory: string, projects: Set<string>, signal: AbortSignal) {
  let skipped = 0;
  async function read(relative: string, maxBytes: number) {
    signal.throwIfAborted();
    const file = await confined(directory, relative, true);
    const stat = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) { skipped++; return; }
    const text = await fs.readFile(file, { encoding: 'utf8', signal });
    try { return JSON.parse(text); } catch { skipped++; }
  }
  const identifier = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(s);
  const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  const installed = [];
  const registry = await read('plugins/installed.json', 8 * 1024 * 1024);
  if (registry !== undefined && !Array.isArray(registry)) skipped++;
  for (const entry of Array.isArray(registry) ? registry : []) {
    const { id, name, version, digest, enabled } = entry ?? {};
    if (!identifier(id) || !hash(digest) || typeof enabled !== 'boolean' ||
        typeof name !== 'string' || name.length > 214 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) ||
        typeof version !== 'string' || version.length > 64 || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
      skipped++; continue;
    }
    installed.push({ id, name, version, digest, enabled });
  }
  installed.sort((a, b) => a.id.localeCompare(b.id));
  type Group = { projectId: string; pluginId: string; packageDigest: string; operation: string;
    completed: number; pending: number; unknown: number };
  const groups = new Map<string, Group>();
  if (projects.size) {
    const dir = await confined(directory, 'plugins/receipts', true);
    const files = await fs.readdir(dir).catch(e => { if (e.code !== 'ENOENT') throw e; return []; });
    for (const file of files.sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const receipt = await read('plugins/receipts/' + file, 4 * 1024 * 1024);
      if (!projects.has(receipt?.projectId)) continue;
      const { projectId, pluginId, packageDigest, operation, state } = receipt;
      if (!identifier(pluginId) || !hash(packageDigest) || !identifier(operation) ||
          (state !== 'pending' && state !== 'completed' && state !== 'unknown')) { skipped++; continue; }
      const key = [projectId, pluginId, packageDigest, operation].join(':');
      const group = groups.get(key) ?? { projectId, pluginId, packageDigest, operation, completed: 0, pending: 0, unknown: 0 };
      group[state as 'completed' | 'pending' | 'unknown']++;
      groups.set(key, group);
    }
  }
  const receiptSummary = [...groups.keys()].sort().map(key => groups.get(key)!);
  return { skipped, value: installed.length || receiptSummary.length
    ? { format: 1, mode: 'reference-only', replay: false, installed, receiptSummary } : undefined };
}

export async function uploadSnapshot(state: State, remote: Remote, external: boolean, signal: AbortSignal) {
  await remote.loadValidators();
  const manifest: Manifest = { format: 1, dirs: [], entries: [], blockTags: remote.blockTags };
  const seen = new Set<string>();
  // A read-only mount can also be a physical subfolder of a registered
  // project. Do not enter it through the ordinary directory walk. A folder
  // separately registered as a project has its own explicit scope decision.
  const pathKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
  const projects = [...state.projects].sort((a, b) => a.id.localeCompare(b.id));
  const sourceRoots = new Set(projects.flatMap(p => (p.sources ?? []).map(s => pathKey(s.root))));
  let skipped = 0, bytes = 0;
  function register(name: string) {
    portable(name);
    const key = name.normalize('NFC').toLowerCase();
    requireThat(!seen.has(key), 'conflict', 'Two snapshot paths collide on a case-insensitive drive.');
    requireThat(seen.size < maxEntries, 'limit', 'The snapshot exceeds 250,000 paths. No new version was published.');
    seen.add(key);
  }
  const staging = await fs.mkdtemp(path.join(state.directory, 'webdav-stage-'));
  async function jsonEntry(name: string, value: unknown) {
    if (name !== 'projects.json') register(name);
    const data = Buffer.from(JSON.stringify(value, null, 2));
    const chunks = [];
    for (let i = 0; i < data.length; i += chunkSize) {
      signal.throwIfAborted();
      chunks.push(await remote.put(data.subarray(i, i + chunkSize)));
    }
    manifest.entries.push({ name, size: data.length, chunks }); bytes += data.length;
  }
  async function fileEntry(name: string, file: string) {
    register(name);
    let handle = await fs.open(file, 'r');
    try {
      const initial = await handle.stat();
      requireThat(initial.isFile() && initial.nlink === 1, 'scope', 'Snapshot files must be regular, unlinked files.');
      const signature = Buffer.alloc(16);
      await handle.read(signature, 0, 16, 0);
      const database = signature.toString() === 'SQLite format 3\0';
      if (database) {
        await handle.close();
        const copy = path.join(staging, randomUUID());
        await sqliteCopy(file, copy);
        handle = await fs.open(copy, 'r');
      }
      const size = (await handle.stat()).size;
      const changed = 'A project file changed during sync. Save your edits and retry; prior snapshots were kept.';
      const chunks: string[] = [];
      for (let offset = 0; offset < size; offset += chunkSize) {
        signal.throwIfAborted();
        const data = Buffer.allocUnsafe(Math.min(chunkSize, size - offset));
        let pos = 0;
        while (pos < data.length) {
          const { bytesRead } = await handle.read(data, pos, data.length - pos, offset + pos);
          requireThat(bytesRead, 'conflict', changed); pos += bytesRead;
        }
        chunks.push(await remote.put(data));
      }
      const end = await fs.lstat(file);
      requireThat(end.isFile() && end.dev === initial.dev && end.ino === initial.ino && (database ||
        (size === initial.size && end.size === size && end.mtimeMs === initial.mtimeMs && end.ctimeMs === initial.ctimeMs)), 'conflict', changed);
      manifest.entries.push({ name, size, chunks, ...(!database && { modified: initial.mtimeMs }) });
      bytes += size;
    } finally { await handle.close(); }
  }
  async function walk(base: string, prefix: string, relative = '') {
    signal.throwIfAborted();
    const directory = relative ? await confined(base, relative) : base;
    const target = relative ? `${prefix}/${relative}` : prefix;
    register(target); manifest.dirs.push(target);
    for (const name of (await fs.readdir(directory)).sort()) {
      const rel = relative ? relative + '/' + name : name;
      const file = path.join(directory, name);
      if (file === state.directory || localOnly(rel) || restored.test(name) ||
          (sourceRoots.size && sourceRoots.has(pathKey(file)))) { skipped++; continue; }
      const stat = await fs.lstat(file);
      if (stat.isDirectory()) await walk(base, prefix, rel);
      else if (stat.isFile() && stat.nlink === 1) await fileEntry(target + '/' + name, await confined(base, rel));
      else skipped++;
    }
  }
  const index = [];
  try {
    for (const p of projects) {
      if (!managed(state, p) && !external) { skipped++; continue; }
      const folder = `projects/${path.basename(p.root)}-${p.id.slice(0, 8)}`;
      requireThat(await fs.realpath(p.root) === p.root && !inside(p.root, state.directory) &&
        (!inside(state.directory, p.root) || (p.workspace && managed(state, p))), 'scope', 'Project root changed or overlaps service data. Reopen the project before syncing.');
      await walk(p.root, folder);
      index.push({ id: p.id, folder, name: p.name, manuscript: p.manuscript, example: p.example,
        sources: p.sources?.map(({ id, name }) => ({ id, name })) });
    }
    // A portable catalogue, never the service registry, tokens, runtime configuration or raw host paths.
    await jsonEntry('projects.json', index);
    const plugins = await pluginRecovery(state.directory, new Set(index.map(p => p.id)), signal);
    skipped += plugins.skipped;
    if (plugins.value) await jsonEntry('settings/plugin-recovery.json', plugins.value);
    for (const name of ['layouts', 'agent-settings.json']) {
      const source = path.join(state.directory, name);
      const stat = await fs.lstat(source).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (name === 'layouts' && stat?.isDirectory()) await walk(source, 'settings/layouts');
      if (name === 'agent-settings.json' && stat?.isFile() && stat.nlink === 1) {
        const { format, version, updatedAt, backend, describe } = JSON.parse(await fs.readFile(source, 'utf8'));
        await jsonEntry('settings/agent-settings.json', { format, version, updatedAt, backend, describe, choices: {}, offered: {} });
      }
    }
    const files = manifest.entries.length;
    const version = await remote.publish(Buffer.from(JSON.stringify(manifest)), files, bytes);
    return { files, bytes, uploaded: remote.uploaded, skipped, version };
  } finally { await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 }); }
}

export async function restoreSnapshot(state: State, remote: Remote, version: string, signal: AbortSignal) {
  const selected = remote.versions.find(v => v.id === version);
  requireThat(selected, 'invalid', 'Preview and select an existing snapshot first.');
  const manifest: Manifest = JSON.parse((await remote.get(version, 'versions')).toString());
  requireThat(manifest?.format === 1 && Array.isArray(manifest.dirs) && Array.isArray(manifest.entries) &&
    manifest.entries.length === selected.files && manifest.dirs.length + selected.files <= maxEntries + 1, 'storage', 'Invalid WebDAV snapshot.');
  const folder = path.join(state.root, `Rho-WebDAV-restore-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 12)}`);
  const staging = await fs.mkdtemp(path.join(state.root, '.Rho-WebDAV-partial-'));
  let bytes = 0, skipped = 0, skippedBytes = 0;
  try {
    for (const dir of manifest.dirs) {
      portable(dir);
      if (localInSnapshot(dir)) continue;
      await fs.mkdir(await confined(staging, dir, true), { recursive: true, mode: 0o700 });
    }
    for (const { name, size, chunks, modified } of manifest.entries) {
      signal.throwIfAborted();
      portable(name);
      requireThat(Number.isSafeInteger(size) && size >= 0 && Array.isArray(chunks) && chunks.length === Math.ceil(size / chunkSize) &&
        bytes + skippedBytes + size <= selected.bytes, 'storage', 'Invalid WebDAV file size.');
      if (localInSnapshot(name)) { skipped++; skippedBytes += size; continue; }
      const target = await confined(staging, name, true);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const handle = await fs.open(target, 'wx', 0o600);
      try {
        let remaining = size;
        for (const id of chunks) {
          const data = await remote.get(id, 'blocks');
          requireThat(data.length === Math.min(chunkSize, remaining), 'storage', 'Incomplete WebDAV file.');
          await handle.writeFile(data); remaining -= data.length;
        }
        await handle.sync(); bytes += size;
      } finally { await handle.close(); }
      if (Number.isFinite(modified)) await fs.utimes(target, new Date(), new Date(modified!));
    }
    requireThat(bytes + skippedBytes === selected.bytes, 'storage', 'Incomplete WebDAV snapshot.');
    await fs.rename(staging, folder);
    return { files: selected.files - skipped, bytes, folder, uploaded: 0, skipped, version };
  } catch (e) {
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 }); throw e;
  }
}
