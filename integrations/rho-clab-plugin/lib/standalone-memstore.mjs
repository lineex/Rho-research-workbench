/**
 * Native Standalone Memory Store, Run Checkpoints, Session Forking, and Telemetry
 * for `lineex.clab` v3.0 (100% independent of Clab Desktop).
 *
 * Persists atomically (0600) under `<pluginConfigDir>/standalone-data/`:
 * - `memstore.json`          — structured long-term decisions, facts, lessons, open questions, reflections
 * - `metrics.json`           — per-agent / per-mode usage, tokens, cost, latency, and success telemetry
 * - `checkpoints/<id>.json`  — per-round immutable snapshots enabling exact `checkpoint-fork`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson, pluginConfigDir } from './config.mjs';

const MAX_MEMORIES = 500;
const MAX_METRIC_EVENTS = 400;
const MAX_CHECKPOINTS = 120;

export function standaloneDataDir(env = process.env, platform = process.platform) {
  return path.join(pluginConfigDir(env, platform), 'standalone-data');
}

export function memstorePath(env = process.env, platform = process.platform) {
  return path.join(standaloneDataDir(env, platform), 'memstore.json');
}

export function metricsPath(env = process.env, platform = process.platform) {
  return path.join(standaloneDataDir(env, platform), 'metrics.json');
}

export function checkpointsDir(env = process.env, platform = process.platform) {
  return path.join(standaloneDataDir(env, platform), 'checkpoints');
}

export function checkpointPath(checkpointId, env = process.env, platform = process.platform) {
  const safe = String(checkpointId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 checkpointId。');
  return path.join(checkpointsDir(env, platform), `${safe}.json`);
}

/**
 * Shared dual-script (ASCII + CJK bigram/unigram) tokenizer for similarity & search.
 */
export function tokenizeText(input) {
  const text = String(input ?? '').toLowerCase();
  const tokens = [];
  // ASCII words, numbers, identifiers, DOIs/PMIDs
  for (const m of text.matchAll(/[a-z0-9][a-z0-9._/-]{1,48}/g)) {
    const w = m[0].replace(/^[._/-]+|[._/-]+$/g, '');
    if (w.length >= 2) tokens.push(w);
  }
  // CJK contiguous runs -> bigrams + individual chars (for short queries)
  for (const m of text.matchAll(/[\u4e00-\u9fff]{1,}/g)) {
    const run = m[0];
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.push(run.slice(i, i + 2));
      }
      if (run.length <= 4) tokens.push(run);
    }
  }
  return tokens;
}

function jaccardSimilarity(aTokens, bTokens) {
  if (!aTokens.length || !bTokens.length) return 0;
  const setA = new Set(aTokens);
  const setB = new Set(bTokens);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function normalizeTextKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 160);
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

/* ============================================================================
 * 1. Persistent Memory Store
 * ============================================================================ */

export async function loadMemstore(env = process.env) {
  const data = await readJsonSafe(memstorePath(env), null);
  if (data && Array.isArray(data.items)) {
    return {
      version: data.version || 1,
      revision: Number(data.revision) || 1,
      updatedAt: data.updatedAt || null,
      items: data.items,
    };
  }
  return { version: 1, revision: 1, updatedAt: null, items: [] };
}

async function saveMemstore(store, env = process.env) {
  const trimmed = store.items.length > MAX_MEMORIES
    ? store.items.slice(-MAX_MEMORIES)
    : store.items;
  const next = {
    version: 1,
    revision: (Number(store.revision) || 0) + 1,
    updatedAt: new Date().toISOString(),
    items: trimmed,
  };
  await atomicWriteJson(memstorePath(env), next);
  return next;
}

export async function addMemoryItems(entries = [], env = process.env) {
  const list = Array.isArray(entries) ? entries : [entries];
  if (!list.length) return { added: [], store: await loadMemstore(env) };
  const store = await loadMemstore(env);
  const existingKeys = new Set(store.items.map(i => `${i.type}:${normalizeTextKey(i.text)}`));
  const added = [];
  const now = new Date().toISOString();

  for (const entry of list) {
    const text = String(entry?.text ?? '').trim();
    if (!text) continue;
    const type = ['decision', 'fact', 'lesson', 'open_question', 'note', 'reflection'].includes(entry?.type)
      ? entry.type
      : 'note';
    const key = `${type}:${normalizeTextKey(text)}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const item = {
      id: `mem-${randomUUID().slice(0, 10)}`,
      scope: ['project', 'global', 'session'].includes(entry?.scope) ? entry.scope : (entry?.cwd ? 'project' : 'global'),
      type,
      status: ['active', 'consolidated', 'archived'].includes(entry?.status) ? entry.status : 'active',
      text: text.slice(0, 2000),
      summary: String(entry?.summary || text.slice(0, 180)).trim(),
      tags: Array.isArray(entry?.tags) ? [...new Set(entry.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 12) : [],
      cwd: entry?.cwd ? path.resolve(String(entry.cwd)) : null,
      sessionId: entry?.sessionId ? String(entry.sessionId) : null,
      source: String(entry?.source || 'standalone').slice(0, 80),
      confidence: typeof entry?.confidence === 'number' ? Math.max(0, Math.min(1, entry.confidence)) : 0.85,
      createdAt: now,
      updatedAt: now,
    };
    store.items.push(item);
    added.push(item);
  }

  const saved = added.length ? await saveMemstore(store, env) : store;
  return { added, store: saved };
}

export async function queryMemstore(options = {}, env = process.env) {
  const store = await loadMemstore(env);
  const limit = Math.min(50, Math.max(1, Math.floor(Number(options.limit) || 20)));
  const status = options.status && options.status !== 'all' ? String(options.status) : null;
  const scope = options.scope && options.scope !== 'all' ? String(options.scope) : null;
  const type = options.type && options.type !== 'all' ? String(options.type) : null;
  const cwdNorm = options.cwd ? path.resolve(String(options.cwd)).toLowerCase() : null;
  const q = String(options.query ?? '').trim();
  const qTokens = q ? tokenizeText(q) : [];

  let items = store.items.filter(item => {
    if (status && item.status !== status) return false;
    if (scope && item.scope !== scope) return false;
    if (type && item.type !== type) return false;
    if (cwdNorm && item.cwd && item.scope === 'project' && path.resolve(item.cwd).toLowerCase() !== cwdNorm) {
      return false;
    }
    return true;
  });

  if (q) {
    const qLower = q.toLowerCase();
    items = items
      .map(item => {
        const hay = `${item.text} ${item.summary || ''} ${(item.tags || []).join(' ')}`;
        const hayLower = hay.toLowerCase();
        const itemTokens = tokenizeText(hay);
        let score = jaccardSimilarity(qTokens, itemTokens) * 10;
        if (hayLower.includes(qLower)) score += 6;
        for (const t of qTokens) {
          if (hayLower.includes(t)) score += 1.2;
        }
        return { item, score };
      })
      .filter(x => x.score > 0.25)
      .sort((a, b) => b.score - a.score)
      .map(x => ({ ...x.item, score: Number(x.score.toFixed(3)) }));
  } else {
    items = [...items].sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  }

  const countsByStatus = {};
  const countsByType = {};
  for (const it of store.items) {
    countsByStatus[it.status] = (countsByStatus[it.status] || 0) + 1;
    countsByType[it.type] = (countsByType[it.type] || 0) + 1;
  }

  return {
    engine: 'standalone',
    revision: store.revision,
    updatedAt: store.updatedAt,
    totalCount: store.items.length,
    matchedCount: items.length,
    countsByStatus,
    countsByType,
    memories: items.slice(0, limit),
  };
}

export async function archiveBlackboardToMemstore(session, env = process.env) {
  if (!session?.blackboard) return { archivedCount: 0, added: [], revision: (await loadMemstore(env)).revision };
  const bb = session.blackboard;
  const entries = [];
  for (const d of bb.decisions || []) {
    const text = typeof d === 'string' ? d : d?.text;
    if (text) {
      entries.push({
        type: 'decision',
        scope: session.cwd ? 'project' : 'session',
        text,
        cwd: session.cwd,
        sessionId: session.id,
        source: `blackboard:${typeof d === 'object' && d?.by ? d.by : 'team'}`,
        tags: [session.orchestration || 'team', 'blackboard'],
      });
    }
  }
  for (const q of bb.questions || []) {
    const text = typeof q === 'string' ? q : q?.text;
    if (text) {
      entries.push({
        type: 'open_question',
        scope: session.cwd ? 'project' : 'session',
        text,
        cwd: session.cwd,
        sessionId: session.id,
        source: `blackboard:${typeof q === 'object' && q?.by ? q.by : 'team'}`,
        tags: [session.orchestration || 'team', 'open-question'],
      });
    }
  }
  for (const n of bb.notes || []) {
    const text = typeof n === 'string' ? n : n?.text;
    if (text) {
      entries.push({
        type: 'note',
        scope: session.cwd ? 'project' : 'session',
        text,
        cwd: session.cwd,
        sessionId: session.id,
        source: `blackboard:${typeof n === 'object' && n?.by ? n.by : 'team'}`,
        tags: [session.orchestration || 'team', 'note'],
      });
    }
  }
  const { added, store } = await addMemoryItems(entries, env);
  return {
    archivedCount: added.length,
    added,
    revision: store.revision,
    totalMemories: store.items.length,
  };
}

export async function consolidateMemstore(env = process.env) {
  const store = await loadMemstore(env);
  const active = store.items.filter(i => i.status === 'active');
  const others = store.items.filter(i => i.status !== 'active');
  const kept = [];
  let mergedCount = 0;

  for (const item of active) {
    const tok = tokenizeText(item.text);
    const match = kept.find(k =>
      k.type === item.type
      && k.scope === item.scope
      && (k.cwd || '') === (item.cwd || '')
      && (normalizeTextKey(k.text) === normalizeTextKey(item.text) || jaccardSimilarity(k._tok, tok) >= 0.65),
    );
    if (match) {
      mergedCount += 1;
      // Preserve longer/richer text and union tags/provenance
      if (item.text.length > match.text.length) {
        match.text = item.text;
        match.summary = item.summary;
      }
      match.tags = [...new Set([...(match.tags || []), ...(item.tags || []), 'consolidated'])].slice(0, 12);
      match.mergedFrom = [...new Set([...(match.mergedFrom || []), item.id])].slice(0, 20);
      match.status = 'consolidated';
      match.updatedAt = new Date().toISOString();
    } else {
      kept.push({ ...item, _tok: tok });
    }
  }

  const cleanedKept = kept.map(({ _tok, ...rest }) => rest);
  const nextItems = [...others, ...cleanedKept];
  const saved = await saveMemstore({ ...store, items: nextItems }, env);
  return {
    ok: true,
    engine: 'standalone',
    mergedCount,
    beforeCount: store.items.length,
    afterCount: saved.items.length,
    revision: saved.revision,
    note: mergedCount > 0
      ? `已完成记忆库整合：合并 ${mergedCount} 条重复/重叠记忆，当前保留 ${saved.items.length} 条。`
      : `记忆库检查完成：当前 ${saved.items.length} 条记忆无高度重叠条目。`,
  };
}

export async function reflectMemstore({ session = null, cwd = null } = {}, env = process.env) {
  const store = await loadMemstore(env);
  const decisions = store.items.filter(i => i.type === 'decision' && (!cwd || !i.cwd || path.resolve(i.cwd).toLowerCase() === path.resolve(cwd).toLowerCase()));
  const openQs = store.items.filter(i => i.type === 'open_question' && (!cwd || !i.cwd || path.resolve(i.cwd).toLowerCase() === path.resolve(cwd).toLowerCase()));

  const lines = [];
  if (session) {
    const assistantMsgs = (session.messages || []).filter(m => m.role === 'assistant');
    const agentsUsed = [...new Set(assistantMsgs.map(m => m.author_agent_id).filter(Boolean))];
    lines.push(`会话「${session.title || session.id}」（${session.orchestration || 'team'}，成员：${agentsUsed.join('、') || '无'}）共产出 ${assistantMsgs.length} 条发言。`);
    if (session.blackboard?.decisions?.length) {
      lines.push(`核心决策（${session.blackboard.decisions.length} 项）：${session.blackboard.decisions.map(d => (typeof d === 'string' ? d : d.text).slice(0, 140)).join('；')}`);
    }
    if (session.blackboard?.questions?.length) {
      lines.push(`仍待核实（${session.blackboard.questions.length} 项）：${session.blackboard.questions.map(q => (typeof q === 'string' ? q : q.text).slice(0, 120)).join('；')}`);
    }
  } else {
    lines.push(`工作区记忆库反思（v${store.revision}）：已沉淀 ${decisions.length} 项决策、${openQs.length} 项未决问题。`);
    if (decisions.length) {
      lines.push(`近期关键决策：${decisions.slice(-4).map(d => d.summary.slice(0, 120)).join('；')}`);
    }
    if (openQs.length) {
      lines.push(`优先跟进未决项：${openQs.slice(-4).map(q => q.summary.slice(0, 120)).join('；')}`);
    }
  }

  const reflectionText = lines.join('\n');
  const { added, store: saved } = await addMemoryItems(
    [{
      type: 'reflection',
      scope: cwd ? 'project' : 'global',
      text: reflectionText,
      summary: lines[0],
      cwd,
      sessionId: session?.id || null,
      source: 'memstore-reflect',
      tags: ['reflection', ...(session?.orchestration ? [session.orchestration] : [])],
    }],
    env,
  );

  return {
    ok: true,
    engine: 'standalone',
    addedCount: added.length,
    reflection: added[0] || { text: reflectionText },
    revision: saved.revision,
    totalMemories: saved.items.length,
  };
}

/* ============================================================================
 * 2. Run Checkpoints & Session Forking
 * ============================================================================ */

export async function saveRunCheckpoint({ session, roundId = null, phase = 'round', round = 1, label = '' }, env = process.env) {
  if (!session?.id) return null;
  const id = `rho-cp-${session.id.slice(-8)}-${round}-${randomUUID().slice(0, 6)}`;
  const cp = {
    id,
    sessionId: session.id,
    roundId,
    phase,
    round,
    label: label || `${session.orchestration || 'team'} · ${phase} (R${round})`,
    createdAt: new Date().toISOString(),
    messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
    snapshot: {
      title: session.title,
      kind: session.kind || 'group',
      orchestration: session.orchestration || 'discussion',
      members: [...(session.members || [])],
      cwd: session.cwd || null,
      permissionMode: session.permissionMode || 'default',
      messages: structuredClone(session.messages || []),
      timeline: structuredClone(session.timeline || []),
      blackboard: structuredClone(session.blackboard || { version: 1, decisions: [], questions: [], notes: [], resolved: false }),
    },
  };
  await atomicWriteJson(checkpointPath(id, env), cp);

  // Prune oldest checkpoints beyond MAX_CHECKPOINTS
  try {
    const dir = checkpointsDir(env);
    const names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
    if (names.length > MAX_CHECKPOINTS) {
      const stats = await Promise.all(
        names.map(async n => ({ full: path.join(dir, n), mtime: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })),
      );
      stats.sort((a, b) => b.mtime - a.mtime);
      await Promise.all(stats.slice(MAX_CHECKPOINTS).map(s => fs.rm(s.full, { force: true }).catch(() => {})));
    }
  } catch {}
  return {
    id: cp.id,
    sessionId: cp.sessionId,
    roundId: cp.roundId,
    phase: cp.phase,
    round: cp.round,
    label: cp.label,
    messageCount: cp.messageCount,
    createdAt: cp.createdAt,
  };
}

export async function readCheckpoint(checkpointId, env = process.env) {
  return readJsonSafe(checkpointPath(checkpointId, env), null);
}

export async function listCheckpointsForSession(sessionId, env = process.env) {
  const dir = checkpointsDir(env);
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
  } catch {
    return [];
  }
  const rows = [];
  for (const n of names) {
    const cp = await readJsonSafe(path.join(dir, n), null);
    if (!cp || (sessionId && cp.sessionId !== sessionId)) continue;
    rows.push({
      id: cp.id,
      sessionId: cp.sessionId,
      roundId: cp.roundId,
      phase: cp.phase,
      round: cp.round,
      label: cp.label,
      messageCount: cp.messageCount,
      createdAt: cp.createdAt,
    });
  }
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return rows;
}

export async function forkStandaloneCheckpoint(checkpointId, saveSessionFn, env = process.env) {
  const cp = await readCheckpoint(checkpointId, env);
  if (!cp?.snapshot) {
    throw new Error(`未找到本地运行检查点：${checkpointId}`);
  }
  const newSessionId = `rho-team-fork-${randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const forked = {
    id: newSessionId,
    title: `[Fork] ${cp.snapshot.title || cp.sessionId}`.slice(0, 120),
    kind: cp.snapshot.kind || 'group',
    engine: 'standalone',
    orchestration: cp.snapshot.orchestration || 'discussion',
    members: cp.snapshot.members || [],
    cwd: cp.snapshot.cwd || null,
    permissionMode: cp.snapshot.permissionMode || 'default',
    forkedFrom: { sessionId: cp.sessionId, checkpointId: cp.id, label: cp.label },
    messages: cp.snapshot.messages || [],
    timeline: [
      ...(cp.snapshot.timeline || []),
      { id: `fork-${randomUUID().slice(0, 6)}`, kind: 'checkpoint-fork', from: cp.sessionId, to: newSessionId, checkpointId: cp.id, at: now },
    ],
    blackboard: cp.snapshot.blackboard || { version: 1, decisions: [], questions: [], notes: [], resolved: false },
    createdAt: now,
    updatedAt: now,
  };
  await saveSessionFn(forked, env);
  return {
    ok: true,
    engine: 'standalone',
    checkpointId: cp.id,
    sourceSessionId: cp.sessionId,
    sessionId: newSessionId,
    messageCount: forked.messages.length,
    title: forked.title,
  };
}

/* ============================================================================
 * 3. Usage & Performance Telemetry Metrics
 * ============================================================================ */

export async function recordRunMetric(event = {}, env = process.env) {
  const file = metricsPath(env);
  const data = await readJsonSafe(file, { version: 1, events: [] });
  const events = Array.isArray(data.events) ? data.events : [];
  events.push({
    id: `mt-${randomUUID().slice(0, 8)}`,
    agentId: String(event.agentId || 'unknown'),
    model: event.model || null,
    mode: String(event.mode || 'direct'),
    phase: String(event.phase || 'work'),
    status: String(event.status || 'ok'),
    tokens: Number(event.tokens) || 0,
    cost: typeof event.cost === 'number' ? event.cost : null,
    durationMs: Number(event.durationMs) || 0,
    firstTextMs: typeof event.firstTextMs === 'number' && Number.isFinite(event.firstTextMs) ? Math.round(event.firstTextMs) : null,
    tokensPerSecond: typeof event.tokensPerSecond === 'number' && Number.isFinite(event.tokensPerSecond) ? Number(event.tokensPerSecond.toFixed(1)) : null,
    recovered: Boolean(event.recovered),
    failoverFrom: event.failoverFrom || null,
    failureCategory: event.failureCategory || null,
    cwd: event.cwd || null,
    at: new Date().toISOString(),
  });
  const trimmed = events.length > MAX_METRIC_EVENTS ? events.slice(-MAX_METRIC_EVENTS) : events;
  await atomicWriteJson(file, { version: 1, updatedAt: new Date().toISOString(), events: trimmed }).catch(() => {});
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

export async function getStandaloneMetrics(env = process.env) {
  const data = await readJsonSafe(metricsPath(env), { version: 1, updatedAt: null, events: [] });
  const events = Array.isArray(data.events) ? data.events : [];
  const byAgent = {};
  const byMode = {};
  const allFirstText = [];
  const allSpeeds = [];
  let totalTokens = 0;
  let totalCost = 0;
  let totalDurationMs = 0;
  let okCount = 0;
  let errorCount = 0;
  let recoveryCount = 0;
  let failoverCount = 0;

  for (const e of events) {
    const ok = e.status === 'ok' || e.status === 'completed';
    if (ok) okCount += 1;
    else errorCount += 1;
    if (e.recovered) recoveryCount += 1;
    if (e.failoverFrom) failoverCount += 1;
    totalTokens += Number(e.tokens) || 0;
    if (typeof e.cost === 'number') totalCost += e.cost;
    totalDurationMs += Number(e.durationMs) || 0;
    if (typeof e.firstTextMs === 'number' && Number.isFinite(e.firstTextMs)) allFirstText.push(e.firstTextMs);
    if (typeof e.tokensPerSecond === 'number' && Number.isFinite(e.tokensPerSecond)) allSpeeds.push(e.tokensPerSecond);

    if (!byAgent[e.agentId]) {
      byAgent[e.agentId] = {
        agentId: e.agentId,
        turns: 0,
        ok: 0,
        errors: 0,
        recoveries: 0,
        failovers: 0,
        tokens: 0,
        cost: 0,
        totalDurationMs: 0,
        firstTextSamples: [],
        speedSamples: [],
        lastModel: null,
      };
    }
    const a = byAgent[e.agentId];
    a.turns += 1;
    if (ok) a.ok += 1;
    else a.errors += 1;
    if (e.recovered) a.recoveries += 1;
    if (e.failoverFrom) a.failovers += 1;
    a.tokens += Number(e.tokens) || 0;
    if (typeof e.cost === 'number') a.cost += e.cost;
    a.totalDurationMs += Number(e.durationMs) || 0;
    if (typeof e.firstTextMs === 'number' && Number.isFinite(e.firstTextMs)) a.firstTextSamples.push(e.firstTextMs);
    if (typeof e.tokensPerSecond === 'number' && Number.isFinite(e.tokensPerSecond)) a.speedSamples.push(e.tokensPerSecond);
    if (e.model) a.lastModel = e.model;

    byMode[e.mode] = (byMode[e.mode] || 0) + 1;
  }

  allFirstText.sort((x, y) => x - y);
  const agents = Object.values(byAgent).map(a => {
    a.firstTextSamples.sort((x, y) => x - y);
    return {
      agentId: a.agentId,
      turns: a.turns,
      successRate: a.turns > 0 ? Number((a.ok / a.turns).toFixed(3)) : 0,
      tokens: a.tokens,
      cost: Number(a.cost.toFixed(6)),
      avgDurationMs: a.turns > 0 ? Math.round(a.totalDurationMs / a.turns) : 0,
      p50FirstTextMs: percentile(a.firstTextSamples, 50),
      p95FirstTextMs: percentile(a.firstTextSamples, 95),
      avgTokensPerSecond: a.speedSamples.length
        ? Number((a.speedSamples.reduce((s, v) => s + v, 0) / a.speedSamples.length).toFixed(1))
        : null,
      recoveries: a.recoveries,
      failovers: a.failovers,
      lastModel: a.lastModel,
    };
  });

  return {
    engine: 'standalone',
    updatedAt: data.updatedAt,
    summary: {
      totalTurns: events.length,
      okTurns: okCount,
      errorTurns: errorCount,
      successRate: events.length > 0 ? Number((okCount / events.length).toFixed(3)) : 1,
      totalTokens,
      totalCost: Number(totalCost.toFixed(6)),
      avgDurationMs: events.length > 0 ? Math.round(totalDurationMs / events.length) : 0,
      p50FirstTextMs: percentile(allFirstText, 50),
      p95FirstTextMs: percentile(allFirstText, 95),
      avgTokensPerSecond: allSpeeds.length
        ? Number((allSpeeds.reduce((s, v) => s + v, 0) / allSpeeds.length).toFixed(1))
        : null,
      recoveryCount,
      failoverCount,
    },
    byAgent: agents,
    byMode,
    recent: events.slice(-15).reverse(),
  };
}
