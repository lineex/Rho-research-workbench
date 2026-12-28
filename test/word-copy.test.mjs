import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { RhoService } from '../dist/server.js';
import { RhoClient } from '../dist/client.js';
import { BrowserClient } from '../dist/browser.js';

test('legacy DOC conversion requires local confirmation, an ordinary project DOC and a new destination', async t => {
  const scratch = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(path.join(scratch, 'rho-word-guards-'));
  const service = await new RhoService({ root, stateDir: path.join(root, '.state'), plugins: ['documents', 'files'],
    example: false, coreBinary: '/missing', rscript: '/missing', port: 0 }).start();
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(await fs.realpath(root)), scratch);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const admin = new RhoClient({ url: service.url, token: service.adminToken });
  const project = await admin.call('project.create', { name: 'Test' });
  const input = { projectId: project.id, path: '稿件.doc', confirmed: true };
  const original = Buffer.from('d0cf11e0a1b11ae1', 'hex');
  await fs.writeFile(path.join(project.root, input.path), original);
  await fs.writeFile(path.join(project.root, '稿件.rho.docx'), 'Existing copy');
  await fs.writeFile(path.join(project.root, 'text.doc'), 'Not a Word file');
  async function check(kind, params = {}, headers = {}) {
    const res = await fetch(service.url + '/api/rho/docx/convert', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: service.url, ...headers },
      body: JSON.stringify({ ...input, ...params }),
    });
    assert.equal(res.ok, false);
    assert.equal((await res.json()).error.kind, kind);
  }
  await check('origin', {}, { origin: 'https://example.invalid' });
  await check('origin', {}, { 'sec-fetch-site': 'cross-site' });
  await check('invalid', { confirmed: false });
  await check('invalid', { destination: 'new.docx' });
  const pair = await service.browser.createPairing();
  const grant = await BrowserClient.pair(service.url, pair.code, (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: service.url } }));
  await check('scope', {}, { authorization: 'Bearer ' + grant.token });
  for (const file of ['../draft.doc', 'D:/draft.doc', '.rho/draft.doc', 'x/.git/draft.doc', '@x/draft.doc', 'draft.doc:stream']) {
    await check('scope', { path: file });
  }
  await check('invalid', { path: '稿件.rho.docx' });
  await check('invalid', { path: 'text.doc' });
  await check('conflict');
  if (process.platform === 'win32') {
    const marked = path.join(project.root, 'downloaded.doc');
    await fs.writeFile(marked, original);
    await fs.writeFile(marked + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
    await check('scope', { path: 'downloaded.doc' });
    await assert.rejects(fs.stat(path.join(project.root, 'downloaded.rho.docx')), { code: 'ENOENT' });
  }
  assert.deepEqual(await fs.readFile(path.join(project.root, input.path)), original);
  assert.equal(await fs.readFile(path.join(project.root, '稿件.rho.docx'), 'utf8'), 'Existing copy');
});
