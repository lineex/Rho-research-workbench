import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareVersions,
  githubUpdateController,
  isAllowedGitHubUrl,
  normalizeRelease,
  parseSha256Sums,
  parseVersion,
  readUpdatePrefs,
} from '../github-updates.cjs';
import { format } from '../language.cjs';

test('version parsing and comparison support 3-part, 4-part, and prerelease tags', () => {
  assert.deepEqual(parseVersion('v0.5.52.2').parts, [0, 5, 52, 2]);
  assert.equal(compareVersions('v0.5.52.2', 'v0.5.52.1'), 1);
  assert.equal(compareVersions('0.5.52.1', '0.5.52'), 1);
  assert.equal(compareVersions('0.5.53', '0.5.52.9'), 1);
  assert.equal(compareVersions('v0.5.52', '0.5.52.0'), 0);
  assert.equal(compareVersions('0.5.53-rc.1', '0.5.53'), -1);
  assert.equal(compareVersions('0.5.52.1', '0.5.52.2'), -1);
  assert.equal(parseVersion('not-a-version'), null);
});

test('SHA256SUMS parsing and GitHub URL validation enforce repo boundaries', () => {
  const sum = 'a'.repeat(64);
  const parsed = parseSha256Sums(`${sum}  Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe\n`);
  assert.equal(parsed.get('Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe'), sum);
  assert.equal(isAllowedGitHubUrl('https://github.com/lineex/Rho-research-workbench/releases/download/v0.5.53/Setup.exe'), true);
  assert.equal(isAllowedGitHubUrl('https://github.com/evil/Rho-research-workbench/releases/download/v0.5.53/Setup.exe'), false);
  assert.equal(isAllowedGitHubUrl('http://github.com/lineex/Rho-research-workbench/releases'), false);

  const rel = normalizeRelease({
    tag_name: 'v0.5.53',
    name: 'Rho v0.5.53',
    body: '## Highlights\n- New updater',
    published_at: '2027-01-02T00:00:00Z',
    html_url: 'https://github.com/lineex/Rho-research-workbench/releases/tag/v0.5.53',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: 'Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe',
        size: 12345,
        browser_download_url: 'https://github.com/lineex/Rho-research-workbench/releases/download/v0.5.53/Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe',
      },
      {
        name: 'SHA256SUMS.txt',
        size: 120,
        browser_download_url: 'https://github.com/lineex/Rho-research-workbench/releases/download/v0.5.53/SHA256SUMS.txt',
      },
    ],
  });
  assert.equal(rel.version, '0.5.53');
  assert.equal(rel.installerAsset.name, 'Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe');
  assert.equal(rel.checksumsAsset.name, 'SHA256SUMS.txt');
});

test('githubUpdateController checks releases, verifies SHA-256 download, persists prefs, and launches installer only after confirmation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rho-gh-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const installerBytes = Buffer.from('MZ-fake-installer-binary-payload');
  const installerSha = createHash('sha256').update(installerBytes).digest('hex');
  const setupName = 'Rho-Research-Workbench-0.5.53-win32-x64-Setup.exe';
  const baseDownload = 'https://github.com/lineex/Rho-research-workbench/releases/download/v0.5.53';

  let checksumOverride = `${installerSha}  ${setupName}\n`;
  const fakeReleases = [
    {
      tag_name: 'v0.5.53',
      name: 'Rho Research Workbench v0.5.53',
      body: '## What is new\n- Auto-update support',
      published_at: '2027-01-02T00:00:00Z',
      html_url: 'https://github.com/lineex/Rho-research-workbench/releases/tag/v0.5.53',
      draft: false,
      prerelease: false,
      assets: [
        { name: setupName, size: installerBytes.length, browser_download_url: `${baseDownload}/${setupName}` },
        { name: 'SHA256SUMS.txt', size: checksumOverride.length, browser_download_url: `${baseDownload}/SHA256SUMS.txt` },
      ],
    },
    {
      tag_name: 'v0.5.52.2',
      name: 'Rho Research Workbench v0.5.52.2',
      body: '## Current release',
      published_at: '2027-01-01T00:00:00Z',
      html_url: 'https://github.com/lineex/Rho-research-workbench/releases/tag/v0.5.52.2',
      draft: false,
      prerelease: false,
      assets: [],
    },
  ];

  const fetchImpl = async url => {
    if (url.includes('/releases?per_page=')) {
      return new Response(JSON.stringify(fakeReleases), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/SHA256SUMS.txt')) {
      return new Response(checksumOverride, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.endsWith(`/${setupName}`)) {
      return new Response(installerBytes, { status: 200, headers: { 'content-length': String(installerBytes.length) } });
    }
    return new Response('not found', { status: 404 });
  };

  let spawned = null;
  let quitCalled = false;
  let dialogChoice = 1; // Later first, then Install
  const controller = githubUpdateController({
    profile: dir,
    currentVersion: '0.5.52.2',
    desktopVersion: '0.5.57',
    rhoVersion: '0.5.52',
    text: (...args) => format('zh-CN', ...args),
    env: { RHO_NO_UPDATE_CHECK: '1' },
    fetchImpl,
    dialog: { showMessageBox: async () => ({ response: dialogChoice }) },
    spawnImpl: (file, args) => {
      spawned = { file, args };
      return { unref() {} };
    },
    onBeforeInstall: () => { quitCalled = true; },
  });
  t.after(() => controller.dispose());

  // 1. Check detects v0.5.53 and populates release notes & Chinese menu.
  const checked = await controller.checkForUpdates({ manual: true });
  assert.equal(checked.phase, 'available');
  assert.equal(checked.latest.version, '0.5.53');
  assert.equal(checked.releases.length, 2);
  assert.equal(controller.menuSection().label, '更新（发现新版本）');

  // 2. Tampered SHA256SUMS must reject download and leave no installer behind.
  checksumOverride = `${'0'.repeat(64)}  ${setupName}\n`;
  const failed = await controller.downloadUpdate();
  assert.equal(failed.phase, 'error');
  assert.match(failed.error, /SHA-256/);
  assert.equal(existsSync(join(dir, 'updates', setupName)), false);

  // 3. Valid SHA256SUMS verifies and transitions to ready.
  checksumOverride = `${installerSha}  ${setupName}\n`;
  const ready = await controller.downloadUpdate();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.verifiedSha256, installerSha);
  assert.equal(existsSync(ready.downloadedFile), true);
  assert.deepEqual(readFileSync(ready.downloadedFile), installerBytes);
  assert.equal(controller.menuSection().label, '更新已就绪');

  // 4. Declining install keeps app running; confirming launches verified installer and quits.
  await controller.installUpdate();
  assert.equal(spawned, null);
  assert.equal(quitCalled, false);

  dialogChoice = 0;
  await controller.installUpdate();
  assert.equal(spawned.file, ready.downloadedFile);
  assert.equal(quitCalled, true);

  // 5. Auto-check & auto-download preferences persist cleanly in updates.json.
  controller.setAutoCheck(true);
  controller.setAutoDownload(true);
  const persisted = readUpdatePrefs(join(dir, 'updates.json'), {});
  assert.equal(persisted.autoCheck, true);
  assert.equal(persisted.autoDownload, true);
});
