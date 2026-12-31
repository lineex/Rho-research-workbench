/**
 * Native Standalone Knowledge Base, Paper/Project Document Indexer, and Evidence
 * Verifier for `lineex.clab` v3.0 (100% independent of Clab Desktop).
 *
 * Capabilities:
 * - Zero-dependency English + CJK bigram/unigram BM25 + exact-quote retrieval
 * - Multi-scope unified search across `paper` (indexed papers & project docs),
 *   `session` (standalone team sessions + blackboards), and `memory` (memstore)
 * - Real PDF text extraction (via local Python `fitz`/`pypdf` when available,
 *   with a built-in pure-Node zlib PDF stream extractor fallback)
 * - Verifiable claim & verbatim quote checker (`verifyStandaloneEvidence`)
 *   returning honest `verified | partial | quote_mismatch | unverified` verdicts
 *   with exact `spanId`, document title, line/page range, and verbatim excerpts
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteJson } from './config.mjs';
import { queryMemstore, standaloneDataDir, tokenizeText } from './standalone-memstore.mjs';
import { standaloneSessionsDir } from './standalone-orchestrator.mjs';

const execFileAsync = promisify(execFile);

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.qmd', '.rmd', '.tex', '.bib', '.rst',
  '.csv', '.tsv', '.json', '.yaml', '.yml', '.html', '.htm', '.xml',
  '.r', '.py', '.js', '.mjs', '.ts',
]);
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', '.cache', 'coverage', 'out', 'target', '.idea', '.vscode',
]);
const MAX_INDEXED_DOCS = 250;
const MAX_FILE_BYTES = 12 * 1024 * 1024; // 12 MB
const CHUNK_CHAR_LIMIT = 1100;
const CHUNK_OVERLAP = 160;

export function kbDir(env = process.env, platform = process.platform) {
  return path.join(standaloneDataDir(env, platform), 'kb');
}

export function kbIndexPath(env = process.env, platform = process.platform) {
  return path.join(kbDir(env, platform), 'index.json');
}

export function kbDocPath(docId, env = process.env, platform = process.platform) {
  const safe = String(docId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 docId。');
  return path.join(kbDir(env, platform), 'docs', `${safe}.json`);
}

async function readJsonSafe(file, fallback) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

async function loadKbIndex(env = process.env) {
  const data = await readJsonSafe(kbIndexPath(env), null);
  if (data && Array.isArray(data.docs)) {
    return {
      version: 1,
      revision: Number(data.revision) || 1,
      updatedAt: data.updatedAt || null,
      docs: data.docs,
    };
  }
  return { version: 1, revision: 1, updatedAt: null, docs: [] };
}

async function saveKbIndex(idx, env = process.env) {
  const next = {
    version: 1,
    revision: (Number(idx.revision) || 0) + 1,
    updatedAt: new Date().toISOString(),
    docs: idx.docs.slice(0, MAX_INDEXED_DOCS),
  };
  await atomicWriteJson(kbIndexPath(env), next);
  return next;
}

/* ============================================================================
 * PDF & Text Extraction (Python fitz/pypdf primary + pure-Node fallback)
 * ============================================================================ */

function extractPdfPureNode(buffer) {
  // Best-effort pure-Node PDF text extraction: inflates FlateDecode streams & reads BT..ET text ops
  const raw = buffer.toString('latin1');
  const pieces = [];
  const collectTextOps = content => {
    for (const bt of content.matchAll(/BT([\s\S]*?)ET/g)) {
      const body = bt[1];
      for (const m of body.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)) {
        pieces.push(m[1].replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
      }
      for (const arr of body.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
        const sub = [];
        for (const s of arr[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
          sub.push(s[1].replace(/\\([()\\])/g, '$1'));
        }
        if (sub.length) pieces.push(sub.join(''));
      }
    }
  };
  collectTextOps(raw);
  // Also inflate compressed streams
  let pos = 0;
  while (pos < buffer.length) {
    const startIdx = buffer.indexOf('stream', pos, 'latin1');
    if (startIdx < 0) break;
    let dataStart = startIdx + 6;
    if (buffer[dataStart] === 0x0d && buffer[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buffer[dataStart] === 0x0a) dataStart += 1;
    const endIdx = buffer.indexOf('endstream', dataStart, 'latin1');
    if (endIdx < 0) break;
    const slice = buffer.subarray(dataStart, endIdx);
    pos = endIdx + 9;
    if (slice.length > 0 && slice.length < 4 * 1024 * 1024) {
      try {
        const inflated = zlib.inflateSync(slice).toString('latin1');
        collectTextOps(inflated);
      } catch {
        // Not a zlib stream.
      }
    }
  }
  const text = pieces.join(' ').replace(/[ \t]{2,}/g, ' ').trim();
  return text ? [{ page: 1, text }] : [];
}

async function extractPdfPages(filePath) {
  const pyCode = [
    'import sys, json',
    'p = sys.argv[1]',
    'pages = []',
    'try:',
    '  import fitz',
    '  doc = fitz.open(p)',
    '  pages = [{"page": i+1, "text": doc[i].get_text("text")} for i in range(len(doc))]',
    'except Exception:',
    '  try:',
    '    from pypdf import PdfReader',
    '    r = PdfReader(p)',
    '    pages = [{"page": i+1, "text": (pg.extract_text() or "")} for i, pg in enumerate(r.pages)]',
    '  except Exception:',
    '    pages = []',
    'print(json.dumps(pages, ensure_ascii=False))',
  ].join('\n');

  for (const py of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    try {
      const { stdout } = await execFileAsync(py, ['-c', pyCode, filePath], {
        timeout: 15000,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(stdout.trim() || '[]');
      if (Array.isArray(parsed) && parsed.some(pg => pg?.text?.trim())) {
        return parsed.filter(pg => pg?.text?.trim());
      }
    } catch {
      // Try next Python binary or fall back to pure Node.
    }
  }
  const buf = await fs.readFile(filePath);
  return extractPdfPureNode(buf);
}

function inferTitleAndCitation(filePath, text) {
  const fallbackTitle = path.basename(filePath, path.extname(filePath));
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let title = fallbackTitle;
  let citation = path.basename(filePath);

  // Markdown H1 or YAML title
  const yamlTitle = text.match(/^title:\s*["']?(.+?)["']?\s*$/m);
  const h1 = text.match(/^#\s+(.+?)\s*$/m);
  const bibTitle = text.match(/title\s*=\s*[{"](.+?)[}"]/i);
  if (yamlTitle?.[1]) title = yamlTitle[1].trim();
  else if (h1?.[1]) title = h1[1].trim();
  else if (bibTitle?.[1]) title = bibTitle[1].trim();
  else if (lines[0] && lines[0].length >= 6 && lines[0].length <= 160) title = lines[0];

  const doi = text.match(/\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+\b/);
  const pmid = text.match(/\bPMID[:\s]*(\d{6,9})\b/i);
  if (doi) citation = `${title.slice(0, 60)} (DOI: ${doi[0]})`;
  else if (pmid) citation = `${title.slice(0, 60)} (PMID: ${pmid[1]})`;
  return { title: title.slice(0, 180), citation: citation.slice(0, 220) };
}

function chunkTextWithLocations(docId, text, page = null) {
  const lines = String(text || '').split(/\r?\n/);
  const chunks = [];
  let buf = '';
  let startLine = 1;
  let heading = '';
  let idx = 0;

  const flush = endLine => {
    const clean = buf.trim();
    if (!clean) return;
    idx += 1;
    chunks.push({
      spanId: page ? `${docId}#p${page}-c${idx}` : `${docId}#c${idx}`,
      page,
      lineStart: startLine,
      lineEnd: endLine,
      heading: heading || null,
      text: clean,
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const hMatch = line.match(/^#{1,4}\s+(.+)/);
    if (hMatch) heading = hMatch[1].trim().slice(0, 120);

    if (buf.length + line.length + 1 > CHUNK_CHAR_LIMIT && buf.trim().length > 120) {
      flush(lineNo - 1);
      const overlap = buf.slice(-CHUNK_OVERLAP);
      buf = overlap + '\n' + line;
      startLine = Math.max(1, lineNo - 2);
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  flush(lines.length);
  return chunks;
}

async function storeDocument({ docId, title, citation, sourcePath = null, kind = 'paper', tags = [], chunks, cwd = null }, env = process.env) {
  const doc = {
    id: docId,
    title,
    citation,
    sourcePath,
    kind,
    tags,
    cwd,
    chunkCount: chunks.length,
    charCount: chunks.reduce((acc, c) => acc + c.text.length, 0),
    indexedAt: new Date().toISOString(),
    chunks,
  };
  await atomicWriteJson(kbDocPath(docId, env), doc);

  const idx = await loadKbIndex(env);
  const meta = {
    id: doc.id,
    title: doc.title,
    citation: doc.citation,
    sourcePath: doc.sourcePath,
    kind: doc.kind,
    tags: doc.tags,
    cwd: doc.cwd,
    chunkCount: doc.chunkCount,
    charCount: doc.charCount,
    indexedAt: doc.indexedAt,
  };
  idx.docs = [meta, ...idx.docs.filter(d => d.id !== doc.id)];
  const saved = await saveKbIndex(idx, env);
  return { doc: meta, revision: saved.revision };
}

export async function importFileToStandaloneKb(filePath, { title = null, citation = null, tags = [], cwd = null } = {}, env = process.env) {
  const resolved = path.resolve(String(filePath ?? ''));
  const st = await fs.stat(resolved);
  if (!st.isFile()) throw new Error(`路径不是普通文件：${resolved}`);
  if (st.size > MAX_FILE_BYTES) throw new Error(`文件超过 12MB 索引限制：${resolved}`);

  const ext = path.extname(resolved).toLowerCase();
  const docId = `doc-${createHash('sha1').update(resolved.toLowerCase()).digest('hex').slice(0, 12)}`;
  let chunks = [];
  let sampleText = '';

  if (ext === '.pdf') {
    const pages = await extractPdfPages(resolved);
    if (!pages.length) {
      throw new Error(`未能从 PDF 提取到可读文本（可能为纯扫描图片 PDF）：${path.basename(resolved)}`);
    }
    sampleText = pages.slice(0, 2).map(p => p.text).join('\n');
    for (const pg of pages) {
      chunks.push(...chunkTextWithLocations(docId, pg.text, pg.page));
    }
  } else {
    const raw = (await fs.readFile(resolved, 'utf8')).replace(/^\uFEFF/, '');
    sampleText = raw.slice(0, 4000);
    chunks = chunkTextWithLocations(docId, raw, null);
  }

  if (!chunks.length) {
    throw new Error(`文件内容为空，无法建立索引：${path.basename(resolved)}`);
  }

  const inferred = inferTitleAndCitation(resolved, sampleText);
  return storeDocument(
    {
      docId,
      title: title ? String(title).trim() : inferred.title,
      citation: citation ? String(citation).trim() : inferred.citation,
      sourcePath: resolved,
      kind: ext === '.pdf' || ext === '.bib' || ext === '.tex' ? 'paper' : 'document',
      tags: [...new Set([ext.replace(/^\./, '') || 'doc', ...(Array.isArray(tags) ? tags : [])])],
      chunks,
      cwd: cwd ? path.resolve(cwd) : path.dirname(resolved),
    },
    env,
  );
}

export async function addNoteToStandaloneKb({ title, text, citation = null, tags = [], cwd = null }, env = process.env) {
  const cleanText = String(text ?? '').trim();
  if (!cleanText) throw new Error('笔记正文 text 不能为空。');
  const cleanTitle = String(title || cleanText.slice(0, 60)).trim();
  const docId = `note-${randomUUID().slice(0, 10)}`;
  const chunks = chunkTextWithLocations(docId, cleanText, null);
  return storeDocument(
    {
      docId,
      title: cleanTitle,
      citation: citation ? String(citation).trim() : `Note: ${cleanTitle}`,
      sourcePath: null,
      kind: 'note',
      tags: [...new Set(['note', ...(Array.isArray(tags) ? tags : [])])],
      chunks,
      cwd: cwd ? path.resolve(cwd) : null,
    },
    env,
  );
}

async function scanProjectDocFiles(rootDir, maxFiles = 60, maxDepth = 4) {
  const found = [];
  const walk = async (dir, depth) => {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        await walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext) && ext !== '.pdf') continue;
        try {
          const st = await fs.stat(full);
          if (st.size > 0 && st.size <= 2 * 1024 * 1024) found.push(full);
        } catch {}
      }
    }
  };
  await walk(path.resolve(rootDir), 0);
  return found;
}

export async function indexProjectToStandaloneKb(projectRoot, { maxFiles = 50 } = {}, env = process.env) {
  const root = path.resolve(projectRoot || process.cwd());
  const files = await scanProjectDocFiles(root, Math.min(120, Math.max(1, Number(maxFiles) || 50)), 4);
  const indexed = [];
  const skipped = [];
  for (const file of files) {
    try {
      const res = await importFileToStandaloneKb(file, { cwd: root, tags: ['project'] }, env);
      indexed.push({ id: res.doc.id, title: res.doc.title, chunks: res.doc.chunkCount, file: path.relative(root, file) });
    } catch (err) {
      skipped.push({ file: path.relative(root, file), reason: err instanceof Error ? err.message : String(err) });
    }
  }
  const idx = await loadKbIndex(env);
  return {
    ok: true,
    engine: 'standalone-kb',
    projectRoot: root,
    indexedCount: indexed.length,
    skippedCount: skipped.length,
    totalDocs: idx.docs.length,
    revision: idx.revision,
    indexed: indexed.slice(0, 30),
    skipped: skipped.slice(0, 10),
  };
}

export async function removeDocFromStandaloneKb(docId, env = process.env) {
  const idx = await loadKbIndex(env);
  const before = idx.docs.length;
  idx.docs = idx.docs.filter(d => d.id !== docId);
  await fs.rm(kbDocPath(docId, env), { force: true }).catch(() => {});
  const saved = await saveKbIndex(idx, env);
  return { ok: true, removed: before !== idx.docs.length, docId, totalDocs: saved.docs.length, revision: saved.revision };
}

export async function getStandaloneKbStatus(env = process.env) {
  const idx = await loadKbIndex(env);
  let sessionCount = 0;
  try {
    sessionCount = (await fs.readdir(standaloneSessionsDir(env))).filter(n => n.endsWith('.json')).length;
  } catch {}
  const mem = await queryMemstore({ limit: 1 }, env);
  const totalChunks = idx.docs.reduce((sum, d) => sum + (Number(d.chunkCount) || 0), 0);
  return {
    engine: 'standalone-kb',
    ready: true,
    revision: idx.revision,
    updatedAt: idx.updatedAt,
    counts: {
      paper: idx.docs.length,
      chunks: totalChunks,
      session: sessionCount,
      memory: mem.totalCount,
    },
    docs: idx.docs.slice(0, 30),
  };
}

export async function getStandaloneLibrary({ query = '', limit = 30, paperId = null } = {}, env = process.env) {
  if (paperId) {
    const doc = await readJsonSafe(kbDocPath(paperId, env), null);
    if (!doc) throw new Error(`未在本地独立知识库中找到文档：${paperId}`);
    return {
      engine: 'standalone-kb',
      paper: doc,
    };
  }
  const idx = await loadKbIndex(env);
  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? idx.docs.filter(d =>
        `${d.title} ${d.citation} ${d.sourcePath || ''} ${(d.tags || []).join(' ')}`.toLowerCase().includes(q),
      )
    : idx.docs;
  return {
    engine: 'standalone-kb',
    revision: idx.revision,
    totalCount: idx.docs.length,
    matchedCount: filtered.length,
    papers: filtered.slice(0, Math.min(80, Math.max(1, Number(limit) || 30))),
  };
}

export async function manageStandaloneKb(input = {}, context = {}, env = process.env) {
  const action = input?.action;
  if (action === 'status') return getStandaloneKbStatus(env);
  if (action === 'list-docs') {
    return getStandaloneLibrary({ query: input?.query, limit: input?.limit, paperId: input?.docId }, env);
  }
  if (action === 'index-project') {
    const dir = input?.directory ? path.resolve(String(input.directory)) : path.resolve(context?.projectRoot || process.cwd());
    return indexProjectToStandaloneKb(dir, { maxFiles: input?.maxFiles }, env);
  }
  if (action === 'import-file') {
    if (!input?.filePath) throw new Error('kb-manage(action="import-file") 必须提供 filePath。');
    const resolved = path.isAbsolute(input.filePath)
      ? input.filePath
      : path.resolve(context?.projectRoot || process.cwd(), input.filePath);
    const res = await importFileToStandaloneKb(resolved, {
      title: input?.title,
      citation: input?.citation,
      tags: input?.tags,
      cwd: context?.projectRoot || null,
    }, env);
    return { ok: true, engine: 'standalone-kb', ...res };
  }
  if (action === 'add-note') {
    const res = await addNoteToStandaloneKb({
      title: input?.title,
      text: input?.text,
      citation: input?.citation,
      tags: input?.tags,
      cwd: context?.projectRoot || null,
    }, env);
    return { ok: true, engine: 'standalone-kb', ...res };
  }
  if (action === 'remove-doc') {
    if (!input?.docId) throw new Error('kb-manage(action="remove-doc") 必须提供 docId。');
    return removeDocFromStandaloneKb(input.docId, env);
  }
  throw new Error('kb-manage 的 action 必须是 status / list-docs / index-project / import-file / add-note / remove-doc。');
}

/* ============================================================================
 * BM25 + Phrase Scoring & Unified Multi-Scope Retrieval
 * ============================================================================ */

function scoreChunkBM25(query, queryTokens, text, title = '', dfMap = null, totalDocs = 1, avgLen = 200) {
  const hayLower = String(text || '').toLowerCase();
  const titleLower = String(title || '').toLowerCase();
  const qLower = String(query || '').trim().toLowerCase();
  const docTokens = tokenizeText(text);
  if (!docTokens.length || !queryTokens.length) return 0;

  const tf = new Map();
  for (const t of docTokens) tf.set(t, (tf.get(t) || 0) + 1);

  const k1 = 1.5;
  const b = 0.75;
  const dl = docTokens.length;
  let score = 0;

  const uniqueQ = [...new Set(queryTokens)];
  for (const qt of uniqueQ) {
    const freq = tf.get(qt) || 0;
    if (freq > 0) {
      const df = dfMap?.get(qt) || 1;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / Math.max(1, avgLen)))));
    } else if (hayLower.includes(qt)) {
      score += 0.35;
    }
    if (titleLower.includes(qt)) score += 0.8;
  }

  if (qLower.length >= 3 && hayLower.includes(qLower)) score += 6.0;
  if (qLower.length >= 3 && titleLower.includes(qLower)) score += 4.0;
  return score;
}

async function loadAllPaperChunks(env = process.env) {
  const idx = await loadKbIndex(env);
  const all = [];
  for (const meta of idx.docs) {
    const doc = await readJsonSafe(kbDocPath(meta.id, env), null);
    if (!doc?.chunks?.length) continue;
    for (const ch of doc.chunks) {
      all.push({
        source: 'paper',
        id: doc.id,
        spanId: ch.spanId,
        title: doc.title,
        citation: doc.citation,
        location: ch.page ? `p.${ch.page} L${ch.lineStart}-${ch.lineEnd}` : `L${ch.lineStart}-${ch.lineEnd}`,
        heading: ch.heading,
        text: ch.text,
      });
    }
  }
  return { revision: idx.revision, chunks: all };
}

async function loadAllSessionChunks(sessionId = null, env = process.env) {
  const dir = standaloneSessionsDir(env);
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
  } catch {
    return [];
  }
  const chunks = [];
  for (const name of names) {
    const s = await readJsonSafe(path.join(dir, name), null);
    if (!s?.id) continue;
    if (sessionId && s.id !== sessionId) continue;
    for (const [i, m] of (s.messages || []).entries()) {
      const content = String(m.content || '').trim();
      if (!content) continue;
      chunks.push({
        source: 'session',
        id: s.id,
        spanId: `${s.id}#m${i + 1}`,
        title: s.title || s.id,
        citation: `${s.orchestration || 'team'} · ${m.author_agent_id || m.role}`,
        location: `msg #${i + 1}`,
        text: content.slice(0, 1400),
      });
    }
    if (s.blackboard?.decisions?.length) {
      chunks.push({
        source: 'session',
        id: s.id,
        spanId: `${s.id}#blackboard`,
        title: `${s.title || s.id} (Blackboard)`,
        citation: `Blackboard v${s.blackboard.version || 1}`,
        location: 'blackboard',
        text: s.blackboard.decisions.map(d => (typeof d === 'string' ? d : d.text)).join('\n'),
      });
    }
  }
  return chunks;
}

export async function queryStandaloneKb({
  query,
  scope = 'all',
  limit = 8,
  projectRoot = null,
  sessionId = null,
  autoBootstrap = true,
} = {}, env = process.env) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('query 不能为空。');
  const maxHits = Math.min(20, Math.max(1, Math.floor(Number(limit) || 8)));
  const queryTokens = tokenizeText(q);

  let paperData = (scope === 'all' || scope === 'paper')
    ? await loadAllPaperChunks(env)
    : { revision: 1, chunks: [] };

  // Zero-friction auto-bootstrap: if paper KB is empty and projectRoot is given, index lightweight project docs once!
  if (autoBootstrap && (scope === 'all' || scope === 'paper') && paperData.chunks.length === 0 && projectRoot) {
    await indexProjectToStandaloneKb(projectRoot, { maxFiles: 25 }, env).catch(() => {});
    paperData = await loadAllPaperChunks(env);
  }

  const sessionChunks = (scope === 'all' || scope === 'session')
    ? await loadAllSessionChunks(sessionId, env)
    : [];

  const memChunks = [];
  if (scope === 'all' || scope === 'memory') {
    const memRes = await queryMemstore({ query: q, limit: maxHits * 2 }, env);
    for (const m of memRes.memories || []) {
      memChunks.push({
        source: 'memory',
        id: m.id,
        spanId: `${m.id}#mem`,
        title: `[${m.type}] ${m.summary}`,
        citation: `Memstore (${m.source || 'standalone'})`,
        location: m.sessionId || m.scope,
        text: m.text,
      });
    }
  }

  const pool = [...paperData.chunks, ...sessionChunks, ...memChunks];
  // Build DF map across candidate pool for BM25
  const dfMap = new Map();
  let totalLen = 0;
  for (const item of pool) {
    const toks = tokenizeText(item.text);
    totalLen += toks.length;
    for (const t of new Set(toks)) dfMap.set(t, (dfMap.get(t) || 0) + 1);
  }
  const avgLen = pool.length > 0 ? totalLen / pool.length : 150;

  const scored = pool
    .map(item => ({
      ...item,
      score: Number(scoreChunkBM25(q, queryTokens, item.text, item.title, dfMap, Math.max(1, pool.length), avgLen).toFixed(3)),
    }))
    .filter(x => x.score > 0.35)
    .sort((a, b) => b.score - a.score);

  const hits = scored.slice(0, maxHits).map(h => ({
    source: h.source,
    id: h.id,
    spanId: h.spanId,
    title: h.title,
    citation: h.citation,
    location: h.location,
    score: h.score,
    text: h.text.slice(0, 700),
  }));

  return {
    transport: 'standalone-kb',
    engine: 'standalone',
    query: q,
    scope,
    revision: paperData.revision,
    counts: {
      paper: scored.filter(x => x.source === 'paper').length,
      session: scored.filter(x => x.source === 'session').length,
      memory: scored.filter(x => x.source === 'memory').length,
      total: scored.length,
    },
    hits,
  };
}

/* ============================================================================
 * Native Verifiable Evidence & Quote Checker (`evidence-verify`)
 * ============================================================================ */

function normalizeForQuoteMatch(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function checkQuoteInText(quote, text) {
  const nq = normalizeForQuoteMatch(quote);
  const nt = normalizeForQuoteMatch(text);
  if (!nq) return { matched: false, kind: 'none', ratio: 0 };
  if (nt.includes(nq)) return { matched: true, kind: 'exact', ratio: 1 };
  const qTok = tokenizeText(nq);
  if (!qTok.length) return { matched: false, kind: 'none', ratio: 0 };
  let hit = 0;
  for (const t of qTok) {
    if (nt.includes(t)) hit += 1;
  }
  const ratio = hit / qTok.length;
  if (ratio >= 0.85) return { matched: true, kind: 'near_match', ratio: Number(ratio.toFixed(3)) };
  return { matched: false, kind: 'mismatch', ratio: Number(ratio.toFixed(3)) };
}

export async function verifyStandaloneEvidence(claims = [], { projectRoot = null } = {}, env = process.env) {
  if (!Array.isArray(claims) || claims.length === 0) {
    throw new Error('evidence-verify 必须提供至少一条 claims。');
  }

  let paperData = await loadAllPaperChunks(env);
  if (paperData.chunks.length === 0 && projectRoot) {
    await indexProjectToStandaloneKb(projectRoot, { maxFiles: 25 }, env).catch(() => {});
    paperData = await loadAllPaperChunks(env);
  }
  const sessionChunks = await loadAllSessionChunks(null, env);
  const allSpans = [...paperData.chunks, ...sessionChunks];
  const bySpanId = new Map(allSpans.map(s => [s.spanId, s]));

  const results = claims.slice(0, 50).map(item => {
    const claim = String(item?.claim ?? '').trim();
    const quote = typeof item?.quote === 'string' && item.quote.trim() ? item.quote.trim() : null;
    const reqSpanIds = Array.isArray(item?.spanIds) ? item.spanIds.map(String).filter(Boolean) : [];

    const candidates = reqSpanIds.length > 0
      ? reqSpanIds.map(id => bySpanId.get(id)).filter(Boolean)
      : allSpans;

    const claimTokens = [...new Set(tokenizeText(claim))];
    const scoredMatches = [];

    for (const span of candidates) {
      const qCheck = quote ? checkQuoteInText(quote, span.text) : null;
      const lower = span.text.toLowerCase();
      let covered = 0;
      for (const ct of claimTokens) {
        if (lower.includes(ct)) covered += 1;
      }
      const coverage = claimTokens.length > 0 ? covered / claimTokens.length : 0;
      const combined = (qCheck?.matched ? 5 : 0) + (qCheck?.ratio || 0) * 2 + coverage * 3;
      if ((qCheck?.matched) || coverage >= 0.35 || reqSpanIds.length > 0) {
        scoredMatches.push({
          spanId: span.spanId,
          docId: span.id,
          source: span.source,
          title: span.title,
          citation: span.citation,
          location: span.location,
          quoteMatchKind: qCheck?.kind || null,
          quoteRatio: qCheck?.ratio ?? null,
          coverage: Number(coverage.toFixed(3)),
          score: Number(combined.toFixed(3)),
          excerpt: span.text.slice(0, 420),
        });
      }
    }

    scoredMatches.sort((a, b) => b.score - a.score);
    const top = scoredMatches[0] || null;
    const quoteMatched = Boolean(quote && scoredMatches.some(m => m.quoteMatchKind === 'exact' || m.quoteMatchKind === 'near_match'));
    const bestCoverage = top?.coverage || 0;

    let status = 'unverified';
    if (quote) {
      if (quoteMatched && bestCoverage >= 0.4) status = 'verified';
      else if (quoteMatched) status = 'partial';
      else if (bestCoverage >= 0.55) status = 'quote_mismatch';
      else status = 'unverified';
    } else if (bestCoverage >= 0.65) {
      status = 'verified';
    } else if (bestCoverage >= 0.38) {
      status = 'partial';
    }

    return {
      claim,
      ...(quote ? { quote } : {}),
      status,
      quoteMatched: quote ? quoteMatched : null,
      coverage: bestCoverage,
      matches: scoredMatches.slice(0, 3),
    };
  });

  return {
    engine: 'standalone-kb',
    indexedSpanCount: allSpans.length,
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
