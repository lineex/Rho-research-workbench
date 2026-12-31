/**
 * Zero-dependency Streamable HTTP MCP client for `zotero-mcp`
 * (default endpoint: `http://127.0.0.1:23120/mcp`, `zotero-integrated-mcp`).
 *
 * Powers `lineex.clab`'s standalone Knowledge Base, Paper Library, Collections,
 * Annotations, Citations, Verbatim Evidence Verification, and Deep Research
 * grounding directly against the user's live Zotero Desktop library — with ZERO
 * external Clab.exe dependency.
 *
 * Design & performance notes (benchmarked on 6,750-item / 137K-vector Zotero library):
 * - `fulltext_database(action="stats")` -> ~0.5s
 * - `fulltext_database(action="search")` -> ~0.9s across all cached PDFs
 * - `search_annotations` -> ~1.9s across PDF highlights & Zotero notes
 * - `semantic_search` -> ~8-9s across 137K 1024-dim chunks (bounded timeout)
 * - `search_library` (without `relevanceScoring`) -> ~0.1-5s
 * - Gracefully handles Zotero Desktop being closed without ever throwing unhandled errors.
 */

import { tokenizeText } from './standalone-memstore.mjs';

export const DEFAULT_ZOTERO_MCP_URL = 'http://127.0.0.1:23120/mcp';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const sessionCache = new Map(); // url -> { sessionId, serverInfo, at }
const SESSION_TTL_MS = 10 * 60 * 1000;

export function normalizeZoteroMcpUrl(raw) {
  if (raw === undefined || raw === null) return DEFAULT_ZOTERO_MCP_URL;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.toLowerCase() === 'disabled' || trimmed.toLowerCase() === 'none') {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 zoteroMcpUrl：${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('安全限制：zoteroMcpUrl 不允许内嵌用户名或密码。');
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('安全限制：非本机回环地址的 zoteroMcpUrl 必须使用 HTTPS。');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function resolveZoteroMcpUrl(configOrUrl = null, env = process.env) {
  if (typeof configOrUrl === 'string') return normalizeZoteroMcpUrl(configOrUrl);
  if (configOrUrl && typeof configOrUrl === 'object' && 'zoteroMcpUrl' in configOrUrl) {
    return normalizeZoteroMcpUrl(configOrUrl.zoteroMcpUrl);
  }
  if (env?.ZOTERO_MCP_URL !== undefined) {
    return normalizeZoteroMcpUrl(env.ZOTERO_MCP_URL);
  }
  return DEFAULT_ZOTERO_MCP_URL;
}

function parseMcpHttpBody(contentType, rawText) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    let last = null;
    for (const line of String(rawText || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        last = JSON.parse(payload);
      } catch {
        // Ignore partial SSE comment lines.
      }
    }
    return last;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

async function rawMcpPost(url, method, params, { sessionId = null, timeoutMs = 10000 } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now() + Math.floor(Math.random() * 100000),
      method,
      params,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const nextSid = res.headers.get('mcp-session-id') || sessionId || null;
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Zotero MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.httpStatus = res.status;
    throw err;
  }
  const body = parseMcpHttpBody(res.headers.get('content-type'), text);
  if (!body) {
    throw new Error(`Zotero MCP 返回了非 JSON 响应：${text.slice(0, 160)}`);
  }
  if (body.error) {
    const err = new Error(body.error.message || `Zotero MCP error ${body.error.code}`);
    err.rpcCode = body.error.code;
    throw err;
  }
  return { sessionId: nextSid, result: body.result };
}

async function ensureMcpSession(url, timeoutMs = 4000) {
  const cached = sessionCache.get(url);
  if (cached && Date.now() - cached.at < SESSION_TTL_MS && cached.sessionId) {
    return cached;
  }
  const init = await rawMcpPost(
    url,
    'initialize',
    {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'rho-clab', version: '3.1.0' },
    },
    { timeoutMs },
  );
  const entry = {
    sessionId: init.sessionId,
    serverInfo: init.result?.serverInfo || { name: 'zotero-mcp', version: 'unknown' },
    protocolVersion: init.result?.protocolVersion || '2024-11-05',
    at: Date.now(),
  };
  sessionCache.set(url, entry);
  return entry;
}

export async function callZoteroMcpTool(url, toolName, args = {}, { timeoutMs = 12000 } = {}) {
  const endpoint = resolveZoteroMcpUrl(url);
  if (!endpoint) throw new Error('Zotero MCP 已禁用。');

  const attempt = async () => {
    const sess = await ensureMcpSession(endpoint, Math.min(4000, timeoutMs));
    const resp = await rawMcpPost(
      endpoint,
      'tools/call',
      { name: toolName, arguments: args },
      { sessionId: sess.sessionId, timeoutMs },
    );
    if (resp.sessionId && resp.sessionId !== sess.sessionId) {
      sess.sessionId = resp.sessionId;
      sess.at = Date.now();
    }
    const content = Array.isArray(resp.result?.content) ? resp.result.content : [];
    const textParts = content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text);
    const rawText = textParts.join('\n').trim();
    if (resp.result?.isError) {
      throw new Error(rawText || `Zotero MCP tool ${toolName} returned an error.`);
    }
    let json = null;
    if (rawText) {
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    }
    return { text: rawText, json, serverInfo: sess.serverInfo };
  };

  try {
    return await attempt();
  } catch (err) {
    // Retry once if cached MCP session expired on Zotero restart
    if (err?.httpStatus === 404 || err?.httpStatus === 400 || err?.rpcCode === -32000) {
      sessionCache.delete(endpoint);
      return attempt();
    }
    throw err;
  }
}

export async function probeZoteroMcp(configOrUrl = null, { timeoutMs = 3000, env = process.env } = {}) {
  let endpoint;
  try {
    endpoint = resolveZoteroMcpUrl(configOrUrl, env);
  } catch (err) {
    return { configured: false, reachable: false, url: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!endpoint) {
    return { configured: false, reachable: false, url: null, disabled: true };
  }

  const startedAt = Date.now();
  try {
    sessionCache.delete(endpoint);
    const sess = await ensureMcpSession(endpoint, timeoutMs);
    const statsRes = await callZoteroMcpTool(endpoint, 'fulltext_database', { action: 'stats' }, { timeoutMs }).catch(() => null);
    const stats = statsRes?.json?.data || {};
    return {
      configured: true,
      reachable: true,
      url: endpoint,
      latencyMs: Date.now() - startedAt,
      serverName: sess.serverInfo?.name || 'zotero-mcp',
      serverVersion: sess.serverInfo?.version || null,
      cachedItems: Number(stats.cachedItems) || 0,
      indexedItems: Number(stats.indexedItems) || 0,
      totalVectors: Number(stats.totalVectors) || 0,
      zhVectors: Number(stats.zhVectors) || 0,
      enVectors: Number(stats.enVectors) || 0,
      cachedContentSizeFormatted: stats.cachedContentSizeFormatted || null,
    };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      url: endpoint,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function formatCreators(creators) {
  if (!creators) return '';
  if (typeof creators === 'string') return creators.trim();
  if (Array.isArray(creators)) {
    return creators
      .slice(0, 4)
      .map(c => {
        if (typeof c === 'string') return c;
        if (c?.name) return c.name;
        return [c?.firstName, c?.lastName].filter(Boolean).join(' ').trim();
      })
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

function extractYear(dateStr) {
  const m = String(dateStr || '').match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : '';
}

function buildCitationString(meta) {
  const authors = formatCreators(meta?.creators);
  const year = meta?.year || extractYear(meta?.date);
  const journal = meta?.publicationTitle || meta?.journalAbbreviation || '';
  const doi = meta?.DOI || meta?.doi || '';
  const parts = [];
  if (authors) parts.push(authors.length > 60 ? `${authors.split(',')[0]} et al.` : authors);
  if (year) parts.push(`(${year})`);
  if (journal) parts.push(journal);
  if (doi) parts.push(`DOI:${doi}`);
  return parts.join(' ').trim() || meta?.title || meta?.key || 'Zotero Item';
}

function zoteroSelectLink(itemKey) {
  return itemKey ? `zotero://select/library/items/${itemKey}` : null;
}

/**
 * Queries the user's live Zotero library via `zotero-mcp`, combining fast full-text DB search,
 * semantic vector search (137K+ chunks), PDF annotations/notes, and library metadata filters.
 */
export async function queryZoteroKnowledge({
  url = null,
  query,
  scope = 'all',
  limit = 8,
  collection = null,
  yearRange = null,
  semantic = true,
  env = process.env,
} = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  const q = String(query ?? '').trim();
  if (!q) throw new Error('query 不能为空。');
  const maxHits = Math.min(20, Math.max(1, Math.floor(Number(limit) || 8)));

  const tasks = [];
  const wantPapers = scope === 'all' || scope === 'paper';
  const wantAnnotations = scope === 'all' || scope === 'memory' || scope === 'paper';

  // If collection or yearRange filter is provided, use search_library directly with filters
  if (wantPapers && (collection || yearRange)) {
    tasks.push(
      callZoteroMcpTool(
        endpoint,
        'search_library',
        {
          q,
          ...(collection ? { collection } : {}),
          ...(yearRange ? { yearRange } : {}),
          mode: 'preview',
          limit: maxHits,
        },
        { timeoutMs: 12000 },
      )
        .then(r => ({ kind: 'library', data: r.json }))
        .catch(() => ({ kind: 'library', data: null })),
    );
  } else if (wantPapers) {
    // Fast fulltext DB search (~0.9s) + AI semantic search (~8-9s) in parallel!
    tasks.push(
      callZoteroMcpTool(
        endpoint,
        'fulltext_database',
        { action: 'search', query: q, limit: Math.min(12, maxHits + 2) },
        { timeoutMs: 6000 },
      )
        .then(r => ({ kind: 'fulltext', data: r.json }))
        .catch(() => ({ kind: 'fulltext', data: null })),
    );
    if (semantic !== false) {
      tasks.push(
        callZoteroMcpTool(
          endpoint,
          'semantic_search',
          { query: q, topK: maxHits, minScore: 0.2 },
          { timeoutMs: 13000 },
        )
          .then(r => ({ kind: 'semantic', data: r.json }))
          .catch(() => ({ kind: 'semantic', data: null })),
      );
    }
  }

  if (wantAnnotations && !collection) {
    tasks.push(
      callZoteroMcpTool(
        endpoint,
        'search_annotations',
        { q, limit: Math.min(6, maxHits), mode: 'minimal' },
        { timeoutMs: 6000 },
      )
        .then(r => ({ kind: 'annotations', data: r.json }))
        .catch(() => ({ kind: 'annotations', data: null })),
    );
  }

  const settled = await Promise.all(tasks);
  let libRes = settled.find(x => x.kind === 'library')?.data || null;
  const ftRes = settled.find(x => x.kind === 'fulltext')?.data || null;
  const semRes = settled.find(x => x.kind === 'semantic')?.data || null;
  const annRes = settled.find(x => x.kind === 'annotations')?.data || null;

  // If neither fulltext nor semantic returned hits, fall back to search_library metadata query
  const ftRows = Array.isArray(ftRes?.data) ? ftRes.data : [];
  const semRows = Array.isArray(semRes?.data) ? semRes.data : [];
  const annRows = Array.isArray(annRes?.data) ? annRes.data : [];
  if (wantPapers && !libRes && ftRows.length === 0 && semRows.length === 0) {
    const fallback = await callZoteroMcpTool(
      endpoint,
      'search_library',
      { q, mode: 'preview', limit: maxHits },
      { timeoutMs: 10000 },
    ).catch(() => null);
    libRes = fallback?.json || null;
  }

  // Enrich metadata for fulltext hits that don't yet have titles
  const semByKey = new Map(semRows.map(r => [r.itemKey, r]));
  const missingMetaKeys = ftRows
    .map(r => r.itemKey)
    .filter(k => k && !semByKey.has(k))
    .slice(0, 6);
  const metaMap = new Map();
  if (missingMetaKeys.length > 0) {
    await Promise.all(
      missingMetaKeys.map(async key => {
        const d = await callZoteroMcpTool(endpoint, 'get_item_details', { itemKey: key, mode: 'preview' }, { timeoutMs: 4000 }).catch(() => null);
        if (d?.json) metaMap.set(key, d.json);
      }),
    );
  }

  const hits = [];
  const seenKey = new Set();

  // 1. Semantic hits (richest matchedChunks with exact chunkId + cosine score!)
  for (const row of semRows) {
    const key = row.itemKey || row.key;
    if (!key) continue;
    seenKey.add(key);
    const bestChunk = Array.isArray(row.matchedChunks) && row.matchedChunks[0] ? row.matchedChunks[0] : null;
    const chunkId = bestChunk?.chunkId ?? 0;
    hits.push({
      source: 'paper',
      provider: 'zotero-mcp',
      id: key,
      itemKey: key,
      spanId: `zotero:${key}#c${chunkId}`,
      title: row.title || key,
      citation: buildCitationString(row),
      zoteroLink: zoteroSelectLink(key),
      location: `chunk #${chunkId}${row.year ? ` · ${row.year}` : ''}`,
      score: typeof row.score === 'number' ? Number(row.score.toFixed(3)) : 0.7,
      text: String(bestChunk?.text || row.title || '').slice(0, 750),
    });
  }

  // 2. Fulltext DB hits (merge or append)
  for (const row of ftRows) {
    const key = row.itemKey || row.key;
    if (!key) continue;
    if (seenKey.has(key)) {
      const existing = hits.find(h => h.itemKey === key);
      if (existing) {
        existing.score = Number((existing.score + 0.25).toFixed(3));
        existing.matchCount = row.matchCount;
      }
      continue;
    }
    seenKey.add(key);
    const meta = metaMap.get(key) || {};
    hits.push({
      source: 'paper',
      provider: 'zotero-mcp',
      id: key,
      itemKey: key,
      spanId: `zotero:${key}#ft`,
      title: meta.title || key,
      citation: buildCitationString(meta),
      zoteroLink: zoteroSelectLink(key),
      location: `fulltext (${row.matchCount ?? 1} matches)`,
      score: Number((0.6 + Math.min(0.35, (Number(row.matchCount) || 1) / 400)).toFixed(3)),
      text: String(row.snippet || meta.abstractNote || '').slice(0, 750),
      metadata: meta.DOI ? { doi: meta.DOI } : undefined,
    });
  }

  // 3. Filtered library results
  const libRows = Array.isArray(libRes?.results) ? libRes.results : [];
  for (const row of libRows) {
    const key = row.key;
    if (!key || seenKey.has(key)) continue;
    seenKey.add(key);
    hits.push({
      source: 'paper',
      provider: 'zotero-mcp',
      id: key,
      itemKey: key,
      spanId: `zotero:${key}#meta`,
      title: row.title || key,
      citation: buildCitationString(row),
      zoteroLink: zoteroSelectLink(key),
      location: row.date || row.itemType || 'library',
      score: 0.55,
      text: String(row.abstractNote || row.title || '').slice(0, 750),
      metadata: row.DOI ? { doi: row.DOI } : undefined,
    });
  }

  // 4. Annotations & Zotero notes
  for (const ann of annRows) {
    const key = ann.id || ann.key || ann.parentKey;
    const text = String(ann.content || ann.text || ann.comment || '').trim();
    if (!text) continue;
    hits.push({
      source: 'paper',
      provider: 'zotero-mcp-annotation',
      id: key || 'note',
      itemKey: ann.parentKey || key || null,
      spanId: `zotero:${key || 'ann'}#ann`,
      title: `[Zotero ${ann.type || 'annotation'}] ${ann.parentTitle || text.slice(0, 60)}`,
      citation: ann.parentTitle || `Zotero ${ann.type || 'note'}`,
      zoteroLink: zoteroSelectLink(ann.parentKey || key),
      location: ann.pageLabel ? `p.${ann.pageLabel}` : (ann.type || 'annotation'),
      score: 0.62,
      text: text.slice(0, 750),
    });
  }

  hits.sort((a, b) => (b.score || 0) - (a.score || 0));
  const topHits = hits.slice(0, maxHits);

  return {
    transport: 'zotero-mcp',
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    query: q,
    scope,
    revision: Number(ftRes?.metadata?.totalMatches) || topHits.length,
    counts: {
      paper: topHits.filter(h => h.provider === 'zotero-mcp').length,
      annotation: topHits.filter(h => h.provider === 'zotero-mcp-annotation').length,
      session: 0,
      memory: 0,
      total: topHits.length,
    },
    hits: topHits,
  };
}

function normalizeForQuote(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function evaluateQuoteMatch(quote, text) {
  const nq = normalizeForQuote(quote);
  const nt = normalizeForQuote(text);
  if (!nq) return { matched: false, kind: 'none', ratio: 0 };
  if (nt.includes(nq)) return { matched: true, kind: 'exact', ratio: 1 };
  const qTok = [...new Set(tokenizeText(nq))];
  if (!qTok.length) return { matched: false, kind: 'none', ratio: 0 };
  let hits = 0;
  for (const t of qTok) if (nt.includes(t)) hits += 1;
  const ratio = hits / qTok.length;
  if (ratio >= 0.85) return { matched: true, kind: 'near_match', ratio: Number(ratio.toFixed(3)) };
  return { matched: false, kind: 'mismatch', ratio: Number(ratio.toFixed(3)) };
}

function extractZoteroKeysFromSpanIds(spanIds = []) {
  const keys = [];
  for (const raw of spanIds) {
    const s = String(raw || '').trim();
    const m = s.match(/^zotero:([A-Z0-9]{6,12})/i) || s.match(/^([A-Z0-9]{8})$/);
    if (m?.[1]) keys.push(m[1].toUpperCase());
  }
  return [...new Set(keys)];
}

/**
 * Verifies claims and optional verbatim quotes directly against the user's live
 * Zotero MCP library (6,750+ fulltext papers + 137K+ semantic chunks).
 */
export async function verifyZoteroEvidence(claims = [], { url = null, env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  if (!Array.isArray(claims) || claims.length === 0) {
    throw new Error('evidence-verify 必须提供至少一条 claims。');
  }

  const results = [];
  for (const item of claims.slice(0, 15)) {
    const claim = String(item?.claim ?? '').trim();
    const quote = typeof item?.quote === 'string' && item.quote.trim() ? item.quote.trim() : null;
    const explicitKeys = extractZoteroKeysFromSpanIds(item?.spanIds || []);

    const candidatePassages = [];

    // 1. If caller gave explicit Zotero itemKeys / spanIds, read their cached fulltext directly
    if (explicitKeys.length > 0) {
      const ftGet = await callZoteroMcpTool(
        endpoint,
        'fulltext_database',
        { action: 'get', itemKeys: explicitKeys.slice(0, 4) },
        { timeoutMs: 8000 },
      ).catch(() => null);
      const rows = Array.isArray(ftGet?.json?.data) ? ftGet.json.data : [];
      for (const r of rows) {
        const txt = String(r.content || r.text || '');
        if (!txt) continue;
        candidatePassages.push({
          spanId: `zotero:${r.itemKey}#fulltext`,
          docId: r.itemKey,
          source: 'paper',
          title: r.title || r.itemKey,
          citation: r.title || `Zotero ${r.itemKey}`,
          zoteroLink: zoteroSelectLink(r.itemKey),
          location: 'fulltext',
          text: txt,
          semanticScore: null,
        });
      }
    }

    // 2. If quote provided, run exact sub-second fulltext_database search for the quote!
    if (quote && candidatePassages.length === 0) {
      const qProbe = quote.length > 120 ? quote.slice(0, 120) : quote;
      const ftQuote = await callZoteroMcpTool(
        endpoint,
        'fulltext_database',
        { action: 'search', query: qProbe, limit: 4 },
        { timeoutMs: 6000 },
      ).catch(() => null);
      for (const r of Array.isArray(ftQuote?.json?.data) ? ftQuote.json.data : []) {
        candidatePassages.push({
          spanId: `zotero:${r.itemKey}#ft`,
          docId: r.itemKey,
          source: 'paper',
          title: r.itemKey,
          citation: `Zotero ${r.itemKey}`,
          zoteroLink: zoteroSelectLink(r.itemKey),
          location: `fulltext (${r.matchCount ?? 1} matches)`,
          text: String(r.snippet || ''),
          semanticScore: null,
        });
      }
    }

    // 3. Semantic search for claim support (returns real matched chunks from 137K vectors!)
    if (candidatePassages.length < 3) {
      const sem = await callZoteroMcpTool(
        endpoint,
        'semantic_search',
        { query: claim, topK: 4, minScore: 0.25 },
        { timeoutMs: 12000 },
      ).catch(() => null);
      for (const r of Array.isArray(sem?.json?.data) ? sem.json.data : []) {
        const ch = Array.isArray(r.matchedChunks) && r.matchedChunks[0] ? r.matchedChunks[0] : null;
        candidatePassages.push({
          spanId: `zotero:${r.itemKey}#c${ch?.chunkId ?? 0}`,
          docId: r.itemKey,
          source: 'paper',
          title: r.title || r.itemKey,
          citation: buildCitationString(r),
          zoteroLink: zoteroSelectLink(r.itemKey),
          location: `chunk #${ch?.chunkId ?? 0}${r.year ? ` · ${r.year}` : ''}`,
          text: String(ch?.text || r.title || ''),
          semanticScore: typeof r.score === 'number' ? Number(r.score.toFixed(3)) : null,
        });
      }
    }

    // If quote wasn't found in short snippets of top semantic docs, check fulltext of top 2 docs!
    if (quote && candidatePassages.length > 0 && !candidatePassages.some(p => evaluateQuoteMatch(quote, p.text).matched)) {
      const topKeys = [...new Set(candidatePassages.map(p => p.docId).filter(Boolean))].slice(0, 2);
      const ftDocs = await callZoteroMcpTool(
        endpoint,
        'fulltext_database',
        { action: 'get', itemKeys: topKeys },
        { timeoutMs: 7000 },
      ).catch(() => null);
      for (const d of Array.isArray(ftDocs?.json?.data) ? ftDocs.json.data : []) {
        const full = String(d.content || d.text || '');
        if (!full) continue;
        const qRes = evaluateQuoteMatch(quote, full);
        if (qRes.matched) {
          const idx = normalizeForQuote(full).indexOf(normalizeForQuote(quote));
          const excerpt = idx >= 0 ? full.slice(Math.max(0, idx - 120), idx + quote.length + 200) : full.slice(0, 420);
          candidatePassages.unshift({
            spanId: `zotero:${d.itemKey}#fulltext`,
            docId: d.itemKey,
            source: 'paper',
            title: d.title || d.itemKey,
            citation: d.title || `Zotero ${d.itemKey}`,
            zoteroLink: zoteroSelectLink(d.itemKey),
            location: 'fulltext exact',
            text: excerpt,
            semanticScore: 0.9,
          });
        }
      }
    }

    // Enrich missing titles on top matches
    const needTitleKeys = [...new Set(candidatePassages.filter(p => p.title === p.docId).map(p => p.docId))].slice(0, 3);
    if (needTitleKeys.length > 0) {
      await Promise.all(
        needTitleKeys.map(async k => {
          const d = await callZoteroMcpTool(endpoint, 'get_item_details', { itemKey: k, mode: 'minimal' }, { timeoutMs: 3500 }).catch(() => null);
          if (d?.json?.title) {
            for (const p of candidatePassages) {
              if (p.docId === k) {
                p.title = d.json.title;
                p.citation = buildCitationString(d.json);
              }
            }
          }
        }),
      );
    }

    const claimTokens = [...new Set(tokenizeText(claim))];
    const scored = candidatePassages.map(p => {
      const qCheck = quote ? evaluateQuoteMatch(quote, p.text) : null;
      const lower = p.text.toLowerCase();
      let covered = 0;
      for (const ct of claimTokens) if (lower.includes(ct)) covered += 1;
      const lexCov = claimTokens.length > 0 ? covered / claimTokens.length : 0;
      const effectiveCov = Math.max(lexCov, typeof p.semanticScore === 'number' ? p.semanticScore : 0);
      const score = (qCheck?.matched ? 5 : 0) + (qCheck?.ratio || 0) * 2 + effectiveCov * 3;
      return {
        spanId: p.spanId,
        docId: p.docId,
        source: p.source,
        title: p.title,
        citation: p.citation,
        zoteroLink: p.zoteroLink,
        location: p.location,
        quoteMatchKind: qCheck?.kind || null,
        quoteRatio: qCheck?.ratio ?? null,
        coverage: Number(effectiveCov.toFixed(3)),
        semanticScore: p.semanticScore,
        score: Number(score.toFixed(3)),
        excerpt: p.text.slice(0, 420),
      };
    });

    scored.sort((a, b) => b.score - a.score);
    const top = scored[0] || null;
    const quoteMatched = Boolean(quote && scored.some(m => m.quoteMatchKind === 'exact' || m.quoteMatchKind === 'near_match'));
    const bestCoverage = top?.coverage || 0;

    let status = 'unverified';
    if (quote) {
      if (quoteMatched && bestCoverage >= 0.35) status = 'verified';
      else if (quoteMatched) status = 'partial';
      else if (bestCoverage >= 0.5) status = 'quote_mismatch';
      else status = 'unverified';
    } else if (bestCoverage >= 0.62) {
      status = 'verified';
    } else if (bestCoverage >= 0.42) {
      status = 'partial';
    }

    results.push({
      claim,
      ...(quote ? { quote } : {}),
      status,
      quoteMatched: quote ? quoteMatched : null,
      coverage: bestCoverage,
      matches: scored.slice(0, 3),
    });
  }

  return {
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    summary: {
      total: results.length,
      verified: results.filter(r => r.status === 'verified').length,
      partial: results.filter(r => r.status === 'partial').length,
      quoteMismatch: results.filter(r => r.status === 'quote_mismatch').length,
      unverified: results.filter(r => r.status === 'unverified').length,
    },
    results,
  };
}

/**
 * Inspects Zotero collections, library items, or full item details/content for
 * `workspace-inspect(kind="library")` and `kb-manage(action="zotero-*")`.
 */
export async function getZoteroCollections({ url = null, query = '', parentCollection = null, recursive = false, limit = 40, env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  if (query && String(query).trim()) {
    const res = await callZoteroMcpTool(endpoint, 'search_collections', { q: String(query).trim(), limit }, { timeoutMs: 8000 });
    return {
      engine: 'zotero-mcp',
      zoteroUrl: endpoint,
      collections: res.json?.results || [],
      total: res.json?.pagination?.total ?? (res.json?.results?.length || 0),
    };
  }
  const res = await callZoteroMcpTool(
    endpoint,
    'get_collections',
    {
      ...(parentCollection ? { parentCollection } : {}),
      ...(recursive ? { recursive: true } : { limit }),
    },
    { timeoutMs: 8000 },
  );
  const cols = Array.isArray(res.json?.results) ? res.json.results : (Array.isArray(res.json) ? res.json : []);
  return {
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    collections: cols,
    total: res.json?.pagination?.total ?? cols.length,
  };
}

export async function getZoteroLibraryView({ url = null, query = '', collection = null, limit = 20, paperId = null, env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');

  if (paperId) {
    const key = String(paperId).replace(/^zotero:/i, '').split('#')[0].trim();
    const [details, content, annotations, citation] = await Promise.all([
      callZoteroMcpTool(endpoint, 'get_item_details', { itemKey: key, mode: 'standard' }, { timeoutMs: 8000 }).catch(() => null),
      callZoteroMcpTool(endpoint, 'get_content', { itemKey: key, mode: 'preview' }, { timeoutMs: 10000 }).catch(() => null),
      callZoteroMcpTool(endpoint, 'get_annotations', { itemKey: key, mode: 'minimal', limit: 15 }, { timeoutMs: 6000 }).catch(() => null),
      callZoteroMcpTool(endpoint, 'get_citation', { itemKeys: [key], contentType: 'text', mode: 'bibliography' }, { timeoutMs: 5000 }).catch(() => null),
    ]);
    return {
      engine: 'zotero-mcp',
      zoteroUrl: endpoint,
      paper: {
        id: key,
        itemKey: key,
        zoteroLink: zoteroSelectLink(key),
        details: details?.json || details?.text || null,
        content: content?.json || content?.text || null,
        annotations: annotations?.json?.data || [],
        citation: citation?.json || citation?.text || null,
      },
    };
  }

  const maxItems = Math.min(50, Math.max(1, Number(limit) || 20));
  const [itemsRes, colsRes] = await Promise.all([
    collection
      ? callZoteroMcpTool(endpoint, 'get_collection_items', { collectionKey: collection, limit: maxItems }, { timeoutMs: 10000 })
      : callZoteroMcpTool(
          endpoint,
          'search_library',
          { ...(query ? { q: String(query).trim() } : {}), mode: 'preview', limit: maxItems },
          { timeoutMs: 10000 },
        ),
    getZoteroCollections({ url: endpoint, limit: 30 }).catch(() => ({ collections: [], total: 0 })),
  ]);

  const rawItems = Array.isArray(itemsRes.json?.results) ? itemsRes.json.results : (Array.isArray(itemsRes.json?.items) ? itemsRes.json.items : []);
  const papers = rawItems.map(it => ({
    id: it.key,
    itemKey: it.key,
    title: it.title || it.key,
    itemType: it.itemType || 'item',
    creators: formatCreators(it.creators),
    date: it.date || '',
    citation: buildCitationString(it),
    doi: it.DOI || null,
    tags: it.tags || [],
    zoteroLink: zoteroSelectLink(it.key),
    hasAttachments: Array.isArray(it.attachments) ? it.attachments.length > 0 : false,
  }));

  return {
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    totalCount: itemsRes.json?.pagination?.total ?? papers.length,
    matchedCount: papers.length,
    collectionsCount: colsRes.total,
    collections: colsRes.collections,
    papers,
  };
}

export async function getZoteroCitations({ url = null, itemKeys = [], format = 'bibliography', style = null, env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  const keys = (Array.isArray(itemKeys) ? itemKeys : [itemKeys])
    .map(k => String(k || '').replace(/^zotero:/i, '').split('#')[0].trim())
    .filter(Boolean)
    .slice(0, 30);
  if (!keys.length) throw new Error('请提供至少一个 Zotero itemKey。');

  if (['bibtex', 'biblatex', 'csljson', 'cslyaml'].includes(format)) {
    const res = await callZoteroMcpTool(endpoint, 'export_bibliography', { itemKeys: keys, format }, { timeoutMs: 8000 });
    return { engine: 'zotero-mcp', format, itemKeys: keys, output: res.json || res.text };
  }
  const res = await callZoteroMcpTool(
    endpoint,
    'get_citation',
    {
      itemKeys: keys,
      mode: format === 'citation' ? 'citation' : 'bibliography',
      contentType: 'text',
      ...(style ? { style } : {}),
    },
    { timeoutMs: 8000 },
  );
  return { engine: 'zotero-mcp', format, itemKeys: keys, output: res.json || res.text };
}

export async function searchZoteroAnnotations({ url = null, query = '', itemKeys = null, limit = 15, env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  const res = await callZoteroMcpTool(
    endpoint,
    'search_annotations',
    {
      ...(query ? { q: String(query).trim() } : {}),
      ...(Array.isArray(itemKeys) && itemKeys.length ? { itemKeys } : {}),
      limit: Math.min(40, Math.max(1, Number(limit) || 15)),
      mode: 'preview',
    },
    { timeoutMs: 8000 },
  );
  return {
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    total: res.json?.metadata?.pagination?.total ?? (res.json?.data?.length || 0),
    annotations: res.json?.data || [],
  };
}

export async function writeZoteroNote({ url = null, content, parentKey = null, tags = [], env = process.env } = {}) {
  const endpoint = resolveZoteroMcpUrl(url, env);
  if (!endpoint) throw new Error('Zotero MCP 未配置或已禁用。');
  const text = String(content ?? '').trim();
  if (!text) throw new Error('写入 Zotero 笔记的 content 不能为空。');
  const res = await callZoteroMcpTool(
    endpoint,
    'write_note',
    {
      action: 'create',
      content: text,
      ...(parentKey ? { parentKey } : {}),
      ...(Array.isArray(tags) && tags.length ? { tags } : {}),
    },
    { timeoutMs: 8000 },
  );
  return {
    ok: true,
    engine: 'zotero-mcp',
    zoteroUrl: endpoint,
    result: res.json || res.text,
  };
}
