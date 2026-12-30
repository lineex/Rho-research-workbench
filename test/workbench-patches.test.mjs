import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const source = path.resolve(app, '../Rho-plugins-integrated');
const base = JSON.parse(readFileSync(path.join(app, 'components.json'))).plugins.commit;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

test('workbench guides use the selected plugin revision and the same installation commands', () => {
  const read = file => readFileSync(path.join(app, file), 'utf8').replaceAll('\r\n', '\n');
  const chinese = read('README.md');
  const english = read('README.en.md');
  const commands = text => [...text.matchAll(/^```sh\n([\s\S]*?)^```/gm)].map(match => match[1]);
  assert.equal(read('README.zh-CN.md'), chinese);
  assert.deepEqual(commands(english), commands(chinese));
  const install = commands(chinese).join('\n');
  assert.match(install, new RegExp(`^git -C Rho-plugins-integrated switch --detach ${base}$`, 'm'));
  for (const script of ['apply-plugins-patch', 'apply-codex-writer-lock-patch']) {
    assert.ok(install.includes(`node scripts/setup/${script}.mjs`));
  }
  const plugin = 'integrations/rho-clab-plugin';
  const pkg = JSON.parse(read(`${plugin}/package.json`));
  const manifest = JSON.parse(read(`${plugin}/${pkg.rhoPlugin}`));
  assert.equal(manifest.id, 'lineex.clab');
  assert.ok(install.includes(`plugin add ./${plugin} `));
  assert.ok(install.includes(`plugin update ${manifest.id} --source ./${plugin} `));
});

test('both patch sets reproduce the reviewed plugin tree, are repeatable and preserve local edits', { timeout: 90000 }, t => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rho-patches-'));
  const checkout = path.join(tmp, 'Rho-plugins');
  const copy = path.join(tmp, 'app');
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  cpSync(path.join(app, 'scripts/setup'), path.join(copy, 'scripts/setup'), { recursive: true });
  cpSync(path.join(app, 'scripts/ci/setup-workbench.mjs'), path.join(copy, 'scripts/ci/setup-workbench.mjs'));
  cpSync(path.join(app, 'patches'), path.join(copy, 'patches'), { recursive: true });
  copyFileSync(path.join(app, 'components.json'), path.join(copy, 'components.json'));
  git(tmp, 'clone', '--local', '--no-hardlinks', '--no-checkout', source, checkout);
  git(checkout, 'switch', '--detach', base);
  const scripts = ['apply-plugins-patch', 'apply-codex-writer-lock-patch'];
  const apply = name => execFileSync(process.execPath, [path.join(copy, 'scripts/setup', name + '.mjs')], { stdio: 'pipe' });
  const manifest = name => JSON.parse(readFileSync(path.join(copy, `patches/rho-plugins-${name}.json`)));
  const tree = manifest('workbench').integratedTree;
  assert.equal(manifest('codex-writer-lock').integratedTree, tree);
  execFileSync(process.execPath, [path.join(copy, 'scripts/ci/setup-workbench.mjs')], { stdio: 'pipe' });
  assert.equal(git(checkout, 'write-tree'), tree);
  scripts.slice().reverse().forEach(apply);
  assert.equal(git(checkout, 'write-tree'), tree);
  assert.equal(git(checkout, 'diff', '--name-only'), '');
  for (const [index, file] of ['plugins/markdown/src/ui.tsx', 'plugins/agent/src/native-sessions/codex.ts'].entries()) {
    const target = path.join(checkout, file);
    const changed = readFileSync(target, 'utf8') + '\n// Local work in progress\n';
    writeFileSync(target, changed);
    assert.throws(() => apply(scripts[index]), /differ/);
    assert.equal(readFileSync(target, 'utf8'), changed);
  }
});
