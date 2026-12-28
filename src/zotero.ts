import { randomUUID } from 'node:crypto';
import { Fault, requireThat } from '@rho-workspace/plugin-contracts';

const defaultEndpoint = 'http://127.0.0.1:23120/mcp';
const responseLimit = 2 * 1024 * 1024;
const exportLimit = 4 * 1024 * 1024;
const citationLimit = 32_000;

function endpoint() {
  const value = process.env.RHO_ZOTERO_MCP_URL || defaultEndpoint;
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Fault('invalid', 'RHO_ZOTERO_MCP_URL must be a valid loopback MCP URL.'); }
  requireThat(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase()) && !url.username && !url.password, 'scope', 'Zotero MCP connections are limited to this machine.');
  requireThat(url.pathname === '/mcp' && !url.search && !url.hash, 'invalid', 'The Zotero MCP endpoint must use the /mcp path.');
  return url;
}

async function responseText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > responseLimit) {
        await reader.cancel();
        throw new Fault('limit', 'The Zotero MCP response exceeded the 2 MiB limit.', { limit: 'zotero.responseBytes', maximum: responseLimit });
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(bytes);
  let at = 0;
  for (const chunk of chunks) { joined.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(joined);
}

function parseFrame(raw: string, eventStream: boolean): any {
  if (!eventStream) {
    try { return JSON.parse(raw); }
    catch { throw new Fault('invalid', 'Zotero MCP returned invalid JSON.'); }
  }
  for (const block of raw.split(/\r?\n\r?\n/).reverse()) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try { return JSON.parse(data); } catch { /* try the previous event frame */ }
  }
  throw new Fault('invalid', 'Zotero MCP returned no JSON-RPC response frame.');
}

async function callTool(name: string, args: Record<string, unknown>) {
  // A cold text search over a large library can take longer than a detail lookup.
  const timeoutMs = name === 'search_library' || name === 'export_bibliography' ? 30_000 : 8_000;
  const abort = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(endpoint(), {
      method: 'POST', redirect: 'error', signal: abort,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new Fault('unavailable', timedOut ? `Zotero MCP did not respond within ${timeoutMs / 1000} seconds.` : 'Zotero MCP is not reachable at its local endpoint.', { endpoint: endpoint().origin, timeoutMs });
  }
  if (!response.ok) throw new Fault('unavailable', `Zotero MCP returned HTTP ${response.status}.`, { status: response.status });
  const raw = await responseText(response);
  const packet = parseFrame(raw, (response.headers.get('content-type') ?? '').includes('text/event-stream'));
  if (packet.error) throw new Fault('unavailable', String(packet.error.message ?? 'Zotero MCP returned an error.').slice(0, 1000), { code: packet.error.code });
  const result = packet.result;
  requireThat(result && typeof result === 'object', 'invalid', 'Zotero MCP returned an empty result.');
  if (result.isError) {
    const detail = Array.isArray(result.content) ? result.content.map((part: any) => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n') : '';
    throw new Fault('unavailable', detail.slice(0, 1000) || 'Zotero could not complete this request.');
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = content.map((part: any) => typeof part?.text === 'string' ? part.text : '').filter(Boolean);
  if (!texts.length) return '';
  const text = texts.join('\n');
  try { return JSON.parse(text); } catch { return text; }
}

const cleanText = (value: unknown, maximum = 2000) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, maximum) : '';

function creatorNames(value: unknown) {
  if (!Array.isArray(value)) return cleanText(value, 1500);
  return cleanText(value.map(person => {
    if (typeof person === 'string') return person;
    return cleanText(person?.name) || [cleanText(person?.firstName), cleanText(person?.lastName)].filter(Boolean).join(' ');
  }).filter(Boolean).join(', '), 1500);
}

export async function zoteroSearch(q: string, limit: number, offset: number, collection?: string) {
  const raw = await callTool('search_library', { q: q.trim(), limit, offset, mode: 'preview', ...(collection ? { collection } : {}) });
  const value = raw;
  requireThat(value && typeof value === 'object' && (Array.isArray(value.results) || Array.isArray(value.items)), 'invalid', 'Zotero returned an invalid search result.');
  const rows = Array.isArray(value?.results) ? value.results : Array.isArray(value?.items) ? value.items : [];
  return {
    results: rows.slice(0, limit).map((item: any) => ({
      key: cleanText(item?.key ?? item?.itemKey, 128), title: cleanText(item?.title, 1000),
      creators: creatorNames(item?.creators) || creatorNames(item?.authors),
      date: cleanText(item?.date ?? item?.year, 80), publicationTitle: cleanText(item?.publicationTitle ?? item?.journal, 500), doi: cleanText(item?.DOI ?? item?.doi, 200), itemType: cleanText(item?.itemType, 100),
    })).filter((item: any) => /^[A-Z0-9]{8}$/.test(item.key) && item.title),
    pagination: {
      limit, offset,
      total: Number.isSafeInteger(value?.pagination?.total) ? Math.max(0, value.pagination.total) : rows.length,
      hasMore: typeof value?.pagination?.hasMore === 'boolean' ? value.pagination.hasMore : rows.length >= limit,
    },
  };
}

function itemValue(value: any) {
  return value?.item && typeof value.item === 'object' ? value.item : value;
}

function itemFields(value: any) {
  const item = itemValue(value);
  return item?.fields && typeof item.fields === 'object' ? item.fields : item?.data && typeof item.data === 'object' ? item.data : item;
}

function itemSummary(value: any, detailsKnown = false) {
  const item = itemValue(value), fields = itemFields(item);
  // The entire MCP response is already bounded. A second preview-length cap
  // would silently truncate long abstracts in full-library searches and JSONL.
  const abstract = cleanText(fields?.abstractNote ?? fields?.abstract ?? item?.abstract, responseLimit);
  const abstractKnown = detailsKnown
    || Object.hasOwn(fields ?? {}, 'abstractNote')
    || Object.hasOwn(fields ?? {}, 'abstract')
    || Object.hasOwn(item ?? {}, 'abstract');
  const attachments = item?.attachments ?? item?.attachmentItems ?? item?.children;
  const attachmentRows = Array.isArray(attachments) ? attachments : null;
  return {
    key: cleanText(item?.key ?? item?.itemKey, 128),
    title: cleanText(fields?.title ?? item?.title, 1000),
    creators: creatorNames(item?.creators ?? fields?.creators ?? item?.authors),
    date: cleanText(fields?.date ?? item?.date ?? item?.year, 80),
    publicationTitle: cleanText(fields?.publicationTitle ?? fields?.journal ?? item?.publicationTitle, 500),
    doi: cleanText(fields?.DOI ?? fields?.doi ?? item?.DOI ?? item?.doi, 200),
    itemType: cleanText(item?.itemType ?? fields?.itemType ?? item?.type, 100),
    abstract,
    abstractAvailable: abstract.length > 0,
    abstractKnown,
    attachments: attachmentRows?.map((attachment: any) => ({
      key: cleanText(attachment?.key ?? attachment?.itemKey, 128),
      title: cleanText(attachment?.title ?? attachment?.filename, 500),
      contentType: cleanText(attachment?.contentType ?? attachment?.mimeType, 200),
      linkMode: cleanText(attachment?.linkMode, 80),
    })) ?? null,
  };
}

export async function zoteroCollections(limit = 100, offset = 0, parentCollection?: string) {
  const raw = parentCollection
    ? await callTool('get_subcollections', { collectionKey: parentCollection, limit: limit + 1, offset })
    : await callTool('get_collections', { limit: limit + 1, offset, mode: 'standard' });
  const value = raw && typeof raw === 'object' ? raw : {};
  const rows = Array.isArray(value.collections) ? value.collections
    : Array.isArray(value.subcollections) ? value.subcollections
      : Array.isArray(value.results) ? value.results : Array.isArray(value.items) ? value.items : [];
  const selected = rows.slice(0, limit);
  const total = Number.isSafeInteger(value.pagination?.total) ? Math.max(0, value.pagination.total) : null;
  const hasMore = rows.length > limit || (total !== null && offset + selected.length < total)
    || (Number.isSafeInteger(value.pagination?.nextOffset) && value.pagination.nextOffset > offset)
    || (typeof value.pagination?.hasMore === 'boolean' && value.pagination.hasMore);
  return {
    collections: selected.map((row: any) => ({
      key: cleanText(row?.key ?? row?.collectionKey, 128),
      name: cleanText(row?.name ?? row?.title, 500),
      parentKey: cleanText(row?.parentKey ?? row?.parentCollection ?? parentCollection, 128),
      itemCount: Number.isSafeInteger(row?.itemCount) && row.itemCount >= 0 ? row.itemCount : null,
    })).filter((row: any) => /^[A-Z0-9]{8}$/.test(row.key) && row.name),
    pagination: { limit, offset, total, hasMore },
  };
}

export async function zoteroDetails(itemKey: string) {
  const raw = await callTool('get_item_details', { itemKey, mode: 'standard' });
  requireThat(raw && typeof raw === 'object', 'invalid', 'Zotero returned invalid item details.');
  const item = itemSummary(raw, true);
  requireThat(/^[A-Z0-9]{8}$/.test(item.key) && item.key === itemKey && item.title, 'invalid', 'Zotero returned item details without a matching key and title.');
  return { item, coverage: { detailsAvailable: true, abstractAvailable: item.abstractAvailable, attachmentsReported: item.attachments !== null, attachmentCount: item.attachments?.length ?? null, attachmentReadability: 'not-checked' } };
}

type BibliographyFormat = 'biblatex' | 'bibtex' | 'csljson' | 'cslyaml';

function checkExportSize(bytes: number) {
  requireThat(bytes <= exportLimit, 'limit', 'The bibliography export exceeds 4 MiB.', { limit: 'zotero.exportBytes', maximum: exportLimit });
}

// The MCP exporter needs Better BibTeX. Zotero Desktop also ships native translators.
// Use single-item paths: some desktop versions ignore itemKey on the list endpoint.
async function nativeExport(itemKeys: string[], format: BibliographyFormat) {
  const signal = AbortSignal.timeout(45_000);
  const translator = format === 'cslyaml' ? 'csljson' : format;
  const entries: string[] = [];
  const bibKeys = new Set<string>();
  let bytes = 0;
  for (const key of itemKeys) {
    requireThat(/^[A-Z0-9]{8}$/.test(key), 'invalid', 'Invalid Zotero export item key.');
    const url = new URL(`http://127.0.0.1:23119/api/users/0/items/${key}`);
    url.searchParams.set('format', translator);
    let text: string;
    try {
      const response = await fetch(url, { method: 'GET', redirect: 'error', signal });
      requireThat(response.ok, 'unavailable', `Zotero Desktop could not export the selected item (HTTP ${response.status}). Enable its local API or install Better BibTeX.`);
      text = (await responseText(response)).trim();
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault('unavailable', 'Zotero Desktop export failed. Enable its local API or install Better BibTeX.');
    }
    bytes += Buffer.byteLength(text);
    checkExportSize(bytes);
    if (translator === 'csljson') {
      let records;
      try { records = JSON.parse(text); }
      catch { throw new Fault('invalid', 'Zotero Desktop returned invalid CSL-JSON.'); }
      requireThat(Array.isArray(records) && records.length === 1 && records[0]?.type && String(records[0].id).endsWith(`/items/${key}`),
        'invalid', 'Zotero Desktop returned a different record than the one selected.');
      entries.push(JSON.stringify(records[0]));
    } else {
      const entry = /^(@\w+\s*\{\s*)([^,\s]+)\s*,/.exec(text);
      requireThat(entry && !/\n\s*@\w+\s*\{/.test(text), 'invalid', 'Zotero Desktop did not return one bibliography entry.');
      // Translating separately can generate the same citation key for two papers.
      let citeKey = entry[2];
      if (bibKeys.has(citeKey)) {
        do { citeKey += `_${key}`; } while (bibKeys.has(citeKey));
        text = entry[1] + citeKey + ',' + text.slice(entry[0].length);
      }
      bibKeys.add(citeKey);
      entries.push(text);
    }
  }
  if (format === 'csljson') return `[\n${entries.join(',\n')}\n]`;
  // JSON flow mappings are valid YAML; keep strings and date parts typed as in CSL.
  if (format === 'cslyaml') return `references:\n${entries.map(entry => `  - ${entry}`).join('\n')}\n`;
  return entries.join('\n\n');
}

export async function zoteroExport(itemKeys: string[], format: BibliographyFormat) {
  let raw;
  try {
    raw = await callTool('export_bibliography', { itemKeys, format });
  } catch (error) {
    // Never cross from a custom MCP provider to an unrelated personal library.
    if (endpoint().href !== defaultEndpoint || !(error instanceof Fault) || error.kind !== 'unavailable' || !/better[-\s]*bibtex/i.test(error.message)) throw error;
    raw = await nativeExport(itemKeys, format);
  }
  const text = typeof raw === 'string' ? raw
    : format === 'csljson' && Array.isArray(raw) ? JSON.stringify(raw)
    : raw && typeof raw === 'object' ? [raw.text, raw.content, raw.bibliography, raw.export].find(value => typeof value === 'string') ?? ''
      : '';
  requireThat(text.length > 0, 'invalid', 'Zotero returned no export content.');
  checkExportSize(Buffer.byteLength(text));
  return { text, format, itemKeys };
}

export async function zoteroImportAttachment(filePath: string, itemKey?: string, linkMode: 'imported_file' | 'linked_file' = 'imported_file') {
  const raw = await callTool('write_item', { action: 'import', filePath, ...(itemKey ? { parentItemKey: itemKey } : {}), linkMode });
  const value = raw && typeof raw === 'object' ? raw : {};
  const item = value.item && typeof value.item === 'object' ? value.item : value;
  const key = cleanText(item.key ?? item.itemKey ?? value.key ?? value.itemKey, 128);
  return { imported: true, itemKey: key || null, title: cleanText(item.title ?? value.title, 1000), linkMode };
}

export async function zoteroAnalysisPage(limit: number, offset: number, collection?: string) {
  // Ask for one sentinel row so continuation never depends on an unknown provider total.
  const raw = await callTool('search_library', { limit: limit + 1, offset, mode: 'preview', sort: 'title', direction: 'asc', ...(collection ? { collection } : {}) });
  requireThat(Array.isArray(raw?.results) || Array.isArray(raw?.items), 'invalid', 'Zotero returned an invalid library scan page.');
  const value = raw && typeof raw === 'object' ? raw : {};
  const rows = Array.isArray(value.results) ? value.results : Array.isArray(value.items) ? value.items : [];
  const selected = rows.slice(0, limit);
  const total = Number.isSafeInteger(value.pagination?.total) ? Math.max(0, value.pagination.total) : null;
  const hasMore = rows.length > limit || (total !== null && offset + selected.length < total)
    || (Number.isSafeInteger(value.pagination?.nextOffset) && value.pagination.nextOffset > offset)
    || (typeof value.pagination?.hasMore === 'boolean' && value.pagination.hasMore);
  requireThat(!hasMore || selected.length > 0, 'invalid', 'Zotero reported another page without returning records. The library scan is incomplete.');
  const detailed: ReturnType<typeof itemSummary>[] = new Array(selected.length);
  const detailFailures: string[] = [];
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= selected.length) return;
      const base = itemSummary(selected[index]);
      if (!/^[A-Z0-9]{8}$/.test(base.key)) {
        detailed[index] = base;
        detailFailures.push(base.key || `row-${index + 1}`);
        continue;
      }
      try {
        const full = await callTool('get_item_details', { itemKey: base.key, mode: 'standard' });
        const expanded = itemSummary(full, true);
        requireThat(expanded.key === base.key && expanded.title, 'invalid', 'Zotero returned incomplete item details for a library scan.');
        detailed[index] = {
          ...base,
          ...expanded,
          abstract: expanded.abstract || base.abstract,
          abstractAvailable: expanded.abstractAvailable || base.abstractAvailable,
          abstractKnown: true,
        };
      } catch {
        detailed[index] = base;
        detailFailures.push(base.key);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, selected.length) }, worker));
  const items = detailed.filter(Boolean);
  const withAbstract = items.filter(item => item.abstractAvailable).length;
  const abstractKnown = items.filter(item => item.abstractKnown).length;
  const attachmentCountsKnown = items.filter(item => item.attachments !== null).length;
  const withAttachments = items.filter(item => (item.attachments?.length ?? 0) > 0).length;
  const nextOffset = hasMore ? offset + selected.length : null;
  return {
    items,
    pagination: { offset, limit, total, hasMore, complete: !hasMore, nextOffset },
    coverage: {
      itemsScanned: items.length,
      itemsWithAbstract: withAbstract,
      itemsWithoutAbstract: abstractKnown - withAbstract,
      itemsAbstractUnknown: items.length - abstractKnown,
      attachmentCountsKnown,
      itemsWithAttachments: withAttachments,
      attachmentCount: items.reduce((sum, item) => sum + (item.attachments?.length ?? 0), 0),
      attachmentReadability: 'not-checked',
      detailsFailures: detailFailures,
      detailsComplete: detailFailures.length === 0,
    },
  };
}

export async function zoteroStyles(filter = '') {
  const raw = await callTool('list_citation_styles', filter.trim() ? { filter: filter.trim() } : {});
  const value = raw;
  requireThat(value && typeof value === 'object' && Array.isArray(value.styles), 'invalid', 'Zotero returned an invalid citation style list.');
  const rows = Array.isArray(value?.styles) ? value.styles : [];
  return { styles: rows.slice(0, 200).map((style: any) => ({ id: cleanText(style?.id ?? style?.styleID, 500), title: cleanText(style?.title, 250) })).filter((style: any) => style.id && style.title) };
}

export async function zoteroCitation(itemKeys: string[], style: string, mode: 'citation' | 'bibliography') {
  const raw = await callTool('get_citation', { itemKeys, style, contentType: 'text', mode });
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (raw && typeof raw === 'object') text = [raw.content, raw.text, raw.citation, raw.bibliography, raw.formatted].find(value => typeof value === 'string') ?? '';
  requireThat(text.length <= citationLimit, 'limit', 'The formatted citation exceeds 32000 characters. Select fewer references.', { limit: 'zotero.citationCharacters', maximum: citationLimit });
  text = cleanText(text, citationLimit).trim();
  requireThat(text.length > 0, 'invalid', 'Zotero returned no formatted citation text.');
  return { text, itemKeys, style, mode };
}
