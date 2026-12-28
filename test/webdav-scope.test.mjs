import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { restoreSnapshot, uploadSnapshot } from '../dist/webdav-snapshot.js';

const localOnly = [
  '.rho/plugins/kernel/leases/s-1234567890abcdef.json',
  '.rho/plugins/kernel/leases/s-1234567890abcdef.cfg.json',
  '.rho/plugins/kernel/remote-leases/s-1234567890abcdef.json',
  'nested/.RHO/plugins/Kernel/Remote-Leases/session.json',
  '.mcp.json', '.mcp.json.rho-tmp-123-abcdef01', '.cursor/mcp.json', '.vscode/MCP.JSON',
  '.opencode/opencode.json', '.codex/config.toml', '.codex/auth.json', '.claude.json',
  '.claude/settings.local.json', '.claude/settings.json', '.claude/.credentials.json',
  '.gemini/settings.json', '.gemini/antigravity/mcp_config.json', '.gemini/oauth_creds.json',
  '.cursor/cli-config.json', '.config/opencode/config.json', '.dsh/profiles/desktop/cordis.patch.yml',
  'nested/claude_desktop_config.json', 'nested/.mcp.json.bak', 'webdav.dpapi',
  '.git-credentials', '.envrc', '.pgpass', 'connection.json', 'principals.json', '.env', '.env.local',
  `agent-${'a'.repeat(64)}.json`, 'archive/private.pem', '.ssh/id_ed25519', '.aws/credentials',
];
const portable = [
  'paper.docx', '.rho/docx/history/versions/previous.docx', '.rho/plugins/kernel/checkpoints/model.rds',
  '.rho/plugins/kernel/plots/figure.png', 'analysis/config.toml', 'analysis/settings.json', 'leases/notes.md',
  '.claude/skills/summarize/SKILL.md', '.codex/skills/translate/SKILL.md', 'Zotero/export.ris',
];

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-dav-scope-')));
  t.after(async () => {
    assert.equal(path.dirname(base), await fs.realpath(tmpdir()));
    await fs.rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(base, 'projects'), directory = path.join(base, 'state');
  const project = { root: path.join(root, 'study'), id: '0123456789abcdef' };
  await fs.mkdir(project.root, { recursive: true });
  await fs.mkdir(directory);
  return { state: { root, directory, projects: [project] }, project, signal: new AbortController().signal };
}

test('WebDAV excludes local credentials and kernel reconnect state before writing any block', async t => {
  const { state, project, signal } = await fixture(t);
  for (const name of [...localOnly, ...portable]) {
    const file = path.join(project.root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, localOnly.includes(name) ? 'fixture-private' : 'research');
  }
  let manifest;
  const remote = {
    async loadValidators() {},
    async put(data) {
      assert.equal(data.includes('fixture-private'), false, 'private block reached transport');
      return 'block';
    },
    async publish(data) { manifest = JSON.parse(data); return 'version'; },
  };
  const result = await uploadSnapshot(state, remote, false, signal);
  const expected = ['projects.json', ...portable.map(name => `projects/study-01234567/${name}`)];
  assert.deepEqual(manifest.entries.map(f => f.name).sort(), expected.sort());
  assert(!manifest.dirs.some(d => /\/kernel\/(?:remote-)?leases$/i.test(d)));
  assert(result.skipped > 0);
});

test('restoring an earlier WebDAV snapshot leaves machine credentials and leases behind and reports actual restored counts', async t => {
  const { state, signal } = await fixture(t);
  const entries = [...portable, ...localOnly].map(name => ({
    name: `projects/.env.research-01234567/${name}`, size: 1, chunks: [localOnly.includes(name) ? 'private' : 'public'],
  }));
  const dirs = [...new Set(entries.map(e => path.posix.dirname(e.name)))];
  const remote = {
    versions: [{ id: 'old', files: entries.length, bytes: entries.length }],
    async get(id) {
      if (id === 'old') return Buffer.from(JSON.stringify({ format: 1, dirs, entries }));
      assert.equal(id, 'public', 'private block requested from old snapshot');
      return Buffer.from('x');
    },
  };
  const report = await restoreSnapshot(state, remote, 'old', signal);
  assert.equal(report.files, portable.length);
  assert.equal(report.bytes, portable.length);
  assert.equal(report.skipped, localOnly.length);
  const copy = path.join(report.folder, 'projects', '.env.research-01234567');
  for (const name of portable) assert.equal(await fs.readFile(path.join(copy, name), 'utf8'), 'x');
  for (const name of [...localOnly, '.rho/plugins/kernel/leases', '.rho/plugins/kernel/remote-leases'])
    await assert.rejects(fs.stat(path.join(copy, name)), { code: 'ENOENT' });
});

function memoryRemote() {
  const blocks = new Map();
  return {
    versions: [],
    async loadValidators() {},
    async put(data) {
      assert(!data.includes('fixture-private'), 'private plugin data reached transport');
      const id = `block-${blocks.size}`;
      blocks.set(id, data);
      return id;
    },
    async publish(data, files, bytes) {
      assert(!data.includes('fixture-private'));
      this.manifest = JSON.parse(data);
      this.versions = [{ id: 'snapshot', files, bytes }];
      blocks.set('snapshot', data);
      return 'snapshot';
    },
    async get(id) { return blocks.get(id); },
    json(name) {
      const entry = this.manifest.entries.find(item => item.name === name);
      assert.equal(entry.modified, undefined, 'generated entry must be deterministic');
      return JSON.parse(Buffer.concat(entry.chunks.map(id => blocks.get(id))));
    },
  };
}

test('WebDAV never walks a nested read-only source, even with external projects enabled', async t => {
  const { state, project, signal } = await fixture(t);
  const source = path.join(project.root, 'data', '只读');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'private.csv'), 'fixture-private');
  await fs.writeFile(path.join(project.root, 'data', '只读-notes.txt'), 'keep');
  project.sources = [{ id: 'source', name: '只读', root: source }];
  for (const external of [false, true]) {
    const remote = memoryRemote();
    const report = await uploadSnapshot(state, remote, external, signal);
    assert.equal(report.skipped, 1);
    assert.deepEqual(remote.manifest.entries.map(e => e.name), ['projects/study-01234567/data/只读-notes.txt', 'projects.json']);
    assert(!remote.manifest.dirs.some(d => d.endsWith('/只读')));
    assert.deepEqual(remote.json('projects.json')[0].sources, [{ id: 'source', name: '只读' }]);
  }
});

test('WebDAV includes only a manual plugin inventory and scoped aggregate counts, never replayable receipts', async t => {
  const { state, project, signal } = await fixture(t);
  const external = { id: '1234567890abcdef', root: path.join(path.dirname(state.root), 'external') };
  state.projects.push(external);
  await fs.mkdir(external.root);
  const plugins = path.join(state.directory, 'plugins'), receipts = path.join(plugins, 'receipts');
  await fs.mkdir(receipts, { recursive: true });
  await fs.mkdir(path.join(plugins, 'versions'));
  await fs.writeFile(path.join(plugins, 'versions', 'runtime.js'), 'fixture-private');
  const inventory = { id: 'test.references', name: '@test/references', version: '1.2.3-rc.1', digest: 'a'.repeat(64), enabled: false };
  const privateFields = {
    source: 'C:\\fixture-private\\plugin', market: { url: 'https://fixture-private.example.org' },
    title: 'fixture-private', description: 'fixture-private', manifest: { operations: ['fixture-private'] },
  };
  const registry = path.join(plugins, 'installed.json');
  await fs.writeFile(registry, JSON.stringify([
    { ...inventory, ...privateFields }, { ...inventory, id: '../fixture-private' },
    { ...inventory, version: 'file:fixture-private' }, { ...inventory, name: ['fixture-private'] },
    { ...inventory, enabled: 'fixture-private' }, { ...inventory, digest: 'fixture-private' },
  ]));
  const group = { projectId: project.id, pluginId: inventory.id, packageDigest: inventory.digest, operation: 'import' };
  const rows = [
    { state: 'completed' }, { state: 'completed' }, { state: 'pending' }, { state: 'unknown' },
    { state: 'completed', projectId: external.id }, { state: 'completed', projectId: 'f'.repeat(32) },
    { state: 'completed', operation: 'C:\\fixture-private' }, { state: 'fixture-private' },
    { state: 'completed', pluginId: ['fixture-private'] }, { state: 'completed', packageDigest: 'fixture-private' },
  ];
  for (const [i, row] of rows.entries()) {
    const raw = { ...group, ...row, caller: 'fixture-private', invocationId: 'fixture-private', requestDigest: 'fixture-private',
      input: 'fixture-private', value: 'fixture-private', error: 'fixture-private', delegations: [{ request: 'fixture-private' }] };
    await fs.writeFile(path.join(receipts, `${String(i).padStart(64, '0')}.json`), JSON.stringify(raw));
  }
  const remote = memoryRemote(), name = 'settings/plugin-recovery.json';
  const selected = { ...group, completed: 2, pending: 1, unknown: 1 };
  const reference = { format: 1, mode: 'reference-only', replay: false, installed: [inventory], receiptSummary: [selected] };
  const first = await uploadSnapshot(state, remote, false, signal);
  assert.equal(first.files, 2);
  assert.deepEqual(remote.json(name), reference);
  const restored = await restoreSnapshot(state, remote, first.version, signal);
  assert.deepEqual(await fs.readdir(path.join(restored.folder, 'settings')), ['plugin-recovery.json']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(restored.folder, name), 'utf8')), reference);
  await assert.rejects(fs.stat(path.join(restored.folder, 'plugins')), { code: 'ENOENT' });
  assert.equal((await fs.readdir(receipts)).length, rows.length);
  assert.equal(JSON.parse(await fs.readFile(registry, 'utf8'))[0].source, privateFields.source);
  await uploadSnapshot(state, remote, true, signal);
  assert.deepEqual(remote.json(name), { ...reference, receiptSummary: [
    selected, { ...group, projectId: external.id, completed: 1, pending: 0, unknown: 0 },
  ] });
  await fs.writeFile(registry, '[]');
  await uploadSnapshot(state, remote, false, signal);
  assert.deepEqual(remote.json(name), { ...reference, installed: [] }, 'removed plugins retain historical counts only');
});

test('WebDAV suppresses empty plugin inventories and ignores linked, malformed and out-of-scope receipts', async t => {
  const { state, project, signal } = await fixture(t);
  const plugins = path.join(state.directory, 'plugins'), receipts = path.join(plugins, 'receipts');
  await fs.mkdir(receipts, { recursive: true });
  await fs.writeFile(path.join(plugins, 'installed.json'), '[]');
  const remote = memoryRemote();
  await uploadSnapshot(state, remote, false, signal);
  assert.deepEqual(remote.manifest.entries.map(e => e.name), ['projects.json']);
  const outside = path.join(path.dirname(state.root), 'receipt.json');
  const receipt = { projectId: project.id, pluginId: 'test.references', packageDigest: 'a'.repeat(64), operation: 'import', state: 'pending' };
  await fs.writeFile(outside, JSON.stringify(receipt));
  await fs.link(outside, path.join(receipts, '1'.repeat(64) + '.json'));
  await fs.writeFile(path.join(receipts, '2'.repeat(64) + '.json'), '{"fixture-private"');
  await fs.writeFile(path.join(receipts, '3'.repeat(64) + '.json'), JSON.stringify({ ...receipt, projectId: 'f'.repeat(32) }));
  await fs.writeFile(path.join(receipts, 'temp.json'), JSON.stringify(receipt));
  const result = await uploadSnapshot(state, remote, false, signal);
  assert.equal(result.skipped, 2);
  assert.deepEqual(remote.manifest.entries.map(e => e.name), ['projects.json']);
});
