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
// An integrated descendant is accepted only by the full after-hash check above.
const head = execFileSync('git', ['-C', plugin, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (head !== selected) {
  const changed = manifest.files.filter((entry, i) => entry.afterSha256 !== current[i]);
  throw new Error('Plugin source differs from the reviewed result: ' + changed.map(entry => entry.path).join(', ')
    + '. Preserve local edits and review the changes, or start from ' + selected + ' in a fresh checkout.');
}
if (!manifest.files.every((entry, i) => entry.beforeSha256 === current[i])) {
  const changed = manifest.files.filter((entry, i) => entry.beforeSha256 !== current[i]);
  throw new Error('Plugin files differ from the reviewed base: ' + changed.map(entry => entry.path).join(', ')
    + '. Preserve and review local edits before applying this patch.');
}
execFileSync('git', ['-C', plugin, 'apply', '--check', '--index', '--unidiff-zero', patchPath], { stdio: 'inherit' });
execFileSync('git', ['-C', plugin, 'apply', '--index', '--unidiff-zero', patchPath], { stdio: 'inherit' });
const after = hashes();
if (!manifest.files.every((entry, i) => entry.afterSha256 === after[i])) throw new Error('Patched plugin files do not match their recorded hashes.');
console.log('Applied and verified the Rho Research Workbench plugin patch (' + manifest.sha256 + ').');
