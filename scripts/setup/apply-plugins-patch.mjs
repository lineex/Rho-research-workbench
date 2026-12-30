#!/usr/bin/env node
// Apply reviewed workbench-owned changes to the exact Rho-plugins component
// selected by components.json. Only the listed plugin files are inspected or changed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = path.join(repo, 'patches', 'rho-plugins-workbench.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const selected = JSON.parse(fs.readFileSync(path.join(repo, 'components.json'), 'utf8')).plugins.commit;
const plugin = path.resolve(repo, '..', 'Rho-plugins-integrated');
if (!fs.existsSync(path.join(plugin, '.git'))) throw new Error('Expected the sibling Rho-plugins checkout at ' + plugin);
if (selected !== manifest.upstream.commit) throw new Error('The patch base differs from components.json; review and regenerate the selected component patch.');
const git = args => execFileSync('git', ['-C', plugin, ...args], { encoding: 'utf8' }).trim();
const sha = bytes => createHash('sha256').update(bytes.toString('utf8').replaceAll('\r\n', '\n')).digest('hex');
const patchPath = path.resolve(repo, 'patches', manifest.patch);
if (!patchPath.startsWith(path.join(repo, 'patches') + path.sep)) throw new Error('Patch path leaves the reviewed patch directory.');
const patch = fs.readFileSync(patchPath);
if (createHash('sha256').update(patch).digest('hex') !== manifest.sha256) throw new Error('Plugin patch SHA-256 does not match its manifest.');
if (!Array.isArray(manifest.files) || !manifest.files.length) throw new Error('Plugin patch has no reviewed file manifest.');
const hashes = () => manifest.files.map(entry => {
  const file = path.resolve(plugin, entry.path);
  if (!file.startsWith(plugin + path.sep)) throw new Error('Patch path leaves the Rho-plugins checkout.');
  return fs.existsSync(file) ? sha(fs.readFileSync(file)) : null;
});
const current = hashes();
if (manifest.files.every((entry, i) => entry.afterSha256 === current[i])) {
  console.log('Rho Research Workbench plugin patch is already applied and verified.');
  process.exit(0);
}
const head = git(['rev-parse', 'HEAD']);
if (head !== manifest.upstream.commit) {
  // The integrated workbench keeps a clean descendant checkout so upstream
  // plugin updates can be merged without throwing away local extensions. The
  // exact-file hash patch is intentionally not replayed over that newer tree;
  // its workbench markers are checked instead and the descendant is retained.
  let descendant = false;
  try {
    execFileSync('git', ['-C', plugin, 'merge-base', '--is-ancestor', manifest.upstream.commit, head], { stdio: 'ignore' });
    descendant = true;
  } catch { /* The selected commit is not an ancestor. */ }
  const markers = [
    'plugins/zotero/package.json', 'plugins/zotero/rho-ui.json',
    'plugins/zotero/src/ui.tsx', 'plugins/agent/src/activity-formats.ts'
  ].every(file => fs.existsSync(path.join(plugin, file)));
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  if (descendant && markers && !dirty) {
    console.log('Rho-plugins is a clean descendant of the selected base and already contains the workbench plugin markers; keeping the integrated checkout.');
    process.exit(0);
  }
  throw new Error('Rho-plugins HEAD must match components.json at ' + manifest.upstream.commit + ', or be a clean descendant containing the reviewed workbench markers.');
}
if (!manifest.files.every((entry, i) => entry.beforeSha256 === current[i])) {
  throw new Error('A targeted Rho-plugins file differs from the reviewed base; preserve and review it before applying this patch.');
}
execFileSync('git', ['-C', plugin, 'apply', '--check', '--index', '--unidiff-zero', patchPath], { stdio: 'inherit' });
execFileSync('git', ['-C', plugin, 'apply', '--index', '--unidiff-zero', patchPath], { stdio: 'inherit' });
const after = hashes();
if (!manifest.files.every((entry, i) => entry.afterSha256 === after[i])) throw new Error('Patched plugin files do not match their recorded hashes.');
console.log('Applied and verified the Rho Research Workbench plugin patch (' + manifest.sha256 + ').');
