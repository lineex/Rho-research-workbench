// Assemble, verify and optionally smoke-test a self-contained Windows x64
// standalone desktop installer (.exe) and portable archive (.zip) for the
// current Rho Research Workbench checkout (no external browser or Node needed).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pruneBundled } from './ci/prune-bundled.mjs';
import { read, root, write } from './release/versions.mjs';

const require = createRequire(import.meta.url);
const desktopDir = path.join(root, 'desktop');
const { build } = await import(pathToFileURL(path.join(desktopDir, 'node_modules/electron-builder/out/index.js')).href);
const { desktopBuild } = await import(pathToFileURL(path.join(desktopDir, 'build.mjs')).href);
const { digest, scope } = await import(pathToFileURL(path.join(desktopDir, 'composition.mjs')).href);
const { fingerprint } = require(path.join(desktopDir, 'runtime.cjs'));
const { windowsRuntime, unpackWindows, checkExe } = await import(pathToFileURL(path.join(desktopDir, 'windows.mjs')).href);

const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    plugins: { type: 'string' },
    'core-binary': { type: 'string' },
    out: { type: 'string' },
    'release-version': { type: 'string' },
    'skip-build': { type: 'boolean', default: false },
    'skip-test': { type: 'boolean', default: false },
    'allow-dirty': { type: 'boolean', default: false },
  },
});

const npmCli = /npm-cli\.js$/.test(process.env.npm_execpath ?? '')
  ? process.env.npm_execpath
  : process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    : null;

function run(command, args, cwd, { inherit = false } = {}) {
  if (command === 'npm' && npmCli) [command, args] = [process.execPath, [npmCli, ...args]];
  const res = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(-2000)}`);
  }
  return res.stdout ?? '';
}

const sha256Bytes = bytes => createHash('sha256').update(bytes).digest('hex');

async function sourceInventory(directory, paths, committedFiles = []) {
  const commit = run('git', ['rev-parse', 'HEAD'], directory).trim();
  const tree = run('git', ['rev-parse', 'HEAD^{tree}'], directory).trim();
  const changed = run('git', ['status', '--porcelain', '--', ...paths], directory).trim();
  if (changed && !values['allow-dirty']) {
    throw new Error(`Uncommitted build inputs in ${directory}:\n${changed}\nCommit changes first or pass --allow-dirty.`);
  }
  const names = run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...paths, ...committedFiles], directory)
    .split('\0')
    .filter(Boolean)
    .sort();
  const inventory = [];
  for (const relative of names) {
    try {
      const file = path.join(directory, relative);
      const stat = await fsp.lstat(file);
      if (!stat.isFile()) throw new Error('Build inputs must be ordinary files: ' + relative);
      const content = committedFiles.includes(relative)
        ? run('git', ['show', 'HEAD:' + relative], directory)
        : await fsp.readFile(file);
      inventory.push({ path: relative, sha256: sha256Bytes(content) });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return {
    commit,
    tree,
    buildInputsSha256: sha256Bytes(JSON.stringify(inventory)),
    localOverride: changed ? 'explicit-dirty-build-inputs' : null,
  };
}

async function fetchVerifiedCore(coreCommit, cacheRoot) {
  const dir = path.join(cacheRoot, coreCommit);
  const binPath = path.join(dir, 'rho-core-win32-x64.exe');
  const sumsPath = path.join(dir, 'SHA256SUMS');
  const licensePath = path.join(dir, 'LICENSE');
  await fsp.mkdir(dir, { recursive: true });

  const baseUrl = `https://github.com/YuLab-SMU/Rho-core/releases/download/core-${coreCommit}`;
  if (!fs.existsSync(sumsPath)) {
    const res = await fetch(`${baseUrl}/SHA256SUMS`, { headers: { 'User-Agent': 'Rho-Desktop-Release' } });
    if (!res.ok) throw new Error(`Failed to fetch Core SHA256SUMS (${res.status}) for core-${coreCommit}`);
    await fsp.writeFile(sumsPath, await res.text(), 'utf8');
  }
  const sumsText = await fsp.readFile(sumsPath, 'utf8');
  const line = sumsText.split(/\r?\n/).find(l => l.trim().endsWith('rho-core-win32-x64.exe'));
  assert.ok(line, `rho-core-win32-x64.exe not listed in SHA256SUMS for core-${coreCommit}`);
  const expectedSha = line.trim().split(/\s+/)[0].toLowerCase();
  assert.match(expectedSha, /^[a-f0-9]{64}$/);

  if (!fs.existsSync(binPath) || digest(binPath) !== expectedSha) {
    console.log(`Downloading verified rho-core-win32-x64.exe (core-${coreCommit.slice(0, 8)})...`);
    const res = await fetch(`${baseUrl}/rho-core-win32-x64.exe`, { headers: { 'User-Agent': 'Rho-Desktop-Release' } });
    if (!res.ok) throw new Error(`Failed to download rho-core-win32-x64.exe (${res.status})`);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256Bytes(bytes), expectedSha, 'Downloaded rho-core-win32-x64.exe SHA-256 mismatch');
    await fsp.writeFile(binPath, bytes);
  }
  checkExe(binPath);

  if (!fs.existsSync(licensePath)) {
    const res = await fetch(`https://raw.githubusercontent.com/YuLab-SMU/Rho-core/${coreCommit}/LICENSE`, {
      headers: { 'User-Agent': 'Rho-Desktop-Release' },
    });
    if (res.ok) await fsp.writeFile(licensePath, await res.text(), 'utf8');
    else await fsp.copyFile(path.join(root, 'LICENSE'), licensePath);
  }

  let coreTree = coreCommit;
  const metaRes = await fetch(`https://api.github.com/repos/YuLab-SMU/Rho-core/commits/${coreCommit}`, {
    headers: { 'User-Agent': 'Rho-Desktop-Release' },
  }).catch(() => null);
  if (metaRes?.ok) {
    const meta = await metaRes.json().catch(() => null);
    if (meta?.commit?.tree?.sha) coreTree = meta.commit.tree.sha;
  }

  return { binPath, licensePath, expectedSha, coreTree };
}

async function main() {
  const platform = 'win32-x64';
  const rhoPkg = read(path.join(root, 'package.json'));
  const desktopPkg = read(path.join(desktopDir, 'package.json'));
  const components = read(path.join(root, 'components.json'));
  const rhoVersion = rhoPkg.version;
  const desktopVersion = desktopPkg.version;
  const releaseVersion = values['release-version'] || rhoVersion;
  const coreCommit = components.core.commit;

  const runtimeCandidates = [
    values.runtime,
    path.resolve(root, '..', 'rho-desktop-win-runtime'),
    path.join(root, 'work', 'windows'),
  ].filter(Boolean);
  const runtimeDir = runtimeCandidates.find(dir => fs.existsSync(path.join(dir, 'node-v22.22.3-win-x64.zip')));
  assert.ok(runtimeDir, 'Supply --runtime with pinned node-v22.22.3-win-x64.zip and electron-v45.8.2-win32-x64.zip');

  const pluginRoot = path.resolve(values.plugins ?? path.join(root, '..', 'Rho-plugins-integrated'));
  assert.ok(fs.existsSync(path.join(pluginRoot, 'scripts/pack.mjs')), `Plugins repo missing at ${pluginRoot}`);

  const outDir = path.resolve(values.out ?? path.join(root, 'work', 'win-desktop-release', `v${releaseVersion}`));
  const cacheRoot = path.join(root, 'work', 'win-desktop-release', 'core-cache');
  const workDir = fs.mkdtempSync(path.join(tmpdir(), 'rho-win-release-'));

  try {
    if (!values['skip-build']) {
      console.log(`[1/7] Building Rho ${rhoVersion} service & WebUI...`);
      run('npm', ['run', 'build'], root, { inherit: true });
    }

    console.log(`[2/7] Preparing verified Windows rho-core.exe (${coreCommit.slice(0, 8)})...`);
    let coreBinPath, coreLicensePath, coreSha, coreTree;
    if (values['core-binary']) {
      coreBinPath = path.resolve(values['core-binary']);
      checkExe(coreBinPath);
      coreSha = digest(coreBinPath);
      coreLicensePath = path.join(root, 'LICENSE');
      coreTree = coreCommit;
    } else {
      const fetched = await fetchVerifiedCore(coreCommit, cacheRoot);
      coreBinPath = fetched.binPath;
      coreLicensePath = fetched.licensePath;
      coreSha = fetched.expectedSha;
      coreTree = fetched.coreTree;
    }

    console.log('[3/7] Staging Rho application + 13 built-in plugins + win32-x64 Core tarballs...');
    const pluginIds = ['documents', 'files', 'r', 'requirements', 'tables', 'media', 'charts', 'agent', 'annotations', 'console', 'kernel', 'figures', 'skills'];
    const runtimeIds = (await import(pathToFileURL(path.join(root, 'dist/plugins.js')).href)).pluginIds;
    assert.equal([...runtimeIds].sort().join(), [...pluginIds].sort().join(), 'Plugin selection mismatch');

    const application = await sourceInventory(root, [
      'assets', 'src', 'web', 'scripts', 'protocol', 'package.json', 'package-lock.json',
      'tsconfig.json', 'tsconfig.web.json', 'vite.config.ts', 'README.md', 'LICENSE',
      'docs/HEADLESS.md', 'docs/COLLABORATION.md', 'docs/FRONTEND.md', 'docs/PLUGIN-AUTHORING.md',
    ]);
    const uiSources = [...new Set(
      (await import('./ui-selection.mjs')).selectedUiEntries()
        .filter(e => e.extension && e.directory)
        .map(e => path.relative(pluginRoot, e.directory))
        .filter(p => p && !p.startsWith('..') && !path.isAbsolute(p)),
    )];
    const plugins = await sourceInventory(pluginRoot, [
      'packages/contracts', 'packages/process', ...uiSources,
      ...pluginIds.map(id => 'plugins/' + id), 'scripts', 'package.json', 'package-lock.json', 'LICENSE',
    ]);

    const packDir = path.join(workDir, 'pack');
    const stage = path.join(packDir, 'stage');
    const coreStage = path.join(packDir, 'core-win32-x64');
    const tarballsDir = path.join(packDir, 'tarballs');
    await fsp.mkdir(stage, { recursive: true });
    await fsp.mkdir(coreStage, { recursive: true });
    await fsp.mkdir(tarballsDir, { recursive: true });

    const pluginPacks = JSON.parse(
      run(process.execPath, [
        path.join(pluginRoot, 'scripts/pack.mjs'),
        '--destination', path.join(packDir, 'plugins'),
        '--plugins', pluginIds.join(','),
      ], pluginRoot),
    );

    const manifest = read(path.join(root, 'package.json'));
    for (const entry of manifest.files.filter(p => p !== 'vendor')) {
      try { await fsp.cp(path.join(root, entry), path.join(stage, entry), { recursive: true }); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    for (const name of ['preview', 'restore', 'rehearsal']) {
      for (const ext of ['js', 'd.ts']) {
        await fsp.rm(path.join(stage, 'dist/storage', `${name}.${ext}`), { force: true });
      }
    }
    await fsp.copyFile(path.join(root, 'README.md'), path.join(stage, 'README.md'));
    await fsp.mkdir(path.join(stage, 'vendor'), { recursive: true });
    for (const item of pluginPacks.packages) {
      await fsp.copyFile(path.join(pluginPacks.destination, item.filename), path.join(stage, 'vendor', item.filename));
    }

    // Pack @rho-workspace/core-win32-x64
    const coreBytes = await fsp.readFile(coreBinPath);
    await fsp.writeFile(path.join(coreStage, 'rho-core.exe'), coreBytes, { mode: 0o755 });
    await fsp.copyFile(coreLicensePath, path.join(coreStage, 'LICENSE'));
    write(path.join(coreStage, 'package.json'), {
      name: '@rho-workspace/core-win32-x64',
      version: rhoVersion,
      os: ['win32'],
      cpu: ['x64'],
      repository: manifest.repository,
      license: manifest.license,
      description: 'Rho managed execution binary for win32-x64',
      rhoCoreCommit: coreCommit,
      publishConfig: { access: 'public' },
    });
    const [corePacked] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', tarballsDir], coreStage));
    const coreTarball = path.join(tarballsDir, corePacked.filename);

    // Stage @rho-workspace/rho dependencies & composition.
    // Frontend-only libraries (such as superdoc) are already compiled into dist/web/ by Vite.
    delete manifest.dependencies.superdoc;
    for (const name of Object.keys(manifest.dependencies).filter(n => n.startsWith('@rho-workspace/plugin-'))) {
      delete manifest.dependencies[name];
    }
    for (const item of pluginPacks.packages) {
      manifest.dependencies[item.package] = 'file:vendor/' + item.filename;
    }
    manifest.bundleDependencies = Object.keys(manifest.dependencies);
    manifest.optionalDependencies = { '@rho-workspace/core-win32-x64': rhoVersion };
    delete manifest.devDependencies;
    delete manifest.private;
    manifest.publishConfig = { access: 'public' };
    manifest.scripts = { acceptance: 'node scripts/acceptance.mjs', recovery: 'node scripts/recovery-acceptance.mjs' };
    write(path.join(stage, 'package.json'), manifest);

    run('npm', ['install', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
    for (const item of pluginPacks.packages) {
      const installed = read(path.join(stage, 'node_modules', item.package, 'package.json'));
      assert.equal(installed.name, item.package);
      assert.equal(installed.version, item.version);
      manifest.dependencies[item.package] = item.version;
      await fsp.unlink(path.join(stage, 'vendor', item.filename));
    }
    write(path.join(stage, 'package.json'), manifest);

    const pruned = await pruneBundled(stage);
    const web = read(path.join(stage, 'dist/web/composition.json'));
    const catalogBytes = await fsp.readFile(path.join(stage, 'dist/plugin-inventory.json'));
    const composition = {
      schemaVersion: 2,
      platforms: [platform],
      packedOn: `${process.platform}-${process.arch}`,
      node: process.version,
      build: { system: 'local-windows-release' },
      application: { repository: 'https://github.com/lineex/Rho-research-workbench', version: rhoVersion, ...application },
      plugins: {
        repository: 'https://github.com/YuLab-SMU/Rho-plugins',
        ...plugins,
        selected: pluginIds,
        uiSources,
        packages: pluginPacks.packages.map(({ files, ...item }) => item),
      },
      catalog: {
        path: 'dist/plugin-inventory.json',
        sha256: sha256Bytes(catalogBytes),
        bytes: catalogBytes.length,
        source: plugins,
        scope: 'Descriptive inventory of the reviewed owners; contributes no runtime entry or authority.',
      },
      core: {
        repository: 'https://github.com/YuLab-SMU/Rho-core',
        commit: coreCommit,
        tree: coreTree,
        localOverride: null,
        artifacts: {
          [platform]: {
            package: '@rho-workspace/core-win32-x64',
            version: rhoVersion,
            sha256: coreSha,
            bytes: coreBytes.length,
            format: 'pe',
            integrity: corePacked.integrity,
          },
        },
      },
      web,
      productionLockSha256: digest(path.join(stage, 'package-lock.json')),
      bundledPruning: { declarationsKept: pruned.typed },
      agentClients: { bundled: false, selection: ['--claude/--codex', 'RHO_CLAUDE/RHO_CODEX', 'PATH'] },
      distribution: 'npm-platform',
      registryPublication: 'not-performed',
    };
    write(path.join(stage, 'vendor/composition.json'), composition);

    const [rhoPacked] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', tarballsDir], stage));
    const rhoTarball = path.join(tarballsDir, rhoPacked.filename);

    console.log('[4/7] Installing packed Rho + Core offline for Electron bundling...');
    const installDir = path.join(workDir, 'install');
    await fsp.mkdir(installDir, { recursive: true });
    write(path.join(installDir, 'package.json'), {
      private: true,
      dependencies: { '@rho-workspace/rho': 'file:' + rhoTarball },
      optionalDependencies: { '@rho-workspace/core-win32-x64': 'file:' + coreTarball },
    });
    run('npm', [
      'install', '--offline', '--prefix', installDir, '--cache', path.join(workDir, 'npm-cache'),
      '--os', 'win32', '--cpu', 'x64', '--no-bin-links', '--include=optional',
      '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
    ], installDir, { inherit: true });

    console.log(`[5/7] Building Windows NSIS Installer (.exe) and Portable ZIP via electron-builder (Desktop ${desktopVersion} / Rho ${rhoVersion})...`);
    const rtWork = path.join(workDir, 'runtime');
    await fsp.mkdir(rtWork, { recursive: true });
    const runtime = windowsRuntime(runtimeDir, rtWork);
    const buildOut = path.join(workDir, 'electron-out');
    const selection = { name: '@rho-workspace/rho', version: rhoVersion, integrity: rhoPacked.integrity };
    await build(desktopBuild(undefined, buildOut, { install: installDir, selection }, platform, runtime, {
      releaseVersion,
      releaseRepository: 'lineex/Rho-research-workbench',
    }));

    console.log('[6/7] Unpacking and verifying BOTH NSIS installer payload and Portable ZIP...');
    const verifyDir = path.join(workDir, 'verify');
    await fsp.mkdir(verifyDir, { recursive: true });
    const rawExeName = `Rho-${desktopVersion}-win32-x64.exe`;
    const [installedApp, portableApp] = await unpackWindows(workDir, buildOut, verifyDir, rawExeName);

    let record;
    for (const appPath of [installedApp, portableApp]) {
      const resources = path.join(appPath, 'resources');
      const actual = read(path.join(resources, 'desktop-composition.json'));
      if (record) assert.deepEqual(record, actual, 'Installer and Portable ZIP disagree');
      record = actual;
      assert.equal(record.platform, platform);
      assert.equal(record.desktop.version, desktopVersion);
      assert.equal(record.rho.version, rhoVersion);
      assert.equal(record.desktop.asarSha256, digest(path.join(resources, 'app.asar')));
      assert.equal(record.serviceSha256, fingerprint(path.join(resources, 'service'), true));
      assert.equal(record.node.sha256, digest(runtime.node));
      assert.equal(record.rho.core.sha256, coreSha);
    }

    if (!values['skip-test']) {
      console.log('[7/7] Running desktop E2E smoke test directly against the unpacked NSIS installer payload...');
      execFileSync(process.execPath, ['--test', 'test/*.test.mjs'], {
        cwd: desktopDir,
        stdio: 'inherit',
        env: { ...process.env, RHO_DESKTOP_TEST_APP: installedApp },
      });
    } else {
      console.log('[7/7] Skipping E2E smoke test (--skip-test).');
    }

    await fsp.mkdir(outDir, { recursive: true });
    const setupName = `Rho-Research-Workbench-${releaseVersion}-win32-x64-Setup.exe`;
    const portableName = `Rho-Research-Workbench-${releaseVersion}-win32-x64-Portable.zip`;
    const setupDest = path.join(outDir, setupName);
    const portableDest = path.join(outDir, portableName);

    await fsp.copyFile(path.join(verifyDir, rawExeName), setupDest);
    await fsp.copyFile(path.join(verifyDir, rawExeName.replace(/\.exe$/, '.zip')), portableDest);
    write(path.join(outDir, 'desktop-composition.json'), record);

    const clabDir = path.join(root, 'integrations', 'rho-clab-plugin');
    const releaseFiles = [setupName, portableName];
    if (fs.existsSync(path.join(clabDir, 'package.json'))) {
      const [clabPacked] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', outDir], clabDir));
      releaseFiles.push(clabPacked.filename);
    }

    const sumsLines = releaseFiles.map(name => `${digest(path.join(outDir, name))}  ${name}`);
    await fsp.writeFile(path.join(outDir, 'SHA256SUMS.txt'), sumsLines.join('\n') + '\n', 'utf8');

    console.log('\nRelease artifacts ready in:', outDir);
    for (const line of sumsLines) console.log(' ', line);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
