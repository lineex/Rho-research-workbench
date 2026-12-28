// Opt-in desktop verification: run after the app build on Windows with Word,
// pwsh 7 and Chrome. Uses a new temporary workspace, not an existing library.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { RhoService } from '../../dist/server.js';
import { RhoClient } from '../../dist/client.js';
import { BrowserClient } from '../../dist/browser.js';
import { readDocxZip } from '../../test/support/docx-fixture.mjs';

assert.equal(process.platform, 'win32', 'This check requires Microsoft Word on Windows.');
const shell = process.env.RHO_PWSH || 'pwsh.exe';
const conversion = fileURLToPath(new URL('../convert-word-copy.ps1', import.meta.url));
function run(args, file) {
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-STA', ...args], {
    windowsHide: true, encoding: 'utf8', timeout: 90000, env: { ...process.env, RHO_QA_WORD_FILE: file },
  }).trim();
}
function word(file, actions) {
  return run(['-Command', `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    if (Get-Process WINWORD -ErrorAction SilentlyContinue) { throw 'Close Word before running this isolated check.' }
    $app = New-Object -ComObject Word.Application
    if ($app.Visible -or $app.Documents.Count) { throw 'Expected a new hidden Word instance.' }
    try {
      $app.AutomationSecurity = 3
      $app.DisplayAlerts = 0
      ${actions}
    } finally {
      if ($d) { $d.Close(0) }
      $app.Quit(0)
      [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
    }
  `], file);
}
function convert(file) { run(['-File', conversion, '-Path', file], file); }

const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-word-check-'));
console.log('Isolated Word QA:', root);
const service = await new RhoService({ root, stateDir: path.join(root, '.state'), example: false,
  coreBinary: '/missing', rscript: '/missing', port: 0 }).start();
let browser, page;
try {
  const operator = new RhoClient({ url: service.url, token: service.adminToken });
  const project = await operator.call('project.create', { name: 'Word QA' });
  const legacy = path.join(project.root, '稿件.doc');
  const file = '稿件.rho.docx', draft = path.join(project.root, file);
  word(legacy, `
    $d = $app.Documents.Add([Type]::Missing, $false, 0, $false)
    $d.TrackRevisions = $false
    $d.Content.Text = "First paragraph. 中文\`rKeep this version.\`rLast paragraph."
    [void]$d.Comments.Add($d.Range(0, 5), 'Word comment')
    $d.TrackRevisions = $true
    $d.Range(17, 17).Text = 'Word tracked. '
    $d.SaveAs2($env:RHO_QA_WORD_FILE, 0, $false, '', $false)
  `);
  const original = await fs.readFile(legacy);
  assert.equal(original.subarray(0, 8).toString('hex'), 'd0cf11e0a1b11ae1');
  const person = new BrowserClient({ url: service.url });
  const errors = [];
  browser = await chromium.launch({ headless: true, ...(process.env.RHO_UI_CHROME
    ? { executablePath: process.env.RHO_UI_CHROME } : { channel: 'chrome' }) });
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1500, height: 1000 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(service.url + '/#project=' + project.id);
  await page.getByRole('button', { name: '研究工作台', exact: true }).click();
  await page.locator('.nav-row').getByText('稿件', { exact: true }).click();
  await page.getByLabel('选择终稿').selectOption('稿件.doc');
  await page.getByText('磁盘上可用', { exact: true }).waitFor();
  await page.getByRole('button', { name: '在工作区打开', exact: true }).click();
  const convertButton = page.getByRole('button', { name: '转换为 DOCX 并编辑', exact: true });
  await convertButton.waitFor();
  await page.screenshot({ path: path.join(root, 'legacy.png') });
  let requests = 0;
  page.on('request', request => { if (request.url().endsWith('/api/rho/docx/convert')) requests++; });
  page.once('dialog', dialog => dialog.dismiss());
  await convertButton.click();
  assert.equal(requests, 0);
  await assert.rejects(fs.stat(draft), { code: 'ENOENT' });
  page.once('dialog', dialog => dialog.accept());
  const response = page.waitForResponse(r => r.url().endsWith('/api/rho/docx/convert'), { timeout: 110000 });
  await convertButton.click();
  const result = await (await response).json();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.path, file);
  assert.equal(requests, 1);
  const initial = await fs.readFile(draft);
  const before = await person.docxStatus(project.id, file);
  const editor = page.locator('.rho-docx[data-docx-state="ready"]');
  const button = name => editor.getByRole('button', { name, exact: true });
  await editor.waitFor({ timeout: 60000 });
  assert.equal(await button('修订（自动留痕）').getAttribute('aria-pressed'), 'true');
  await button('修订列表').click();
  const revisions = editor.locator('.rho-docx-revisions');
  await revisions.getByText(/Word tracked/).first().waitFor();
  const body = editor.getByRole('textbox', { name: 'Document editor', exact: true }).first();
  await body.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' Rho tracked.');
  await revisions.getByText(/Rho tracked/).first().waitFor();
  await button('直接编辑（不留痕）').click();
  await body.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('Rho direct. ');
  await button('保存').click();
  await editor.getByText('已保存，旧版本已保留。').waitFor();
  await button('重新打开').click();
  await editor.getByText('已从磁盘重新打开当前文件。').waitFor();
  await revisions.getByText(/Rho tracked/).first().waitFor();
  assert.equal(await revisions.locator('li').count(), 2);
  assert.doesNotMatch(await revisions.innerText(), /Rho direct/);
  const history = await person.docxHistoryRead(project.id, file, before.digest);
  assert.deepEqual(Buffer.from(history.bytes), initial);
  const saved = await fs.readFile(draft);
  const zip = readDocxZip(saved);
  assert.match(zip['word/document.xml'], /Rho direct/);
  assert.match(zip['word/document.xml'], /中文/);
  assert.match(zip['word/comments.xml'], /Word comment/);
  await page.screenshot({ path: path.join(root, 'reopened.png') });
  convert(draft);
  assert.deepEqual(await fs.readFile(draft), saved, 'Word export leaves saved changes untouched');
  for (const [change, choice] of [['Word tracked', '接受'], ['Rho tracked', '拒绝']]) {
    const row = revisions.locator('li').filter({ hasText: change });
    await row.getByRole('button', { name: choice, exact: true }).click();
    await row.waitFor({ state: 'detached' });
  }
  assert.equal(await revisions.locator('li').count(), 0);
  assert.deepEqual(await fs.readFile(draft), saved, 'unsaved review decisions leave disk alone');
  await button('保存').click();
  await editor.getByText('已保存，旧版本已保留。').waitFor();
  await button('重新打开').click();
  await editor.getByText('已从磁盘重新打开当前文件。').waitFor();
  const finalXml = readDocxZip(await fs.readFile(draft))['word/document.xml'];
  assert.match(finalXml, /Word tracked/);
  assert.doesNotMatch(finalXml, /Rho tracked|<w:ins\b/);
  const reviewed = await fs.readFile(draft);
  await page.getByText('稿件.doc', { exact: true }).click();
  await convertButton.waitFor();
  page.once('dialog', dialog => dialog.accept());
  await convertButton.click();
  await page.getByText('副本已存在，没有覆盖任何文件。', { exact: true }).waitFor();
  assert.equal(requests, 2);
  await page.getByRole('button', { name: '打开已有 DOCX 副本', exact: true }).click();
  await editor.waitFor({ timeout: 60000 });
  assert.deepEqual(await fs.readFile(draft), reviewed, 'reopening an existing copy must not replace it');
  assert.deepEqual(errors, []);
  await browser.close();
  browser = undefined;
  const verified = JSON.parse(word(path.join(project.root, '稿件.rho.legacy.doc'), `
    $d = $app.Documents.Open($env:RHO_QA_WORD_FILE, $false, $true, $false)
    [pscustomobject]@{
      version = $app.Version; format = $d.SaveFormat; text = $d.Content.Text
      changes = @($d.Revisions | ForEach-Object { $_.Range.Text })
      comments = @($d.Comments | ForEach-Object { $_.Range.Text })
    } | ConvertTo-Json -Compress
  `));
  assert.equal(verified.format, 0);
  assert.match(verified.text, /Rho direct/);
  assert.match(verified.text, /中文/);
  assert.equal(verified.changes.length, 2);
  assert.match(verified.changes[0], /Word tracked/);
  assert.match(verified.changes[1], /Rho tracked/);
  assert.deepEqual(verified.comments, ['Word comment']);
  assert.deepEqual(await fs.readFile(legacy), original);
  console.log('PASS: DOC → DOCX → Rho edit, track, history, reopen, accept/reject → DOC → Word', verified);
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await service.close();
}
