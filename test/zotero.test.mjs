import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zoteroSearch, zoteroStyles, zoteroCitation } from '../dist/zotero.js';
import { browserMethods, localBrowserPrincipal } from '../dist/browser-access.js';
import { operationRules } from '../dist/operations/definitions.js';
import { validateResponse, responseProblems } from '../dist/contract-runtime.js';

const packet = value => ({ jsonrpc: '2.0', id: 'fixture', result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
const withFetch = async (fetcher, work) => {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { await work(); } finally { globalThis.fetch = original; }
};

test('Zotero search retains pagination and metadata from the MCP text response', async () => {
  await withFetch(async (url, request) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const body = JSON.parse(request.body);
    assert.equal(body.params.name, 'search_library');
    assert.equal(body.params.arguments.offset, 20);
    return Response.json(packet({ results: [{ key: 'ABCD1234', title: 'Unicode 中文 title', creators: 'Example A', date: '2026', DOI: '10.1000/example' }], pagination: { total: 54, hasMore: true } }));
  }, async () => {
    const result = await zoteroSearch('phosphate', 20, 20);
    assert.equal(result.results[0].title, 'Unicode 中文 title');
    assert.equal(result.results[0].doi, '10.1000/example');
    assert.deepEqual(result.pagination, { limit: 20, offset: 20, total: 54, hasMore: true });
  });
});

test('Zotero search preserves structured and missing creators in one valid response', async () => {
  const results = [
    { key: 'ABCD1234', title: 'Joint report', creators: [{ firstName: 'A', lastName: 'Lee' }, { name: '研究组' }] },
    { key: 'ABCD1235', title: 'Anonymous' },
    { key: 'ABCD1236', title: 'Other source', authors: ['B Jones'] },
  ];
  await withFetch(async () => Response.json(packet({ results })), async () => {
    const response = await zoteroSearch('report', 20, 0);
    assert.ok(validateResponse('zotero.search', response), JSON.stringify(responseProblems('zotero.search')));
    assert.deepEqual(response.results.map(row => row.creators), ['A Lee, 研究组', '', 'B Jones']);
  });
});

test('Zotero styles accept SSE and formatted citations accept structured MCP results', async () => {
  await withFetch(async (_url, request) => {
    const body = JSON.parse(request.body);
    if (body.params.name === 'list_citation_styles') return new Response('event: message\ndata: ' + JSON.stringify(packet({ styles: [{ id: 'apa', title: 'APA' }] })) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { citation: '(Example, 2026)' } } });
  }, async () => {
    assert.equal((await zoteroStyles()).styles[0].id, 'apa');
    assert.equal((await zoteroCitation(['ABCD1234'], 'apa', 'citation')).text, '(Example, 2026)');
  });
});

test('malformed Zotero results and provider failures remain errors, and oversized citations are not truncated', async () => {
  await withFetch(async () => Response.json(packet('Unexpected provider text')), async () => {
    await assert.rejects(zoteroSearch('query', 20, 0), error => error.kind === 'invalid');
    await assert.rejects(zoteroStyles(), error => error.kind === 'invalid');
  });
  await withFetch(async () => new Response('unavailable', { status: 503 }), async () => {
    await assert.rejects(zoteroStyles(), error => error.kind === 'unavailable');
  });
  await withFetch(async () => Response.json({ result: { content: [{ type: 'text', text: 'x'.repeat(32001) }] } }), async () => {
    await assert.rejects(zoteroCitation(['ABCD1234'], 'apa', 'bibliography'), error => error.kind === 'limit');
  });
});

test('writing operations belong only to the local browser', () => {
  const local = localBrowserPrincipal('/fixture');
  const writingMethods = ['project.manuscript.read', 'project.manuscript.set', 'zotero.search', 'zotero.styles', 'zotero.citation'];
  for (const method of writingMethods) {
    const rule = operationRules[method];
    assert.ok(rule, method);
    assert.equal(rule.local, true, method);
    assert.equal(rule.paired, false, method);
    assert.equal(rule.agent, 'never', method);
    assert.ok(local.methods.includes(method));
    assert.equal(browserMethods.includes(method), false);
  }
});
