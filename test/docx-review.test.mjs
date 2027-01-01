import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';

const source = await fs.readFile(new URL('../web/docx-review.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { applyDocxReviewDisplay, createDocxReviewState, selectDocxMode, docxReviewExport } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
function fakeEditor() {
  const calls = [];
  return { calls, setViewingOptions: value => calls.push(['viewing', value]), setDocumentMode: value => calls.push(['mode', value]), setTrackedChangesPreferences: value => calls.push(['projection', value]) };
}
test('fresh DOCX sessions automatically record edits and reveal markup', () => {
  const state = createDocxReviewState(), editor = fakeEditor();
  assert.deepEqual(state, { mode: 'suggesting', markup: true });
  applyDocxReviewDisplay(editor, state);
  assert.deepEqual(editor.calls[1], ['mode', 'suggesting']);
});
test('direct editing and hidden markup in one session do not leak into another', () => {
  const first = createDocxReviewState();
  selectDocxMode(first, 'editing'); first.markup = false;
  const next = createDocxReviewState();
  assert.notEqual(first, next);
  assert.deepEqual(next, { mode: 'suggesting', markup: true });
});
test('hiding markup after automatic start keeps recording through repeated locks', () => {
  const state = createDocxReviewState(), editor = fakeEditor();
  state.markup = false;
  for (let i = 0; i < 3; i++) {
    applyDocxReviewDisplay(editor, state, true);
    applyDocxReviewDisplay(editor, state);
    assert.deepEqual(state, { mode: 'suggesting', markup: false });
    assert.deepEqual(editor.calls.at(-2), ['mode', 'suggesting']);
    assert.deepEqual(editor.calls.at(-1), ['projection', { mode: 'final', enabled: true }]);
  }
});
for (const mode of ['viewing', 'editing', 'suggesting']) for (const markup of [true, false]) {
  test(`DOCX ${mode}: ${markup ? 'markup' : 'final'} is applied after mode changes without disabling tracking`, () => {
    const editor = fakeEditor();
    applyDocxReviewDisplay(editor, { mode, markup });
    assert.deepEqual(editor.calls, [
      ['viewing', { trackedChanges: markup ? 'markup' : 'final', comments: true }],
      ['mode', mode],
      ['projection', { mode: markup ? 'review' : 'final', enabled: true }],
    ]);
  });
}
test('entering suggesting reveals revisions, repeated apply respects explicit hide', () => {
  const state = { mode: 'editing', markup: false };
  selectDocxMode(state, 'suggesting');
  assert.deepEqual(state, { mode: 'suggesting', markup: true });
  state.markup = false;
  selectDocxMode(state, 'suggesting');
  assert.equal(state.markup, false);
});
test('preview and direct editing preserve the chosen display', () => {
  for (const markup of [true, false]) {
    const state = { mode: 'suggesting', markup };
    selectDocxMode(state, 'viewing');
    selectDocxMode(state, 'editing');
    assert.deepEqual(state, { mode: 'editing', markup });
  }
});
test('temporary save lock does not change the requested mode or display', () => {
  const state = { mode: 'suggesting', markup: false }, editor = fakeEditor();
  applyDocxReviewDisplay(editor, state, true);
  assert.equal(editor.calls[1][1], 'viewing');
  assert.deepEqual(state, { mode: 'suggesting', markup: false });
  applyDocxReviewDisplay(editor, state);
  assert.deepEqual(editor.calls.at(-2), ['mode', 'suggesting']);
  assert.deepEqual(editor.calls.at(-1), ['projection', { mode: 'final', enabled: true }]);
});
test('all exports explicitly preserve review records and comments', () => {
  assert.deepEqual(docxReviewExport, { exportType: ['docx'], triggerDownload: false, isFinalDoc: false, commentsType: 'external' });
});

test('full shell opens DOCX in tracked-changes editor and DOC in converter with copy action', { timeout: 120000 }, async t => {
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { expect } = await import('@playwright/test');
  const { launchCaptureBrowser } = await import('../dist/capture/browser.js');
  const { RhoService } = await import('../dist/server.js');
  const { CheckedClient } = await import('./checked-client.mjs');
  const { fixtureDocx } = await import('./support/docx-fixture.mjs');

  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-docx-shell-')));
  const service = new RhoService({ root, stateDir: path.join(root, 'state'), example: false, coreBinary: '/missing' });
  const { browser } = await launchCaptureBrowser('auto');
  t.after(async () => {
    await browser.close();
    await service.close({ stopSessions: true });
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const projectDir = path.join(root, 'Manuscript');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, '稿件.docx'), fixtureDocx());
  await fs.writeFile(path.join(projectDir, '旧稿件.doc'), Buffer.from('d0cf11e0a1b11ae1', 'hex'));
  await fs.writeFile(path.join(projectDir, '旧稿件.rho.docx'), fixtureDocx());
  await service.start();

  const client = new CheckedClient({ url: service.url, token: service.adminToken });
  const { id: projectId } = await client.call('project.open', { path: 'Manuscript' });
  await client.call('composition.apply', {
    projectId, compositionId: 'workspace', changeId: 'seed-files', expectedVersion: 0,
    operations: [{ op: 'replace', rootId: 'root', nodes: [
      { id: 'root', kind: 'group', children: ['files'] },
      { id: 'files', kind: 'view', component: 'rho.files', version: '1', props: { title: 'Files' }, bindings: {} },
    ] }],
  });

  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => localStorage.setItem('rho.language.v1', 'zh-CN'));

  // 1. Open DOCX from Studio Files panel -> tracked-changes editor active by default.
  await page.goto(`${service.url}/#project=${projectId}&page=studio&workspace=workspace&panel=none`);
  const filesPanel = page.getByRole('tabpanel', { name: /Files|文件/ });
  await filesPanel.locator('button.files-row', { hasText: '稿件.docx' }).click();
  await page.locator('.rho-docx[data-docx-state="ready"]').waitFor({ timeout: 60000 });
  const trackBtn = page.getByRole('button', { name: '修订（自动留痕）', exact: true });
  await expect(trackBtn).toHaveAttribute('aria-pressed', 'true');
  const hideMarkupBtn = page.getByRole('button', { name: /^隐藏留痕/ });
  await expect(hideMarkupBtn).toHaveAttribute('aria-pressed', 'true');

  // Record a tracked edit and verify it appears in the revision list and saves cleanly.
  const editor = page.getByRole('textbox', { name: 'Document editor', exact: true }).first();
  await editor.waitFor({ state: 'attached', timeout: 15000 });
  await editor.click();
  await page.keyboard.type('修订测试');
  await page.getByRole('button', { name: '修订列表', exact: true }).click();
  await expect(page.locator('.rho-docx-revisions')).toBeVisible();
  await expect(page.locator('.rho-docx-revisions li').first()).toBeVisible({ timeout: 15000 });
  await page.locator('.rho-docx-save').click();
  await expect(page.locator('.rho-docx-message')).toContainText('已保存', { timeout: 20000 });

  // 2. Open legacy DOC from Studio Files panel -> shows Convert button AND existing DOCX copy button.
  await page.goto(`${service.url}/#project=${projectId}&page=studio&workspace=workspace&panel=none`);
  await filesPanel.locator('button.files-row', { hasText: '旧稿件.doc' }).click();
  await expect(page.getByRole('button', { name: '转换为 DOCX 并编辑', exact: true })).toBeVisible();
  const openCopyBtn = page.getByRole('button', { name: '打开现有 DOCX 副本', exact: true });
  await expect(openCopyBtn).toBeVisible();

  // 3. Clicking "Open existing DOCX copy" opens the sibling .rho.docx directly in tracked-changes mode.
  await openCopyBtn.click();
  await page.locator('.rho-docx[data-docx-state="ready"]').waitFor({ timeout: 60000 });
  await expect(page.locator('#preview-title')).toHaveText('旧稿件.rho.docx');
  await expect(page.getByRole('button', { name: '修订（自动留痕）', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // 4. Newly created nested DOCX (not yet in sources walk) opens cleanly via direct-docx fallback.
  await fs.mkdir(path.join(projectDir, '深层'), { recursive: true });
  await fs.writeFile(path.join(projectDir, '深层', '新稿.docx'), fixtureDocx());
  await page.goto(`${service.url}/#project=${projectId}&page=studio&workspace=workspace&panel=none`);
  await filesPanel.locator('button.files-row', { hasText: '深层' }).click();
  await filesPanel.locator('button.files-row', { hasText: '新稿.docx' }).click();
  await page.locator('.rho-docx[data-docx-state="ready"]').waitFor({ timeout: 60000 });
  await expect(page.locator('#preview-title')).toHaveText('新稿.docx');
  await expect(page.getByRole('button', { name: '修订（自动留痕）', exact: true })).toHaveAttribute('aria-pressed', 'true');
  assert.deepEqual(errors, []);
});
