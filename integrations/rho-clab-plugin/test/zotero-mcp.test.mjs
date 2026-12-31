import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { run } from '../host.mjs';
import { executeClabPrompt } from '../lib/acp-bridge.mjs';
import { normalizeZoteroMcpUrl, probeZoteroMcp } from '../lib/zotero-mcp.mjs';

function startMockZoteroMcpServer() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'mcp-session-id': 'mock-z-sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    };

    if (body.method === 'initialize') {
      reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'zotero-integrated-mcp', version: '1.10.0' } });
      return;
    }

    if (body.method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      calls.push({ name, args });
      const textResult = obj => reply({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });

      if (name === 'fulltext_database' && args.action === 'stats') {
        textResult({ action: 'stats', data: { cachedItems: 6750, indexedItems: 6750, totalVectors: 137874, zhVectors: 1940, enVectors: 135934, cachedContentSizeFormatted: '53.15 MB' } });
        return;
      }
      if (name === 'fulltext_database' && args.action === 'search') {
        const q = String(args.query || '').toLowerCase();
        if (q.includes('sepsis') || q.includes('early diagnosis') || q.includes('mortality')) {
          textResult({
            action: 'search',
            query: args.query,
            data: [{ itemKey: 'IPBE6ZUA', snippet: 'Severe sepsis has an estimated annual mortality of 250 000, and early diagnosis reduces mortality.', matchCount: 42 }],
            metadata: { totalMatches: 42 },
          });
        } else {
          textResult({ action: 'search', query: args.query, data: [], metadata: { totalMatches: 0 } });
        }
        return;
      }
      if (name === 'fulltext_database' && args.action === 'get') {
        textResult({
          action: 'get',
          data: [{ itemKey: 'IPBE6ZUA', title: 'Sepsis ML RCT', content: 'Severe sepsis has an estimated annual mortality of 250 000, and early diagnosis reduces mortality in hospitalized patients.' }],
        });
        return;
      }
      if (name === 'semantic_search') {
        const q = String(args.query || '').toLowerCase();
        if (q.includes('quantum')) {
          textResult({ mode: 'semantic', query: args.query, data: [] });
          return;
        }
        textResult({
          mode: 'semantic',
          query: args.query,
          data: [{
            itemKey: 'IPBE6ZUA',
            title: 'Effect of a machine learning-based severe sepsis prediction algorithm: RCT',
            score: 0.78,
            year: 2024,
            itemType: 'journalArticle',
            matchedChunks: [{ chunkId: 62, text: 'Severe sepsis has an estimated annual mortality of 250 000, and early diagnosis reduces mortality.', score: 0.78 }],
          }],
        });
        return;
      }
      if (name === 'search_annotations') {
        textResult({
          metadata: { pagination: { total: 1 } },
          data: [{ id: 'ANN12345', parentKey: 'IPBE6ZUA', parentTitle: 'Sepsis ML RCT', type: 'highlight', pageLabel: '5', content: 'MLA reduced length of stay and mortality.' }],
        });
        return;
      }
      if (name === 'get_collections') {
        textResult({ pagination: { total: 2 }, results: [{ key: '8DMF3B72', name: '顶刊论文', path: '顶刊论文', depth: 0 }, { key: 'P8LQVHYZ', name: '课题', path: '课题', depth: 0 }] });
        return;
      }
      if (name === 'search_library') {
        textResult({ pagination: { total: 6750 }, results: [{ key: 'IPBE6ZUA', itemType: 'journalArticle', title: 'Sepsis ML RCT', creators: 'Shim et al.', date: '2024', DOI: '10.1136/bmj-test' }] });
        return;
      }
      if (name === 'get_item_details') {
        textResult({ key: args.itemKey, title: 'Sepsis ML RCT', creators: [{ firstName: 'A', lastName: 'Shim' }], date: '2024', DOI: '10.1136/bmj-test', publicationTitle: 'BMJ Open' });
        return;
      }
      if (name === 'get_content') {
        textResult({ itemKey: args.itemKey, content: 'Full text preview of Sepsis ML RCT.' });
        return;
      }
      if (name === 'get_annotations') {
        textResult({ data: [{ id: 'ANN12345', type: 'highlight', content: 'Key clinical finding.' }] });
        return;
      }
      if (name === 'get_citation') {
        textResult('Shim A (2024). Sepsis ML RCT. BMJ Open. doi:10.1136/bmj-test.');
        return;
      }
      if (name === 'export_bibliography') {
        textResult('@article{shim2024, title={Sepsis ML RCT}, year={2024}}');
        return;
      }
      if (name === 'write_note') {
        textResult({ ok: true, noteKey: 'NOTE9999', parentKey: args.parentKey || null });
        return;
      }
      textResult({ ok: true });
      return;
    }
    res.writeHead(400);
    res.end();
  });
  return { server, calls };
}

test('normalizeZoteroMcpUrl enforces loopback HTTP / remote HTTPS and rejects credentials', () => {
  assert.equal(normalizeZoteroMcpUrl('http://127.0.0.1:23120/mcp'), 'http://127.0.0.1:23120/mcp');
  assert.equal(normalizeZoteroMcpUrl('disabled'), null);
  assert.throws(() => normalizeZoteroMcpUrl('http://example.com:23120/mcp'));
  assert.throws(() => normalizeZoteroMcpUrl('http://user:pass@127.0.0.1:23120/mcp'));
});

test('Zotero MCP powers knowledge-query, evidence-verify, kb-manage, workspace-inspect, and acp:clab /kb & /verify with ZERO Clab.exe', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-zotero-mcp-'));
  const prevAppData = process.env.APPDATA;
  const prevClabDir = process.env.CLAB_DATA_DIR;
  const prevZotero = process.env.ZOTERO_MCP_URL;
  process.env.APPDATA = dir;
  process.env.CLAB_DATA_DIR = path.join(dir, 'NoClab');

  const mock = startMockZoteroMcpServer();
  mock.server.listen(0, '127.0.0.1');
  await new Promise(r => mock.server.once('listening', r));
  const zUrl = `http://127.0.0.1:${mock.server.address().port}/mcp`;
  process.env.ZOTERO_MCP_URL = zUrl;

  t.after(async () => {
    await new Promise(r => mock.server.close(r));
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    if (prevClabDir === undefined) delete process.env.CLAB_DATA_DIR; else process.env.CLAB_DATA_DIR = prevClabDir;
    if (prevZotero === undefined) delete process.env.ZOTERO_MCP_URL; else process.env.ZOTERO_MCP_URL = prevZotero;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // 0. update-settings accepts /mcp path cleanly
  const savedCfg = await run('update-settings', { zoteroMcpUrl: zUrl, executionEngine: 'standalone' }, { check: false, projectRoot: dir });
  assert.equal(savedCfg.updated, true);
  assert.equal(savedCfg.config.zoteroMcpUrl, zUrl);

  // 1. Probe & status
  const probe = await probeZoteroMcp(zUrl);
  assert.equal(probe.reachable, true);
  assert.equal(probe.cachedItems, 6750);
  assert.equal(probe.totalVectors, 137874);

  const st = await run('status', { probe: true }, { check: false, projectRoot: dir });
  assert.equal(st.zoteroMcp.reachable, true);
  assert.equal(st.standalone.kb.backend, 'zotero-mcp');
  assert.equal(st.standalone.kb.zoteroItems, 6750);

  // 2. knowledge-query uses Zotero MCP (semantic + fulltext + annotations)
  const kb = await run('knowledge-query', { query: 'sepsis mortality prediction', scope: 'all', limit: 6 }, { check: false, projectRoot: dir });
  assert.equal(kb.transport, 'zotero-mcp');
  assert.ok(kb.hits.some(h => h.itemKey === 'IPBE6ZUA' && h.zoteroLink === 'zotero://select/library/items/IPBE6ZUA'));
  assert.ok(kb.hits.some(h => h.provider === 'zotero-mcp-annotation'));

  // 3. evidence-verify checks verbatim quote & fabricated quote against Zotero MCP
  const ev = await run('evidence-verify', {
    claims: [
      { claim: 'Early diagnosis of severe sepsis reduces mortality', quote: 'early diagnosis reduces mortality' },
      { claim: 'Early diagnosis of severe sepsis reduces mortality', quote: 'fabricated non-existent quote 999' },
      { claim: 'Quantum gravity cures arrhythmias' },
    ],
  }, { check: false, projectRoot: dir });
  assert.equal(ev.results[0].status, 'verified');
  assert.equal(ev.results[0].quoteMatched, true);
  assert.equal(ev.results[1].status, 'quote_mismatch');
  assert.equal(ev.results[2].status, 'unverified');

  // 4. kb-manage Zotero actions (collections, item details, annotations, citations, write-note)
  const cols = await run('kb-manage', { action: 'zotero-collections' }, { check: false, projectRoot: dir });
  assert.equal(cols.collections.length, 2);

  const item = await run('kb-manage', { action: 'zotero-item', itemKey: 'IPBE6ZUA' }, { check: false, projectRoot: dir });
  assert.equal(item.paper.itemKey, 'IPBE6ZUA');
  assert.match(String(item.paper.citation), /Shim A/);

  const bib = await run('kb-manage', { action: 'zotero-cite', itemKeys: ['IPBE6ZUA'], format: 'bibtex' }, { check: false, projectRoot: dir });
  assert.match(String(bib.output), /@article\{shim2024/);

  const note = await run('kb-manage', { action: 'zotero-write-note', itemKey: 'IPBE6ZUA', text: 'Synthesized finding' }, { check: false, projectRoot: dir });
  assert.equal(note.ok, true);

  // 5. workspace-inspect(knowledge-status & library) backed by Zotero MCP
  const ks = await run('workspace-inspect', { kind: 'knowledge-status' }, { check: false, projectRoot: dir });
  assert.equal(ks.zoteroMcp.cachedItems, 6750);

  const lib = await run('workspace-inspect', { kind: 'library', limit: 5 }, { check: false, projectRoot: dir });
  assert.equal(lib.engine, 'zotero-mcp');
  assert.equal(lib.papers[0].itemKey, 'IPBE6ZUA');

  // 6. acp:clab /kb and /verify commands run directly against Zotero MCP
  const kbChunks = [];
  await executeClabPrompt({
    session: { cwd: dir, config: { model: 'agent:codex', mode: 'direct', permission: 'plan', reasoning_effort: 'auto', engine: 'standalone' } },
    promptBlocks: [{ type: 'text', text: '/kb sepsis mortality' }],
    signal: new AbortController().signal,
    onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') kbChunks.push(u.content.text); },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  assert.match(kbChunks.join(''), /Sepsis/);

  const verChunks = [];
  await executeClabPrompt({
    session: { cwd: dir, config: { model: 'agent:codex', mode: 'direct', permission: 'plan', reasoning_effort: 'auto', engine: 'standalone' } },
    promptBlocks: [{ type: 'text', text: '/verify early diagnosis reduces mortality' }],
    signal: new AbortController().signal,
    onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') verChunks.push(u.content.text); },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  assert.match(verChunks.join(''), /zotero-mcp|verified|IPBE6ZUA/);
});
