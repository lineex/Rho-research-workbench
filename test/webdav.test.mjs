import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDav } from './support/webdav-server.mjs';
import { RhoService } from '../dist/server.js';
import { BrowserClient } from '../dist/browser.js';
import { Remote, readConfig } from '../dist/webdav-remote.js';
import { restoreSnapshot } from '../dist/webdav-snapshot.js';

const credentials = url => ({ url, username: 'tester', password: 'fixture-password', passphrase: '独立研究口令-123456', intervalMinutes: 0, includeExternal: false });
async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-dav-')));
  const root = path.join(base, 'projects'), stateDir = path.join(base, 'state');
  await fs.mkdir(root);
  let service;
  const dav = await startDav();
  t.after(async () => {
    await service?.close(); await dav.close();
    assert.equal(path.dirname(base), await fs.realpath(tmpdir()));
    await fs.rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const start = async () => {
    if (service) await service.close();
    service = await new RhoService({ root, stateDir, example: false, coreBinary: '/missing', rscript: '/missing' }).start();
    return new BrowserClient({ url: service.url });
  };
  const client = await start();
  return { client, base, root, stateDir, service, dav, start, config: credentials(dav.url) };
}

test('WebDAV is local-only, rejects embedded credentials, changed destinations, bad passphrases and redirects', async t => {
  const { service, config, client, dav } = await fixture(t);
  const pair = await service.browser.createPairing();
  const grant = await BrowserClient.pair(service.url, pair.code, (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: service.url } }));
  await assert.rejects(new BrowserClient(grant).webdav('status'), e => e.error.kind === 'scope');
  for (const headers of [{ origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
    const res = await fetch(service.url + '/api/browser/webdav/status', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  }
  for (const url of ['http://dav.invalid', 'https://user:pw@dav.invalid', 'https://dav.invalid/?token=abc', 'file:///tmp']) {
    assert.throws(() => readConfig({ ...config, url }), /HTTPS/);
  }
  assert.throws(() => readConfig({ ...config, passphrase: 'tiny' }), /passphrase/);
  assert.throws(() => readConfig({ ...config, url: 'https://elsewhere.invalid', password: '', passphrase: '' }, config), /password/);
  await assert.rejects(client.webdav('test', { ...config, password: 'wrong' }), /401/);
  dav.intercept = (_method, _name, res) => { res.writeHead(302, { location: '/redirect' }); res.end(); return true; };
  await assert.rejects(client.webdav('test', config), /302/);
  assert.equal((await client.webdav('status')).configured, false);
});

test('WebDAV encrypted incremental round trip: live SQLite WAL, Chinese names, old versions, restart and restored Rho project', async t => {
  const { client, stateDir, base, service, dav, start, config } = await fixture(t);
  const p = await client.call('project.create', { name: '项目 甲' });
  const external = path.join(base, 'external'); await fs.mkdir(external);
  await fs.writeFile(path.join(external, 'excluded.txt'), 'external-data');
  await new BrowserClient({ url: service.url, token: service.adminToken }).call('project.open', { path: external });
  await fs.mkdir(path.join(p.root, 'empty'));
  await fs.writeFile(path.join(p.root, '.env'), 'outside-secret');
  await fs.symlink(external, path.join(p.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const manuscript = '论文 2.txt';
  await fs.writeFile(path.join(p.root, manuscript), '第一版秘密内容');
  const big = Buffer.alloc(4 * 1024 * 1024 + 115, 73); big[big.length - 1] = 2;
  await fs.writeFile(path.join(p.root, 'data.bin'), big);
  const db = new DatabaseSync(path.join(p.root, 'data.sqlite'));
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE results(value); INSERT INTO results VALUES ('committed');");
    const saved = await client.webdav('save', config);
    assert.equal(saved.projects, 1); assert.equal(saved.external, 1);
    assert.equal(dav.files.size, 0, 'save only tests server capability');
    assert(!JSON.stringify(saved).includes(config.passphrase)); assert(!JSON.stringify(saved).includes(config.password));
    if (process.platform === 'win32') {
      const disk = await fs.readFile(path.join(stateDir, 'webdav.dpapi'));
      assert(!disk.includes(config.password)); assert(!disk.includes(config.passphrase));
    }
    const one = (await client.webdav('sync')).last;
    assert(one.files > 4); assert(one.uploaded > 3); assert(one.skipped >= 3);
    const before = dav.requests.length;
    const two = (await client.webdav('sync')).last;
    assert.equal(two.uploaded, 0); assert.equal(two.version, one.version);
    assert(!dav.requests.slice(before).some(r => r.method === 'GET' && r.name.startsWith('blocks/')));
    for (const [key, data] of dav.files) {
      assert(!key.includes(manuscript));
      for (const text of [config.passphrase, config.password, manuscript, '第一版秘密内容', 'outside-secret', 'external-data', 'committed']) assert(!data.includes(text));
    }
    await fs.writeFile(path.join(p.root, manuscript), '第二版');
    const three = (await client.webdav('sync')).last;
    assert.equal(three.uploaded, 1); assert.notEqual(three.version, one.version);
    assert.deepEqual((await client.webdav('preview')).versions.map(v => v.id), [three.version, one.version]);
    await assert.rejects(client.webdav('test', { ...config, passphrase: 'wrong passphrase' }), /verification/);
    const copy = (await client.webdav('restore', { id: one.version })).last;
    const projects = JSON.parse(await fs.readFile(path.join(copy.folder, 'projects.json'), 'utf8'));
    assert.equal(projects.length, 1);
    const restored = path.join(copy.folder, projects[0].folder);
    assert.equal(await fs.readFile(path.join(restored, manuscript), 'utf8'), '第一版秘密内容');
    assert.equal(await fs.readFile(path.join(p.root, manuscript), 'utf8'), '第二版');
    assert.deepEqual(await fs.readFile(path.join(restored, 'data.bin')), big);
    assert.deepEqual(await fs.readdir(path.join(restored, 'empty')), []);
    for (const name of ['.env', 'linked', '.rho/service.lock', 'data.sqlite-wal', 'data.sqlite-shm']) await assert.rejects(fs.stat(path.join(restored, name)), { code: 'ENOENT' });
    const snapshot = new DatabaseSync(path.join(restored, 'data.sqlite'), { readOnly: true });
    try { assert.equal(snapshot.prepare('SELECT value FROM results').get().value, 'committed'); } finally { snapshot.close(); }
    const opened = await client.call('project.open', { path: path.relative(saved.root, restored).split(path.sep).join('/') });
    assert.notEqual(opened.id, p.id);
    await client.call('observation.snapshot', { projectId: opened.id });
    db.close();
    const next = await start();
    if (process.platform === 'win32') assert.equal((await next.webdav('preview')).versions.length, 2);
    assert.equal((await next.webdav('forget')).configured, false);
    assert(dav.files.has('index.json'));
  } finally { if (db.isOpen) db.close(); }
});

test('Interrupted uploads retry safely, concurrent publication is conditional and corrupt downloads leave no copy', async t => {
  const { root, client, config, dav } = await fixture(t);
  const p = await client.call('project.create', { name: 'DAV' });
  const file = path.join(p.root, 'paper.md'); await fs.writeFile(file, 'original');
  await client.webdav('save', config);
  const first = (await client.webdav('sync')).last;
  const original = dav.files.get('index.json');
  await fs.writeFile(file, 'edited');
  let failures = 0;
  dav.intercept = (method, name, res) => {
    if (method === 'PUT' && name.startsWith('blocks/')) { failures++; res.writeHead(503); res.end(); return true; }
  };
  await assert.rejects(client.webdav('sync'), /503/);
  assert.equal(failures, 3); assert.equal(dav.files.get('index.json'), original);
  dav.intercept = undefined;
  const stale = await Remote.connect(config, new AbortController().signal, true);
  const synced = (await client.webdav('sync')).last;
  assert.notEqual(synced.version, first.version);
  await assert.rejects(stale.publish(Buffer.from('stale version'), 1, 1), e => e.kind === 'conflict');
  assert.equal((await client.webdav('preview')).versions[0].id, synced.version);
  const remote = await Remote.connect(config, new AbortController().signal);
  const manifest = JSON.parse((await remote.get(first.version, 'versions')).toString());
  const id = manifest.entries.find(f => f.name.endsWith('paper.md')).chunks[0];
  dav.files.get('blocks/' + id)[30] ^= 1;
  await assert.rejects(client.webdav('restore', { id: first.version }), /verification/);
  const latest = JSON.parse((await remote.get(synced.version, 'versions')).toString());
  const current = latest.entries.find(f => f.name.endsWith('paper.md')).chunks[0];
  dav.files.get('blocks/' + current)[30] ^= 1;
  await assert.rejects(client.webdav('sync'), /verification/);
  assert.equal((await client.webdav('preview')).versions[0].id, synced.version);
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
  assert.deepEqual(await fs.readdir(root), ['DAV']);
  for (const name of ['../escape', 'D:/bad', 'bad\\path', 'CON', 'filename:stream', '/absolute']) {
    const remote = { versions: [{ id: 'bad', files: 0, bytes: 0 }], get: async () => Buffer.from(JSON.stringify({ format: 1, dirs: [name], entries: [] })) };
    await assert.rejects(restoreSnapshot({ root }, remote, 'bad', new AbortController().signal), /path/);
  }
});

test('Scheduled sync includes opted-in external projects and restores independently on another workspace', async t => {
  const { client, service, config, base, dav } = await fixture(t);
  const external = path.join(base, 'another drive');
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, '研究笔记.md'), 'cross-workspace');
  await new BrowserClient({ url: service.url, token: service.adminToken }).call('project.open', { path: external });
  let tick;
  const real = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 5 * 60_000) tick = fn;
    return real(fn, ms, ...args);
  });
  await client.webdav('save', { ...config, intervalMinutes: 5, includeExternal: true });
  assert.equal(typeof tick, 'function');
  assert.equal(dav.files.size, 0);
  tick(); tick();
  let status;
  for (let tries = 0; tries < 200; tries++) {
    status = await client.webdav('status');
    if (!status.busy) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(status.error, undefined);
  assert.equal(status.last.action, 'sync');
  assert.equal(dav.requests.filter(r => r.method === 'PUT' && r.name === 'index.json').length, 1);
  const peer = await fixture(t);
  await peer.client.webdav('save', config);
  const [version] = (await peer.client.webdav('preview')).versions;
  assert.equal(version.id, status.last.version);
  const copy = (await peer.client.webdav('restore', { id: version.id })).last;
  assert.equal(path.dirname(copy.folder), peer.root);
  const [item] = JSON.parse(await fs.readFile(path.join(copy.folder, 'projects.json'), 'utf8'));
  assert.equal(await fs.readFile(path.join(copy.folder, item.folder, '研究笔记.md'), 'utf8'), 'cross-workspace');
  const sameScope = await client.webdav('save', { ...config, includeExternal: true });
  assert.equal(sameScope.last.version, version.id, 'disabling the timer preserves the last upload');
  const changedScope = await client.webdav('save', config);
  assert.equal(changedScope.last, undefined, 'a changed scope has not been uploaded yet');
  assert.equal((await client.webdav('preview')).versions[0].id, version.id, 'the original remote copy is preserved');
  assert.equal((await client.webdav('forget')).intervalMinutes, 0);
});
