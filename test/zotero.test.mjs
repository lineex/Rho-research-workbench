import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserClient } from '../dist/browser.js';
import { RhoClient } from '../dist/client.js';
import { zoteroAnalysisPage, zoteroCitation, zoteroCollections, zoteroDetails, zoteroExport, zoteroImportAttachment, zoteroSearch, zoteroStyles } from '../dist/zotero.js';
import { browserMethods, localBrowserPrincipal } from '../dist/browser-access.js';
import { operationRules } from '../dist/operations/definitions.js';
import { validateResponse, responseProblems } from '../dist/contract-runtime.js';

const packet = value => ({ jsonrpc: '2.0', id: 'fixture', result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
const withFetch = async (fetcher, work) => {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { await work(); } finally { globalThis.fetch = original; }
};

test('browser and Agent timeouts cover Zotero work without extending unrelated calls or overriding cancellation', async t => {
  const budgets = [];
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => { budgets.push(ms); return new AbortController().signal; });
  const connection = { url: 'http://127.0.0.1/', token: 'test' };
  await withFetch(async (_url, init) => {
    if (JSON.parse(init.body).explicit) assert.equal(init.signal, controller.signal);
    return Response.json({ ok: true, value: {} });
  }, async () => {
    const browser = new BrowserClient(connection);
    for (const client of [browser, new RhoClient(connection)]) {
      for (const method of ['zotero.search', 'zotero.export', 'zotero.analysis.page', 'project.list']) await client.call(method, {});
      assert.deepEqual(budgets.splice(0), [45000, 90000, 110000, 30000]);
    }
    await browser.call('zotero.analysis.page', { explicit: true }, controller.signal);
    assert.equal(budgets.length, 0);
  });
});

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

test('Zotero collection, item, export and attachment operations map bounded MCP results', async () => {
  const calls = [];
  await withFetch(async (_url, request) => {
    const body = JSON.parse(request.body), args = body.params.arguments;
    calls.push([body.params.name, args]);
    if (body.params.name === 'get_collections') return Response.json(packet({ collections: [{ key: 'COLL1234', name: 'Review', itemCount: 14 }], pagination: { total: 1, hasMore: false } }));
    if (body.params.name === 'get_subcollections') return Response.json(packet({ subcollections: [{ key: 'SUBC0001', name: 'Nested' }], pagination: { total: 1, hasMore: false } }));
    if (body.params.name === 'get_item_details') return Response.json(packet({ key: args.itemKey, itemType: 'journalArticle', fields: { title: 'Study', abstractNote: 'Structured abstract', DOI: '10.1000/x' }, attachments: [{ key: 'FILE1234', title: 'study.pdf', contentType: 'application/pdf', linkMode: 'imported_file' }] }));
    if (body.params.name === 'export_bibliography') return Response.json(packet({ text: '@article{study2026}' }));
    if (body.params.name === 'write_item') return Response.json(packet({ key: 'FILE1234', title: 'study.pdf' }));
    return Response.json(packet({}));
  }, async () => {
    const collections = await zoteroCollections(20, 0);
    const nested = await zoteroCollections(20, 0, 'COLL1234');
    const details = await zoteroDetails('ABCD1234');
    const exported = await zoteroExport(['ABCD1234'], 'bibtex');
    const imported = await zoteroImportAttachment('D:/fixture/study.pdf', 'ABCD1234', 'imported_file');
    assert.equal(collections.collections[0].name, 'Review');
    assert.equal(collections.collections[0].parentKey, '');
    assert.ok(validateResponse('zotero.collections', collections), JSON.stringify(responseProblems('zotero.collections')));
    assert.deepEqual(nested.collections[0], { key: 'SUBC0001', name: 'Nested', parentKey: 'COLL1234', itemCount: null });
    assert.equal(details.item.abstract, 'Structured abstract');
    assert.equal(details.item.abstractKnown, true);
    assert.equal(details.coverage.attachmentCount, 1);
    assert.ok(validateResponse('zotero.details', details), JSON.stringify(responseProblems('zotero.details')));
    assert.equal(exported.text, '@article{study2026}');
    assert.deepEqual(imported, { imported: true, itemKey: 'FILE1234', title: 'study.pdf', linkMode: 'imported_file' });
  });
  assert.deepEqual(calls.map(([name]) => name), ['get_collections', 'get_subcollections', 'get_item_details', 'export_bibliography', 'write_item']);
  assert.equal(calls[0][1].mode, 'standard');
  assert.equal(calls[1][1].collectionKey, 'COLL1234');
  assert.equal(calls.at(-1)[1].parentItemKey, 'ABCD1234');
});

test('large Zotero library searches have a longer timeout than detail calls', async () => {
  await withFetch(async () => { throw new DOMException('fixture', 'TimeoutError'); }, async () => {
    await assert.rejects(zoteroSearch('study', 10, 0), error => error.kind === 'unavailable' && error.details.timeoutMs === 30_000);
    await assert.rejects(zoteroDetails('ABCD1234'), error => error.kind === 'unavailable' && error.details.timeoutMs === 8_000);
  });
});

test('MCP CSL-JSON arrays survive text frame parsing', async () => {
  const items = [{ type: 'article-journal', title: '中文', id: 'A' }];
  await withFetch(async () => Response.json(packet(items)), async () => {
    const result = await zoteroExport(['ABCD1234'], 'csljson');
    assert.deepEqual(JSON.parse(result.text), items);
  });
});

const missingBBT = () => Response.json({ jsonrpc: '2.0', id: 'fixture', error: { code: -32000, message: 'Better BibTeX JSON-RPC unavailable' } });

test('without Better BibTeX, native export reads only the selected item paths in order for all four formats', async () => {
  const keys = ['ABCD1234', 'ABCD1235'];
  const previous = process.env.RHO_ZOTERO_MCP_URL;
  delete process.env.RHO_ZOTERO_MCP_URL;
  try {
    for (const format of ['bibtex', 'biblatex', 'csljson', 'cslyaml']) {
      const calls = [];
      await withFetch(async (url, options) => {
        if (options.method === 'POST') return missingBBT();
        calls.push(url.href);
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        const key = url.pathname.split('/').at(-1);
        return format.startsWith('bib')
          ? new Response(`@article{article,\n  title={Study ${key}}\n}`)
          : Response.json([{ id: `http://zotero.org/users/local/test/items/${key}`, type: 'article-journal', title: `Study ${key}` }]);
      }, async () => {
        const result = await zoteroExport(keys, format);
        assert.ok(validateResponse('zotero.export', result));
        assert.deepEqual(calls, keys.map(key => `http://127.0.0.1:23119/api/users/0/items/${key}?format=${format === 'cslyaml' ? 'csljson' : format}`));
        if (format.startsWith('bib')) {
          assert.equal(result.text.match(/^@article\{/gm).length, 2);
          assert.match(result.text, /@article\{article_ABCD1235,/);
        } else {
          const records = format === 'csljson' ? JSON.parse(result.text)
            : result.text.trim().split('\n').slice(1).map(line => JSON.parse(line.replace(/^  - /, '')));
          assert.deepEqual(records.map(item => item.title), keys.map(key => `Study ${key}`));
        }
      });
    }
    await withFetch(async (_url, options) => options.method === 'POST' ? missingBBT() : Response.json([]), async () => {
      await assert.rejects(zoteroExport(keys, 'csljson'), error => error.kind === 'invalid');
    });
    process.env.RHO_ZOTERO_MCP_URL = 'http://127.0.0.1:19000/mcp';
    const calls = [];
    await withFetch(async url => { calls.push(url.href); return missingBBT(); }, async () => {
      await assert.rejects(zoteroExport(keys, 'bibtex'), error => error.kind === 'unavailable');
      assert.deepEqual(calls, [process.env.RHO_ZOTERO_MCP_URL]);
    });
  } finally {
    if (previous === undefined) delete process.env.RHO_ZOTERO_MCP_URL;
    else process.env.RHO_ZOTERO_MCP_URL = previous;
  }
});

test('a malformed or non-advancing library page cannot signal completion or loop forever', async () => {
  for (const page of [{}, { results: [], pagination: { hasMore: true } }]) {
    await withFetch(async () => Response.json(packet(page)), async () => {
      await assert.rejects(zoteroAnalysisPage(30, 0), error => error.kind === 'invalid');
    });
  }
});

test('Zotero metadata preserves long abstracts and does not count a preview as the full attachment list', async () => {
  const abstractNote = '研究摘要'.repeat(4000) + '🔬end';
  const record = { key: 'ABCD1234', title: 'Study', abstractNote,
    attachments: Array.from({ length: 101 }, (_, i) => ({ key: `ZZ${String(i).padStart(6, '0')}`, title: 'Attachment' })) };
  await withFetch(async (_, request) => Response.json(packet(JSON.parse(request.body).params.name === 'search_library'
    ? { results: [{ key: record.key }] } : record)), async () => {
    const result = await zoteroAnalysisPage(30, 0);
    assert.equal(result.items[0].abstract, abstractNote);
    assert.equal(result.coverage.attachmentCount, 101);
    assert.ok(validateResponse('zotero.analysis.page', result));
    assert.equal((await zoteroDetails(record.key)).item.abstract, abstractNote);
    await assert.rejects(zoteroDetails('ZZZZ1234'), /matching key/);
  });
});

test('metadata analysis pages are paginated, report abstract and attachment coverage, and retain failed detail rows', async () => {
  let detailCalls = 0;
  await withFetch(async (_url, request) => {
    const body = JSON.parse(request.body), args = body.params.arguments;
    if (body.params.name === 'search_library') {
      assert.equal(args.limit, 3, 'two requested entries plus one continuation sentinel');
      assert.equal(Object.hasOwn(args, 'q'), false, 'an empty library query omits q and enumerates the library');
      return Response.json(packet({ results: [
        { key: 'ABCD1234', title: 'Study A', creators: ['A Lee'], itemType: 'journalArticle' },
        { key: 'ABCD1235', title: 'Study B', creators: ['B Lee'], itemType: 'journalArticle' },
        { key: 'ABCD1236', title: 'Study C', creators: ['C Lee'], itemType: 'journalArticle' },
      ], pagination: { total: 3, hasMore: false } }));
    }
    detailCalls++;
    if (args.itemKey === 'ABCD1235') throw new Error('fixture detail failure');
    return Response.json(packet({ key: args.itemKey, title: 'Detailed ' + args.itemKey, abstractNote: args.itemKey === 'ABCD1234' ? 'Abstract A' : '', attachments: args.itemKey === 'ABCD1234' ? [{ key: 'ATTACH123', title: 'a.pdf' }] : [] }));
  }, async () => {
    const result = await zoteroAnalysisPage(2, 0);
    assert.equal(result.items.length, 2);
    assert.equal(result.pagination.hasMore, true);
    assert.equal(result.pagination.nextOffset, 2);
    assert.equal(result.coverage.itemsWithAbstract, 1);
    assert.equal(result.coverage.itemsWithoutAbstract, 0);
    assert.equal(result.coverage.itemsAbstractUnknown, 1);
    assert.equal(result.coverage.attachmentCountsKnown, 1);
    assert.deepEqual(result.coverage.detailsFailures, ['ABCD1235']);
    assert.equal(result.coverage.attachmentReadability, 'not-checked');
    assert.ok(validateResponse('zotero.analysis.page', result), JSON.stringify(responseProblems('zotero.analysis.page')));
  });
  assert.equal(detailCalls, 2);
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

test('read-only Zotero search and citation are granted to a connected Agent; attachment import stays local-person only', () => {
  const local = localBrowserPrincipal('/fixture');
  const agentMethods = ['zotero.search', 'zotero.styles', 'zotero.citation', 'zotero.collections', 'zotero.details', 'zotero.export', 'zotero.analysis.page'];
  for (const method of agentMethods) {
    const rule = operationRules[method];
    assert.ok(rule, method);
    assert.equal(rule.local, true, method);
    assert.equal(rule.paired, false, method);
    assert.equal(rule.agent, 'default', method);
    assert.ok(local.methods.includes(method));
    assert.equal(browserMethods.includes(method), false);
  }
  assert.equal(operationRules['zotero.import'].agent, 'never');
  assert.equal(operationRules['zotero.import'].local, true);
  assert.equal(operationRules['zotero.import'].paired, false);
});
