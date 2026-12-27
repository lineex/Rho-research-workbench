import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { RhoService } from '../dist/server.js';
import { serveWeb } from '../dist/web-assets.js';
import { CheckedClient } from './checked-client.mjs';

async function temporaryRoot() {
  return fs.mkdtemp(path.join(path.resolve(tmpdir()), 'rho-application-budgets-'));
}
async function removeTemporaryRoot(root) {
  const parent = path.resolve(tmpdir());
  assert.equal(path.dirname(path.resolve(root)), parent);
  assert.ok(path.basename(root).startsWith('rho-application-budgets-'));
  await fs.rm(root, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 20 : 0, retryDelay: 100 });
}

async function documentsService(root, documents) {
  const config = { root, stateDir: path.join(root, '.service'), plugins: ['documents', 'files'], coreBinary: '/missing', rscript: '/missing', documents };
  const service = await new RhoService(config).start();
  let closing;
  const close = () => closing ??= service.close();
  return { service, config, client: new CheckedClient({ url: service.url, token: service.adminToken }), close };
}

test('application document defaults allow more than 64 retained buffers without losing unsaved work', async t => {
  const root = await temporaryRoot();
  const { config, client, close } = await documentsService(root);
  let reopened;
  t.after(async () => {
    if (reopened?.server.listening) await reopened.close();
    await close();
    await removeTemporaryRoot(root);
  });
  const project = await client.call('project.create', { name: 'retained' });
  const call = (method, args) => client.call(method, { projectId: project.id, ...args });
  const documents = [];
  for (let n = 0; n < 65; n++) documents.push(await call('document.open', { path: `draft-${n}.md` }));
  let last = documents.at(-1);
  last = await call('document.edit', { documentId: last.id, expectedVersion: last.version, edits: [{ from: 0, to: 0, insert: 'Unsaved retained draft' }], undoGroup: 'draft' });
  assert.equal((await call('observation.snapshot', {})).documents.length, 65);
  assert.equal((await call('document.read', { documentId: documents[0].id })).content, '');
  await close();
  reopened = await new RhoService(config).start();
  const c = new CheckedClient({ url: reopened.url, token: reopened.adminToken });
  assert.equal((await c.call('observation.snapshot', { projectId: project.id })).documents.length, 65);
  const retained = await c.call('document.read', { projectId: project.id, documentId: last.id });
  assert.equal(retained.content, 'Unsaved retained draft');
  assert.deepEqual(retained.undo, last.undo);
});

test('an explicit document count budget still rejects excess work and retains existing drafts', async t => {
  const root = await temporaryRoot();
  const { client, close } = await documentsService(root, { maxDocuments: 2 });
  t.after(async () => { await close(); await removeTemporaryRoot(root); });
  const project = await client.call('project.create', { name: 'bounded' });
  const call = (method, args) => client.call(method, { projectId: project.id, ...args });
  const first = await call('document.open', { path: 'first.md' });
  await call('document.open', { path: 'second.md' });
  await assert.rejects(call('document.open', { path: 'third.md' }), e => e.error?.kind === 'limit' && e.error?.details?.maximum === 2);
  assert.equal((await call('document.read', { documentId: first.id })).content, '');
  assert.equal((await call('observation.snapshot', {})).documents.length, 2);
});

test('browser assets above 16 MiB load over HTTP, with a bounded 32 MiB ceiling for GET and HEAD', async t => {
  const root = await temporaryRoot();
  await fs.mkdir(path.join(root, 'assets'));
  const bytes = Buffer.alloc(17 * 1024 * 1024, 97);
  await fs.writeFile(path.join(root, 'assets', 'docx-engine.js'), bytes);
  const over = await fs.open(path.join(root, 'assets', 'over-budget.js'), 'w');
  try { await over.truncate(32 * 1024 * 1024 + 1); } finally { await over.close(); }
  const server = createServer((request, response) => {
    serveWeb(request.url, response, root, request.method === 'HEAD').catch(error => {
      response.writeHead(error.kind === 'limit' ? 413 : 500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ kind: error.kind, details: error.details }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeTemporaryRoot(root);
  });
  const url = `http://127.0.0.1:${server.address().port}/assets/`;
  const head = await fetch(url + 'docx-engine.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const get = await fetch(url + 'docx-engine.js');
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
  const rejected = await fetch(url + 'over-budget.js');
  assert.equal(rejected.status, 413);
  assert.equal((await rejected.json()).details.maximum, 32 * 1024 * 1024);
  assert.equal((await fetch(url + 'over-budget.js', { method: 'HEAD' })).status, 413);
});
