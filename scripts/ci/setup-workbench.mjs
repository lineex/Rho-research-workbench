// CI checks out the pinned upstream under Rho-plugins. The workbench lockfile
// names Rho-plugins-integrated. Refuse to touch any existing sibling checkout.
import { execFileSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const source = path.resolve(app, '../Rho-plugins');
const target = path.resolve(app, '../Rho-plugins-integrated');
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
const json = file => JSON.parse(readFileSync(path.join(app, file), 'utf8'));
if (git('rev-parse', 'HEAD') !== json('components.json').plugins.commit || git('status', '--porcelain')) {
  throw new Error('Expected a fresh checkout of the pinned Rho-plugins source.');
}
symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
for (const script of ['apply-plugins-patch', 'apply-codex-writer-lock-patch']) {
  execFileSync(process.execPath, [`scripts/setup/${script}.mjs`], { cwd: app, stdio: 'inherit' });
}
const tree = git('write-tree');
for (const patch of ['workbench', 'codex-writer-lock']) {
  if (tree !== json(`patches/rho-plugins-${patch}.json`).integratedTree) {
    throw new Error(`Patched plugin tree ${tree} differs from the reviewed ${patch} tree.`);
  }
}
console.log('Verified workbench plugin tree:', tree);
