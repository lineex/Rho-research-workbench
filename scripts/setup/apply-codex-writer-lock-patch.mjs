#!/usr/bin/env node
// Apply the reviewed native Agent-owner fix, preserving unrelated plugin changes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const plugins = path.resolve(repo, '../Rho-plugins-integrated');
const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'patches/rho-plugins-codex-writer-lock.json'), 'utf8'));
const selected = JSON.parse(fs.readFileSync(path.join(repo, 'components.json'), 'utf8')).plugins.commit;
if (!fs.existsSync(path.join(plugins, '.git'))) throw new Error('Expected the sibling Rho-plugins checkout at ' + plugins);
if (selected !== manifest.upstream.commit) throw new Error('The Agent patch base differs from components.json; review and regenerate the patch.');
const patch = path.resolve(repo, 'patches', manifest.patch);
if (!patch.startsWith(path.join(repo, 'patches') + path.sep)) throw new Error('Agent patch path leaves the reviewed patch directory.');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
if (sha(fs.readFileSync(patch)) !== manifest.sha256) throw new Error('Agent patch hash mismatch.');
if (!Array.isArray(manifest.files) || !manifest.files.length) throw new Error('Agent patch has no reviewed file manifest.');
const hashes = () => manifest.files.map(entry => {
  const file = path.resolve(plugins, entry.path);
  if (!file.startsWith(plugins + path.sep)) throw new Error('Agent patch path leaves the selected owner.');
  return fs.existsSync(file) ? sha(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')) : null;
});
const current = hashes();
if (manifest.files.every((entry, i) => entry.afterSha256 === current[i])) {
  console.log('Codex writer ownership patch is already selected and verified.');
  process.exit(0);
}
const head = execFileSync('git', ['-C', plugins, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
if (head !== selected) {
  let descendant = false;
  try {
    execFileSync('git', ['-C', plugins, 'merge-base', '--is-ancestor', selected, head], { stdio: 'ignore' });
    descendant = true;
  } catch { /* The selected commit is not an ancestor. */ }
  const codexSource = path.join(plugins, 'plugins/agent/src/native-sessions/codex.ts');
  const antigravitySource = path.join(plugins, 'plugins/agent/src/native-sessions/antigravity.ts');
  const markers = fs.existsSync(codexSource) && fs.existsSync(antigravitySource)
    && fs.readFileSync(codexSource, 'utf8').includes('codexOpenSessions')
    && fs.readFileSync(antigravitySource, 'utf8').includes('Compact transcripts may contain truncated Windows paths');
  const dirty = execFileSync('git', ['-C', plugins, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim();
  if (descendant && markers && !dirty) {
    console.log('Codex writer ownership fix is already integrated in the clean descendant plugin checkout.');
    process.exit(0);
  }
  throw new Error('Rho-plugins HEAD must match components.json at ' + selected + ', or be a clean descendant containing the Codex writer ownership markers.');
}
if (!manifest.files.every((entry, i) => entry.beforeSha256 === current[i])) {
  throw new Error('Agent owner inputs differ from the reviewed patch base; preserve and review the targeted files before applying.');
}
execFileSync('git', ['-C', plugins, 'apply', '--check', '--index', '--unidiff-zero', patch], {stdio: 'inherit'});
execFileSync('git', ['-C', plugins, 'apply', '--index', '--unidiff-zero', patch], {stdio: 'inherit'});
const after = hashes();
if (!manifest.files.every((entry, i) => entry.afterSha256 === after[i])) throw new Error('Patched Agent source hash mismatch.');
console.log('Applied and verified the native Codex writer ownership patch. Build Rho-plugins before checking the application.');
