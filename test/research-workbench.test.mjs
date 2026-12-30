import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { digest } from '@rho-workspace/plugin-contracts';
import { RhoService } from '../dist/server.js';
import { RhoClient } from '../dist/client.js';
import { BrowserClient } from '../dist/browser.js';
import { executable, runtime } from '../dist/runtime.js';
import { fixtureDocx } from './support/docx-fixture.mjs';

async function launchBrowser() {
  const configured = process.env.RHO_UI_CHROME;
  const candidates = configured
    ? [{ executablePath: configured }]
    : [{ channel: 'chrome' }, { channel: 'msedge' }, {}];
  for (const options of candidates) {
    try { return await chromium.launch({ headless: true, ...options }); } catch {}
  }
  return null;
}

test('Research preserves a Chinese draft across language changes and opens the selected DOCX without rewriting it', { timeout: 90000 }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('set RHO_UI_CHROME or install Chrome or Edge to run the Research browser check');
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-research-language-'));
  const service = await new RhoService({ root, stateDir: path.join(root, '.state'), example: false, webRoot: process.env.RHO_TEST_WEB_ROOT || undefined,
    coreBinary: '/missing', rscript: '/missing', port: 0 }).start();
  try {
    const operator = new RhoClient({ url: service.url, token: service.adminToken });
    const project = await operator.call('project.create', { name: '中文研究项目' });
    const file = '稿件.docx', bytes = Buffer.from(fixtureDocx());
    await fs.writeFile(path.join(project.root, file), bytes);
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 940 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const capture = async name => {
      if (process.env.RHO_LANGUAGE_CAPTURE) await page.screenshot({ animations: 'disabled', path: path.join(process.env.RHO_LANGUAGE_CAPTURE, name + '.png') });
    };
    await page.goto(service.url + '/#project=' + project.id);
    await page.getByRole('button', { name: '研究工作台', exact: true }).click();
    await page.getByRole('heading', { name: '研究工作台', exact: true }).waitFor();
    await page.getByRole('tab', { name: '想法' }).click();
    const draft = '比较两个模型的结果 · Open';
    await page.getByLabel('标题', { exact: true }).fill(draft);
    for (const [language, label] of [['en', 'Title'], ['zh-CN', '标题']]) {
      await page.locator('.nav-tools-trigger').click();
      await page.locator(`.nav-tools-pop button[lang="${language}"]`).click();
      await page.locator(`html[lang="${language}"]`).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), draft);
    }
    await capture('research-ideas-zh');
    await page.locator('.nav-row').getByText('稿件', { exact: true }).click();
    await page.getByLabel('选择终稿').selectOption(file);
    await page.getByText('磁盘上可用', { exact: true }).waitFor();
    const person = new BrowserClient({ url: service.url });
    assert.equal((await person.call('project.manuscript.read', { projectId: project.id })).path, file);
    await capture('research-manuscript-zh');
    await page.getByRole('button', { name: '在工作区打开', exact: true }).click();
    const editor = page.locator('.rho-docx[data-docx-state="ready"]');
    const cite = editor.getByRole('button', { name: 'Zotero 文献引用' });
    const body = editor.locator('.rho-docx-scroll');
    await body.waitFor();
    const bounds = await body.boundingBox();
    assert.equal(await cite.getAttribute('aria-expanded'), 'false');
    assert.equal(await editor.locator('.rho-docx-review-status').isVisible(), false);
    await capture('research-docx-writing-zh');
    await cite.click();
    await editor.getByRole('button', { name: '添加 / 编辑引用' }).waitFor();
    await editor.getByText('使用说明', { exact: true }).waitFor();
    assert.deepEqual(await body.boundingBox(), bounds);
    await capture('research-docx-zh');
    await body.click({ position: { x: 10, y: 220 } });
    assert.equal(await cite.getAttribute('aria-expanded'), 'false');
    await editor.getByRole('button', { name: '修订列表', exact: true }).click();
    await editor.getByText(/自动留痕已开启/).waitFor();
    await capture('research-docx-review-zh');
    await editor.getByRole('button', { name: '隐藏修订列表' }).click();
    assert.deepEqual(await body.boundingBox(), bounds);
    await page.setViewportSize({ width: 390, height: 844 });
    await cite.click();
    const panel = editor.locator('.rho-docx-citations');
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth), true);
    await capture('research-docx-narrow-zh');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await editor.locator('.rho-docx-frame').getAttribute('data-mode'), 'suggesting');
    assert.deepEqual(await fs.readFile(path.join(project.root, file)), bytes);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Research notes, task map, partial results, Studio and Review work in a paired browser', { timeout: 120000 }, async t => {
  const native = await runtime(process.env.RHO_CORE_BINARY, process.env.RHO_RSCRIPT);
  if (!native.coreBinary) return t.skip('a local Rho Core binary is needed for the Results workflow');
  try { await executable('Rscript', native.rscript); }
  catch { return t.skip('Rscript is needed for the Results workflow'); }
  const browser = await launchBrowser();
  if (!browser) return t.skip('set RHO_UI_CHROME or install Chrome or Edge to run the Research browser check');

  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-research-workbench-'));
  const stateDir = path.join(root, 'state'), projects = path.join(root, 'projects');
  await fs.mkdir(stateDir); await fs.mkdir(projects);
  const service = await new RhoService({ root: projects, stateDir, ...native, port: 0, example: false }).start();
  try {
    const operator = new RhoClient({ url: service.url, token: service.adminToken });
    const project = await operator.call('project.create', { name: 'Native Research' });
    const agentFile = path.join(root, 'agent.json');
    await service.agentConnection(project.id, 'research-test', agentFile, ['action.submit', 'action.lookup', 'task.map.declare']);
    const agent = await RhoClient.fromFile(agentFile);
    const script = [
      'out <- commandArgs(trailingOnly=TRUE)[1]',
      'write.csv(data.frame(id=c("s1","s2"), value=c(1.5,2.5)), file.path(out,"summary.csv"), row.names=FALSE)',
      '',
    ].join('\n');
    await fs.writeFile(path.join(project.root, 'analysis.R'), script);
    const vocabulary = {
      kinds: { analysis: { label: 'Analysis' } },
      states: { done: { label: 'Complete', role: 'done', tone: 'verified' } },
    };
    await agent.call('task.map.declare', {
      projectId: project.id, expectedVersion: 0, changeId: 'research-test-map',
      question: 'Does the result remain stable across the planned sensitivity check?', vocabulary,
      items: [{ id: 'sensitivity', kind: 'analysis', state: 'done', title: 'Run the sensitivity check' }],
    });
    await agent.call('action.submit', {
      projectId: project.id, operationId: 'research-test-run', action: 'r.execute', actionVersion: '0.2.0',
      input: {
        script: { kind: 'disk', path: 'analysis.R', digest: digest(script) }, args: [], requirements: [],
        artifacts: [
          { path: 'summary.csv', kind: 'file', format: { mimeType: 'text/csv' } },
          { path: 'not-produced.txt', kind: 'file', format: { mimeType: 'text/plain' } },
        ],
        completion: null,
      },
    });
    let run;
    for (let attempt = 0; attempt < 300; attempt++) {
      run = await agent.call('action.lookup', { projectId: project.id, operationId: 'research-test-run' });
      if (['completed', 'failed'].includes(run.execution)) break;
      await setTimeout(100);
    }
    assert.equal(run.execution, 'completed', 'the fixture R script completes');

    const source = await operator.call('document.open', { projectId: project.id, path: 'analysis.R' });
    await operator.call('annotation.create', {
      projectId: project.id, annotationId: 'research-test-review', expectedVersion: 0,
      changeId: 'research-test-review', kind: 'question',
      text: 'Confirm the sensitivity analysis and its declared outputs.',
      anchor: { kind: 'document', documentId: source.id, version: source.version, from: 0, to: 8 },
    });
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(service.url, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Native Research', exact: true }).click();
    await page.getByRole('button', { name: 'Research', exact: true }).click();
    await page.getByRole('heading', { name: 'Research', exact: true }).waitFor();
    await page.getByText('Reading project work…').waitFor({ state: 'detached' });
    assert.match(await page.locator('#research-panel').innerText(), /Does the result remain stable/);

    await page.getByRole('tab', { name: 'Ideas' }).click();
    await page.getByLabel('Title').fill('Device sensitivity');
    await page.getByLabel('Question or hypothesis').fill('Does the association persist after excluding device-associated observations?');
    await page.getByLabel('Data or method').fill('Repeat the prespecified model and compare effect direction.');
    await page.getByRole('button', { name: 'Add idea' }).click();
    await page.getByText('Idea saved in the shared project notes.').waitFor();
    const notes = await fs.readFile(path.join(project.root, 'project-notes.md'), 'utf8');
    assert.match(notes, /## Idea: Device sensitivity/);
    assert.doesNotMatch(notes, /rho:session/);

    await page.getByRole('tab', { name: 'Work' }).click();
    await page.getByText('Run the sensitivity check', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Results' }).click();
    await page.getByRole('button', { name: 'Export run files' }).click();
    await page.getByText(/Partial export \(1 declared output not included\)/).waitFor();
    await page.getByText('not-produced.txt · Not Written').waitFor();
    const resultFile = page.getByRole('button', { name: /outputs\/summary\.csv/ });
    await resultFile.waitFor();
    await resultFile.click();
    await page.getByText('2 rows · 2 cols').waitFor();

    await page.getByRole('button', { name: 'Research', exact: true }).click();
    await page.getByRole('heading', { name: 'Research', exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Results' }).waitFor();
    await page.getByRole('tab', { name: 'Results' }).click();
    await page.getByRole('button', { name: /Open reviews/ }).click();
    const drawer = page.getByRole('complementary', { name: 'Sticky notes panel', exact: true });
    await drawer.waitFor();
    await drawer.getByText('Confirm the sensitivity analysis and its declared outputs.', { exact: true }).waitFor();
    assert.match(await page.locator('body').innerText(), /Confirm the sensitivity analysis and its declared outputs\./);
    await drawer.getByRole('button', { name: 'Close sticky notes board' }).click();
    await drawer.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'Research', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobile = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    assert.ok(mobile.scrollWidth <= mobile.width, `mobile page has no horizontal overflow: ${JSON.stringify(mobile)}`);
    assert.deepEqual(pageErrors, [], 'the page has no uncaught runtime errors');
  } finally {
    await browser.close();
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
