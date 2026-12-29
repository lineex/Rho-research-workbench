import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchCaptureBrowser } from '../dist/capture/browser.js';
import { RhoClient } from '../dist/client.js';
import { RhoService } from '../dist/server.js';
import { startDav } from './support/webdav-server.mjs';

// Drive the actual shell but intercept only the WebDAV API. No real account or project data is used.
test('WebDAV settings keep secrets out of markup, require consent, and stay hidden from shared tabs', { timeout: 65000 }, async t => {
  const { browser } = await launchCaptureBrowser();
  t.after(() => browser.close());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rho-webdav-ui-')));
  const service = await new RhoService({ root, stateDir: join(root, '.state'), example: false, coreBinary: '/missing', rscript: '/missing' }).start();
  t.after(async () => {
    try { await service.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(7000);
  const errors = [], calls = [];
  page.on('pageerror', error => errors.push(error.message));
  const blank = { configured: false, url: '', username: '', intervalMinutes: 0, includeExternal: false, hasPassword: false,
    persistent: true, root: 'D:/研究/项目', projects: 2, external: 1, busy: '',
    scope: [{ id: '1', name: '研究一', external: false }, { id: '2', name: '研究二', external: false },
      { id: '3', name: '外部研究', external: true }] };
  const snapshot = { id: '9'.repeat(64), at: '2026-01-01T00:00:00Z', files: 17, bytes: 8192 };
  const folder = 'D:/研究/快照/恢复副本';
  let state = { ...blank, error: 'Check saved WebDAV settings.' };
  await page.route('**/api/browser/webdav/*', async route => {
    const req = route.request();
    const action = new URL(req.url()).pathname.split('/').at(-1);
    const input = req.postDataJSON();
    assert.equal(req.method(), 'POST');
    assert.equal(new URL(req.url()).search, '');
    calls.push({ action, input });
    if (action === 'test' && calls.filter(c => c.action === 'test').length === 1)
      return route.fulfill({ json: { ok: false, error: { kind: 'invalid', message: 'WebDAV 401' } } });
    if (action === 'save') state = { ...blank, configured: true, url: input.url, username: input.username, hasPassword: true,
      intervalMinutes: input.intervalMinutes, includeExternal: input.includeExternal };
    if (action === 'sync' || action === 'restore') state = { ...state, last: { ...snapshot, action, uploaded: 6, skipped: 3, folder: action === 'restore' ? folder : undefined } };
    if (action === 'forget') state = blank;
    await route.fulfill({ json: { ok: true, value: action === 'preview' ? { ...state, versions: [snapshot] } : state } });
  });
  const menu = page.locator('.nav-tools-trigger:visible').first();
  const dialog = page.getByRole('dialog', { name: 'WebDAV 同步' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const field = name => dialog.getByLabel(name, { exact: true });
  const capture = async name => {
    if (process.env.RHO_WEBDAV_CAPTURE) await page.screenshot({ path: join(process.env.RHO_WEBDAV_CAPTURE, name + '.png') });
  };
  await page.goto(service.url);
  await menu.click();
  await page.getByRole('menuitem', { name: 'WebDAV 同步' }).click();
  await dialog.getByText('配置一次，重装后即可恢复').waitFor();
  await dialog.getByRole('alert').getByText('Check saved WebDAV settings.').waitFor();
  await field('WebDAV 目录地址').fill('https://dav.example.org/资料/');
  await dialog.getByRole('alert').waitFor({ state: 'hidden' });
  await field('用户名').fill('research');
  await field('WebDAV 密码').fill('private-password');
  await field('加密口令').fill('separate-passphrase');
  await dialog.getByText('同步项目：2 / 3').click();
  const scope = dialog.locator('.dav-scope');
  await scope.getByText('外部研究').waitFor();
  assert.equal(await scope.getByText('已包含', { exact: true }).count(), 2);
  await scope.getByText('外部 · 已排除').waitFor();
  await field('同时同步根目录外的已登记项目').check();
  await scope.getByText('外部 · 已包含').waitFor();
  await scope.getByText('同步项目：3 / 3').click();
  await button('测试连接').click();
  await dialog.getByRole('alert').getByText('WebDAV 401').waitFor();
  await button('测试连接').click();
  await dialog.getByText('连接测试通过，未上传项目数据。').waitFor();
  await capture('webdav-config');
  assert.doesNotMatch(await page.content(), /private-password|separate-passphrase/);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /private-password|separate-passphrase/);
  await field('Rho 运行时定时上传').check();
  await button('保存设置').click();
  await button('启用定时上传').waitFor();
  assert.equal(calls.some(c => c.action === 'save'), false);
  await button('启用定时上传').click();
  await button('立即同步').waitFor();
  assert.deepEqual(calls.at(-1), { action: 'save', input: { url: 'https://dav.example.org/资料/', username: 'research',
    password: 'private-password', passphrase: 'separate-passphrase', includeExternal: true, intervalMinutes: 60 } });
  await button('编辑设置').click();
  assert.equal(await field('WebDAV 密码').inputValue(), '');
  assert.equal(await field('加密口令').inputValue(), '');
  await field('Rho 运行时定时上传').uncheck();
  await button('保存设置').click();
  await button('立即同步').click();
  await button('确认上传').waitFor();
  assert.equal(calls.at(-1).input.intervalMinutes, 0);
  assert.ok(!('password' in calls.at(-1).input) && !('passphrase' in calls.at(-1).input));
  assert.equal(calls.some(c => c.action === 'sync'), false);
  await button('取消').click();
  await button('立即同步').click();
  await button('确认上传').click();
  await dialog.getByText('新上传数据块 6 个 · 排除路径 3 条').waitFor();
  await capture('webdav-synced');
  await button('查看快照').click();
  await button('恢复副本').click();
  assert.equal(calls.at(-1).action, 'preview');
  await button('确认恢复').click();
  await dialog.getByText(folder).waitFor();
  assert.deepEqual(calls.at(-1), { action: 'restore', input: { id: snapshot.id } });
  await button('恢复最新备份').click();
  await button('确认恢复').waitFor();
  await capture('webdav-latest-confirm');
  assert.equal(calls.at(-1).action, 'preview');
  await button('确认恢复').click();
  await dialog.getByText(folder).waitFor();
  assert.deepEqual(calls.at(-1), { action: 'restore', input: { id: snapshot.id } });
  await page.setViewportSize({ width: 390, height: 742 });
  await capture('webdav-narrow');
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('清除设置').click();
  await button('清除本机设置').click();
  await field('WebDAV 目录地址').waitFor();
  assert.equal(calls.at(-1).action, 'forget');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1200, height: 800 });
  const pairing = await service.browser.createPairing();
  const shared = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce', viewport: { width: 1200, height: 800 } });
  shared.setDefaultTimeout(7000);
  await shared.goto(service.url + '/#pair=' + pairing.code);
  await shared.locator('.nav-tools-trigger:visible').first().click();
  await shared.locator('.nav-tools-pop').waitFor();
  assert.equal(await shared.getByRole('menuitem', { name: 'WebDAV sync' }).count(), 0);
  assert.deepEqual(errors, []);
});

// Real browser -> Rho service -> loopback WebDAV. No request interception.
test('WebDAV in the project UI uploads a real snapshot and restores a separate copy', { timeout: 90000 }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rho-dav-live-')));
  const root = join(temp, 'projects'), stateDir = join(temp, 'state');
  const projectDir = join(root, '测试文档'), filename = '研究记录.md';
  const original = join(projectDir, filename);
  let browser, service, dav;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await service?.close(); }
      finally {
        await dav?.close();
        await rm(temp, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
  await mkdir(projectDir, { recursive: true });
  await writeFile(original, '第一版');
  service = await new RhoService({ root, stateDir, example: false, coreBinary: '/missing', rscript: '/missing' }).start();
  const client = new RhoClient({ url: service.url, token: service.adminToken });
  const project = await client.call('project.open', { path: '测试文档' });
  dav = await startDav();
  ({ browser } = await launchCaptureBrowser());
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const dialog = page.getByRole('dialog', { name: 'WebDAV 同步' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const field = name => dialog.getByLabel(name, { exact: true });
  const capture = async name => {
    if (process.env.RHO_WEBDAV_CAPTURE) await page.screenshot({ path: join(process.env.RHO_WEBDAV_CAPTURE, 'live-webdav-' + name + '.png') });
  };
  async function submit(name, action) {
    const [response] = await Promise.all([
      page.waitForResponse(service.url + '/api/browser/webdav/' + action),
      button(name).click(),
    ]);
    const body = await response.json();
    assert.equal(body.ok, true, body.error?.message);
    assert.doesNotMatch(JSON.stringify(body), /fixture-password|fixture-only-separate-phrase/);
    return body.value;
  }
  // The initial home rail is replaced when the project connects. Open the
  // menu on the actual project, not the transient shell during navigation.
  await page.goto(service.url + '/#project=' + project.id + '&page=overview');
  await page.locator('.application[data-rho-phase="live"]').waitFor();
  await page.getByRole('heading', { name: '测试文档', exact: true }).waitFor();
  await page.locator('.nav-tools-trigger:visible').first().click();
  await page.getByRole('menuitem', { name: 'WebDAV 同步' }).click();
  await field('WebDAV 目录地址').fill(dav.url);
  await field('用户名').fill('tester');
  await field('WebDAV 密码').fill('fixture-password');
  await field('加密口令').fill('fixture-only-separate-phrase');
  await submit('测试连接', 'test');
  await dialog.getByText('连接测试通过，未上传项目数据。').waitFor();
  await capture('config');
  assert.equal((await submit('保存设置', 'save')).configured, true);
  await button('立即同步').click();
  assert.equal(dav.files.has('index.json'), false);
  const { last } = await submit('确认上传', 'sync');
  assert.ok(last.uploaded > 0 && dav.files.has('index.json'));
  await dialog.getByText(/新上传数据块/).waitFor();
  await capture('uploaded');
  if (process.platform === 'win32') {
    // A fresh service process with the same retained user-data/state folder
    // models reinstalling the app without purging Rho's local data.
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await service.close();
    service = await new RhoService({ root, stateDir, example: false, coreBinary: '/missing', rscript: '/missing' }).start();
    await page.goto(service.url + '/#project=' + project.id + '&page=overview');
    await page.locator('.application[data-rho-phase="live"]').waitFor();
    await page.getByRole('heading', { name: '测试文档', exact: true }).waitFor();
    await page.locator('.nav-tools-trigger:visible').first().click();
    await page.getByRole('menuitem', { name: 'WebDAV 同步' }).click();
    await button('恢复最新备份').waitFor();
    assert.equal(await field('WebDAV 目录地址').count(), 0, 'saved profile loads without setup fields');
    await submit('恢复最新备份', 'preview');
    await button('确认恢复').waitFor();
    await capture('live-reinstall-confirm');
    const restoredAfterRestart = await submit('确认恢复', 'restore');
    const restartProjects = JSON.parse(await readFile(join(restoredAfterRestart.last.folder, 'projects.json'), 'utf8'));
    const restartEntry = restartProjects.find(p => p.id === project.id);
    assert.ok(restartEntry);
    assert.equal(await readFile(join(restoredAfterRestart.last.folder, restartEntry.folder, filename), 'utf8'), '第一版');
  }
  await writeFile(original, '第二版');
  const { versions } = await submit('查看快照', 'preview');
  assert.equal(versions.length, 1);
  assert.equal(versions[0].id, last.version);
  await button('恢复副本').waitFor();
  await capture('preview');
  await button('恢复副本').click();
  const restored = await submit('确认恢复', 'restore');
  const folder = await dialog.locator('.dav-last code').textContent();
  assert.equal(folder, restored.last.folder);
  await capture('restored');
  const catalogue = JSON.parse(await readFile(join(folder, 'projects.json'), 'utf8'));
  const entry = catalogue.find(p => p.id === project.id);
  assert.equal(await readFile(join(folder, entry.folder, filename), 'utf8'), '第一版');
  assert.equal(await readFile(original, 'utf8'), '第二版');
  assert.deepEqual(errors, []);
});
