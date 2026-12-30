import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { launchCaptureBrowser } from '../dist/capture/browser.js';
import { RhoService } from '../dist/server.js';
import { CheckedClient } from './checked-client.mjs';

test('Clab panel recovers from a failed probe and keeps collaboration controls after rerenders', { timeout: 30000 }, async t => {
  const { browser } = await launchCaptureBrowser('auto');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    let offline = true;
    window.rho = {
      language: 'zh-CN',
      async call(operation) {
        if (operation === 'status' && offline) {
          offline = false;
          throw new Error('Probe interrupted');
        }
        return { state: 'completed', value: { configured: false } };
      },
    };
  });
  await page.goto(new URL('../integrations/rho-clab-plugin/view.html', import.meta.url).href);
  await expect(page.locator('#flash')).toHaveText('Probe interrupted');
  await page.locator('#btn-refresh').click();
  await expect(page.locator('#flash')).toBeHidden();
  await expect(page.locator('#main .card').first()).toBeVisible();
  await page.locator('[data-tab="collaborate"]').click();
  await page.locator('[data-mode="review"]').click();
  await expect(page.locator('#main')).toContainText('选择参与成员 (1–4)');
  await page.locator('#lang-en').click();
  await page.locator('[data-mode="blind-review"]').click();
  await expect(page.locator('#main')).toContainText('Select agents (2–4)');
  await expect(page.locator('#status-pills')).toContainText('Read-only plan lock');
  assert.deepEqual(errors, []);
});

// Two uncompressed RGB pages, red 3×2 and blue 4×2. The second page has a
// different width so redisplaying page one cannot pass the paging check.
const stack = Buffer.from('SUkqAAgAAAAKAAABBAABAAAAAwAAAAEBBAABAAAAAgAAAAIBAwADAAAAhgAAAAMBAwABAAAAAQAAAAYBAwABAAAAAgAAABEBBAABAAAAjAAAABUBAwABAAAAAwAAABYBBAABAAAAAgAAABcBBAABAAAAEgAAABwBAwABAAAAAQAAAKgAAAAIAAgACAD/AAD/AAD/AAD/AAD/AAD/AAAAAElJKgAIAAAACgAAAQQAAQAAAAQAAAABAQQAAQAAAAIAAAACAQMAAwAAACYBAAADAQMAAQAAAAEAAAAGAQMAAQAAAAIAAAARAQQAAQAAACwBAAAVAQMAAQAAAAMAAAAWAQQAAQAAAAIAAAAXAQQAAQAAABgAAAAcAQMAAQAAAAEAAAAAAAAACAAIAAgAAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AAAAAAAAAAAAAAAA', 'base64');
const eps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 36 36\n%%EndComments\n0 1 0 setrgbcolor 0 0 36 36 rectfill\nshowpage\n%%EOF\n';

test('Workbench opens two TIFF pages and EPS, then inserts Zotero text into the Markdown editor', { timeout: 85000 }, async t => {
  const { browser } = await launchCaptureBrowser('auto');
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-extensions-')));
  const service = new RhoService({ root, stateDir: path.join(root, 'state'), example: false, coreBinary: '/missing' });
  t.after(async () => {
    await browser.close();
    await service.close({ stopSessions: true });
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = path.join(root, 'Example');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'stack.tiff'), stack);
  await fs.writeFile(path.join(project, 'square.eps'), eps);
  await fs.writeFile(path.join(project, 'draft.md'), '# Original draft\n');
  await service.start();
  const client = new CheckedClient({ url: service.url, token: service.adminToken });
  const { id: projectId } = await client.call('project.open', { path: 'Example' });
  await client.call('composition.apply', {
    projectId, compositionId: 'workspace', changeId: 'seed-files', expectedVersion: 0,
    operations: [{ op: 'replace', rootId: 'root', nodes: [
      { id: 'root', kind: 'group', children: ['files'] },
      { id: 'files', kind: 'view', component: 'rho.files', version: '1', props: { title: 'Files' }, bindings: {} },
    ] }],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const calls = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => localStorage.setItem('rho.language.v1', 'en'));
  await page.route('**/api/v2/zotero.*', route => {
    const input = route.request().postDataJSON();
    const method = new URL(route.request().url()).pathname.split('.').at(-1);
    calls.push({ method, input });
    const value = {
      styles: { styles: [{ id: 'test/apa', title: 'Test APA' }] },
      search: { results: [{ key: 'TEST1234', title: 'Bicycle counts' }], pagination: { offset: 0, limit: 20, hasMore: false } },
      citation: { text: input.mode === 'citation' ? '(Smith, 2026)' : 'Smith. Bicycle counts. 2026.' },
    }[method];
    return route.fulfill({ json: { ok: true, value } });
  });
  await page.goto(`${service.url}/#project=${projectId}&page=studio&workspace=workspace&panel=none`);
  async function open(name) {
    const files = page.getByRole('tabpanel', { name: 'Files' });
    if (!await files.isVisible()) await page.getByRole('tab', { name: /^Files/ }).first().click();
    await files.getByRole('button', { name }).click();
  }
  async function image(width, rgb) {
    await expect.poll(() => page.evaluate(() => {
      const error = document.querySelector('[data-rho-view-state="error"]');
      const img = [...document.querySelectorAll('figure[data-rho-view-state="ready"] img')].find(el => el.offsetWidth && el.naturalWidth);
      if (!img) return error?.textContent;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [img.naturalWidth, ...ctx.getImageData(1, 1, 1, 1).data.slice(0, 3)];
    }), { timeout: 18000 }).toEqual([width, ...rgb]);
  }
  await open(/^stack/);
  await image(3, [255, 0, 0]);
  await page.getByRole('button', { name: 'Next TIFF page' }).click();
  await image(4, [0, 0, 255]);
  await page.getByRole('button', { name: 'Previous TIFF page' }).click();
  await image(3, [255, 0, 0]);
  await open(/^square/);
  await image(48, [0, 255, 0]);
  await open(/^draft/);
  await page.locator('.rho-md-cite-toggle:visible').click();
  const panel = page.locator('.rho-md-citation-panel');
  await panel.getByRole('searchbox').fill('Bicycle');
  await panel.getByRole('button', { name: 'Search' }).click();
  await panel.getByRole('checkbox', { name: 'Select Bicycle counts' }).check();
  await panel.getByRole('button', { name: 'Insert citation' }).click();
  const editor = page.locator('.cm-content:visible');
  await expect(editor).toContainText('(Smith, 2026)');
  await panel.getByRole('button', { name: 'Insert bibliography' }).click();
  await expect(editor).toContainText('Smith. Bicycle counts. 2026.');
  await expect(editor).toContainText('Original draft');
  await expect(editor).toContainText('## References');
  assert.deepEqual(calls.map(c => c.method), ['styles', 'search', 'citation', 'citation']);
  assert.equal(calls[1].input.q, 'Bicycle');
  assert.deepEqual(calls.slice(2).map(c => c.input), ['citation', 'bibliography'].map(mode =>
    ({ projectId, itemKeys: ['TEST1234'], style: 'test/apa', mode })));
  assert.deepEqual(errors, []);
});
