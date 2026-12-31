/**
 * Optional Clab Local Workspace HTTP API client.
 *
 * Connects to Clab's local Express/Harness server (`server/index.ts`,
 * `server/routes/*.ts`) when `workspaceUrl` is configured (for example
 * `http://127.0.0.1:3000` in dev mode or Clab desktop's local harness port).
 *
 * Security invariants:
 * - Supports `x-clab-token` from explicit config or local `harness-token.json`,
 *   without ever exposing the token in responses or error messages.
 * - All inspection calls are strictly read-only.
 * - Deep Research uses Clab's detached `orchestration: "research"` workflow,
 *   which Clab itself locks to read-only `permissionMode: "plan"`.
 */

import path from 'node:path';
import { redactSecrets } from './config.mjs';
import { resolveAgentVendor } from './catalog.mjs';

function buildHeaders(wsConfig, extra = {}) {
  const headers = {
    Accept: 'application/json',
    ...extra,
  };
  if (wsConfig?.workspaceToken) {
    headers['x-clab-token'] = wsConfig.workspaceToken;
  }
  return headers;
}

async function wsJson(wsConfig, endpoint, options = {}) {
  if (!wsConfig?.workspaceUrl) {
    throw new Error('未配置 Clab workspaceUrl（例如 http://127.0.0.1:3000）。');
  }
  const url = `${wsConfig.workspaceUrl}${endpoint}`;
  const timeoutMs = options.timeoutMs ?? 6000;
  let res;
  try {
    res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(
        wsConfig,
        options.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      ),
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(`无法连接 Clab 工作区服务（${wsConfig.workspaceUrl}）：${raw}`, [wsConfig.workspaceToken]));
  }

  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed.error === 'string' && parsed.error) ||
      text.slice(0, 240) ||
      `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new Error('Clab 工作区服务拒绝访问（401 Unauthorized）；若连接的是桌面打包版 Clab，请确保 clabDataDir 指向含 harness-token.json 的目录。');
    }
    throw new Error(redactSecrets(`Clab 工作区接口错误（${endpoint}, HTTP ${res.status}）：${detail}`, [wsConfig.workspaceToken]));
  }
  return parsed;
}

function sameDir(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export async function probeWorkspace(wsConfig) {
  if (!wsConfig?.workspaceUrl) {
    return { configured: false, reachable: false, url: null, latencyMs: null, authStatus: 'none', activeRuns: 0, error: null };
  }
  const started = Date.now();
  try {
    const health = await wsJson(wsConfig, '/api/health', { timeoutMs: 3500 });
    let authStatus = 'ok';
    let activeRuns = 0;
    let a2aNode = null;
    try {
      const runs = await wsJson(wsConfig, '/api/runs/active?research=1', { timeoutMs: 3500 });
      activeRuns = Array.isArray(runs?.runs) ? runs.runs.length : 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|Unauthorized/i.test(msg)) {
        authStatus = 'unauthorized';
        return {
          configured: true,
          reachable: true,
          url: wsConfig.workspaceUrl,
          latencyMs: Date.now() - started,
          authStatus,
          activeRuns: 0,
          error: msg,
        };
      }
    }
    try {
      const a2a = await wsJson(wsConfig, '/api/a2a/status', { timeoutMs: 3000 });
      if (a2a?.status) {
        a2aNode = {
          enabled: Boolean(a2a.status.enabled),
          running: Boolean(a2a.status.running),
          endpoint: a2a.status.endpoint ?? null,
          node: a2a.status.node ?? null,
          allowAgents: Array.isArray(a2a.config?.allowAgents) ? a2a.config.allowAgents : [],
        };
      }
    } catch {
      // Optional diagnostic field.
    }
    return {
      configured: true,
      reachable: health?.status === 'ok' || true,
      url: wsConfig.workspaceUrl,
      latencyMs: Date.now() - started,
      authStatus,
      activeRuns,
      ...(a2aNode ? { a2aNode } : {}),
      error: null,
    };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      url: wsConfig.workspaceUrl,
      latencyMs: Date.now() - started,
      authStatus: 'error',
      activeRuns: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchWorkspaceAgents(wsConfig) {
  const [roster, catalog] = await Promise.all([
    wsJson(wsConfig, '/api/agents', { timeoutMs: 7000 }),
    wsJson(wsConfig, '/api/model-catalog', { timeoutMs: 5000 }).catch(() => null),
  ]);
  const counts = catalog?.counts && typeof catalog.counts === 'object' ? catalog.counts : {};
  const agents = (Array.isArray(roster?.agents) ? roster.agents : []).map(a => {
    const id = String(a?.id ?? '');
    const defaultModel = a?.defaultModel ?? null;
    // Availability alone does not imply that a client can enforce a given mode.
    // Expose only the capability bits, never provider diagnostics or command lines.
    const support = a?.permissionSupport;
    const permissionModes = !support?.externallyManaged && Array.isArray(support?.enforced)
      ? support.enforced.filter(mode => ['default', 'plan', 'acceptEdits'].includes(mode)
        && !support.deviates?.includes(mode))
      : [];
    return {
      id,
      name: String(a?.name ?? id),
      vendor: a?.vendor || resolveAgentVendor(id, defaultModel),
      kind: a?.kind ?? 'cli',
      availability: a?.status?.availability ?? 'unknown',
      installed: a?.status?.installed === true,
      // An isolated-review setup failure says nothing about ordinary Codex
      // replies. Clab marks the whole client "unknown" for this one case.
      runtimeFailed: Boolean(a?.status?.probeState === 'timeout' ||
        (a?.status?.lastError && !(id === 'codex' && /^独立审阅需要支持临时会话的 Codex/.test(a.status.lastError)))),
      permissionModes,
      detail: a?.status?.detail ?? a?.status?.reason ?? null,
      defaultModel,
      capabilities: Array.isArray(a?.capabilities) ? a.capabilities : [],
      modelCount:
        id === 'workbuddy' && typeof catalog?.workbuddyCount === 'number'
          ? catalog.workbuddyCount
          : typeof counts[id] === 'number'
            ? counts[id]
            : null,
      custom: Boolean(a?.custom),
    };
  });
  return {
    liveRoster: true,
    readyCount: agents.filter(a => a.availability === 'ready').length,
    totalCount: agents.length,
    agents,
  };
}

export async function fetchWorkspaceSessions(wsConfig, options = {}) {
  const limit = Math.min(40, Math.max(1, Math.floor(Number(options.limit) || 20)));
  const [sessionsRes, runsRes] = await Promise.all([
    wsJson(wsConfig, '/api/sessions', { timeoutMs: 6000 }),
    wsJson(wsConfig, '/api/runs/active?research=1', { timeoutMs: 4000 }).catch(() => ({ runs: [], researchSessionIds: [] })),
  ]);
  const activeSessionIds = new Set([
    ...(Array.isArray(runsRes?.runs) ? runsRes.runs.map(r => r?.sessionId).filter(Boolean) : []),
    ...(Array.isArray(runsRes?.researchSessionIds) ? runsRes.researchSessionIds : []),
  ]);

  let list = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : [];
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : null;
  if (options.projectOnly && projectRoot) {
    list = list.filter(s => sameDir(s?.cwd, projectRoot));
  }

  return {
    totalMatched: list.length,
    activeRuns: Array.isArray(runsRes?.runs) ? runsRes.runs : [],
    sessions: list.slice(0, limit).map(s => {
      let members = [];
      if (typeof s?.agent_ids === 'string' && s.agent_ids) {
        try {
          const parsed = JSON.parse(s.agent_ids);
          if (Array.isArray(parsed)) members = parsed;
        } catch {
          members = [];
        }
      }
      return {
        id: s.id,
        title: s.title || s.id,
        kind: s.kind || 'direct',
        agentId: s.agent_id || null,
        members,
        orchestration: s.orchestration || null,
        cwd: s.cwd || null,
        matchesProject: projectRoot ? sameDir(s.cwd, projectRoot) : false,
        permissionMode: s.permission_mode || null,
        messageCount: s.message_count ?? s.messageCount ?? null,
        active: activeSessionIds.has(s.id),
        updatedAt: s.updated_at || s.created_at || null,
      };
    }),
  };
}

export async function fetchWorkspaceSessionDetail(wsConfig, sessionId, options = {}) {
  const messageLimit = Math.min(30, Math.max(1, Math.floor(Number(options.limit) || 12)));
  const detail = await wsJson(wsConfig, `/api/sessions/${encodeURIComponent(sessionId)}`, { timeoutMs: 7000 });
  const session = detail?.session ?? {};
  const messages = Array.isArray(detail?.messages) ? detail.messages.slice(-messageLimit) : [];

  let blackboard = null;
  if (session.kind === 'group') {
    const bb = await wsJson(
      wsConfig,
      `/api/blackboard?sessionId=${encodeURIComponent(sessionId)}`,
      { timeoutMs: 4000 },
    ).catch(() => null);
    blackboard = bb?.state ?? null;
  }

  return {
    session: {
      id: session.id ?? sessionId,
      title: session.title ?? '',
      kind: session.kind ?? 'direct',
      agentId: session.agent_id ?? null,
      orchestration: session.orchestration ?? null,
      cwd: session.cwd ?? null,
      permissionMode: session.permission_mode ?? null,
      updatedAt: session.updated_at ?? null,
    },
    dangling: detail?.dangling ?? null,
    totalMessages: Array.isArray(detail?.messages) ? detail.messages.length : 0,
    messages: messages.map(m => ({
      id: m.id,
      role: m.role,
      authorAgentId: m.author_agent_id ?? null,
      model: m.model ?? null,
      createdAt: m.created_at ?? null,
      content: typeof m.content === 'string' && m.content.length > 4000
        ? `${m.content.slice(0, 4000)}\n…[已截断]`
        : String(m.content ?? ''),
    })),
    ...(blackboard ? { blackboard } : {}),
  };
}

export async function fetchWorkspaceBlackboard(wsConfig, sessionId, withHistory = false) {
  const query = `sessionId=${encodeURIComponent(sessionId)}${withHistory ? '&history=1' : ''}`;
  return wsJson(wsConfig, `/api/blackboard?${query}`, { timeoutMs: 5000 });
}

export async function fetchWorkspaceKnowledgeQuery(wsConfig, options) {
  const body = {
    query: String(options.query ?? '').trim(),
    scope: options.scope || 'all',
    kbScope: options.kbScope || 'workspace',
    limit: Math.min(20, Math.max(1, Math.floor(Number(options.limit) || 8))),
    ...(options.revision ? { revision: Math.floor(Number(options.revision)) } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  };
  const data = await wsJson(wsConfig, '/api/knowledge/query', {
    method: 'POST',
    body,
    timeoutMs: 12000,
  });
  return {
    transport: 'workspace-api',
    ...data,
  };
}

export async function fetchWorkspaceKnowledgeStatus(wsConfig) {
  const [status, revisions] = await Promise.all([
    wsJson(wsConfig, '/api/knowledge/status', { timeoutMs: 5000 }),
    wsJson(wsConfig, '/api/knowledge/revisions', { timeoutMs: 5000 }).catch(() => ({ revisions: [] })),
  ]);
  return {
    ...status,
    revisions: Array.isArray(revisions?.revisions) ? revisions.revisions.slice(0, 20) : [],
  };
}

export async function fetchWorkspaceAttention(wsConfig) {
  return wsJson(wsConfig, '/api/attention', { timeoutMs: 5000 });
}

export async function fetchWorkspaceResearchStatus(wsConfig, sessionId) {
  return wsJson(wsConfig, `/api/research/${encodeURIComponent(sessionId)}`, { timeoutMs: 6000 });
}

/**
 * Starts a detached Clab Deep Research session (`orchestration: "research"`).
 * Clab locks research mode to read-only `permissionMode: "plan"` and explicitly
 * continues executing in the background after the SSE client disconnects
 * (`server/routes/chat.ts`: `if (res.writableEnded || isResearch) return;`).
 */
export async function startWorkspaceDeepResearch(wsConfig, options) {
  const prompt = String(options.prompt ?? '').trim();
  if (!prompt) throw new Error('研究问题 prompt 不能为空。');
  const agents = Array.isArray(options.agents) ? options.agents.filter(Boolean) : [];
  if (agents.length === 0) {
    throw new Error('深度研究至少需要指定 1 位可用 Agent（建议 2–4 位）。');
  }
  const cwd = path.resolve(options.projectRoot);
  const title = (options.title?.trim() || `[Rho Research] ${prompt.slice(0, 40)}`).slice(0, 120);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
  let res;
  try {
    res = await fetch(`${wsConfig.workspaceUrl}/api/group-chat`, {
      method: 'POST',
      headers: buildHeaders(wsConfig, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify({
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        message: prompt,
        title,
        agentIds: agents,
        orchestration: 'research',
        cwd,
        permissionMode: 'plan',
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw new Error(redactSecrets(`启动 Clab 深度研究失败：${err instanceof Error ? err.message : String(err)}`, [wsConfig.workspaceToken]));
  }

  if (!res.ok) {
    clearTimeout(timer);
    const errText = await res.text().catch(() => '');
    let detail = errText.slice(0, 240);
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error) detail = String(parsed.error);
    } catch {
      // Keep raw excerpt.
    }
    throw new Error(redactSecrets(`Clab 拒绝启动深度研究（HTTP ${res.status}）：${detail}`, [wsConfig.workspaceToken]));
  }

  let initEvent = null;
  let errorEvent = null;
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        const jsonText = line.slice(5).trim();
        if (!jsonText) continue;
        let ev;
        try {
          ev = JSON.parse(jsonText);
        } catch {
          continue;
        }
        if (ev?.type === 'group_init' && ev.sessionId) {
          initEvent = ev;
          break;
        }
        if (ev?.type === 'error') {
          errorEvent = ev.message || '深度研究启动失败';
          break;
        }
      }
      if (initEvent || errorEvent) break;
    }
  } catch (err) {
    if (!initEvent && !controller.signal.aborted) {
      throw new Error(redactSecrets(`读取 Clab 深度研究握手事件失败：${err instanceof Error ? err.message : String(err)}`, [wsConfig.workspaceToken]));
    }
  } finally {
    clearTimeout(timer);
    try {
      await reader?.cancel();
    } catch {
      // Safe detach: Clab research mode continues running after stream closes.
    }
  }

  if (errorEvent) throw new Error(errorEvent);
  if (!initEvent?.sessionId) {
    throw new Error('Clab 未返回深度研究 sessionId（group_init）；请检查成员可用状态。');
  }

  const researchState = await fetchWorkspaceResearchStatus(wsConfig, initEvent.sessionId).catch(() => null);
  return {
    started: true,
    sessionId: initEvent.sessionId,
    userMessageId: initEvent.userMessageId ?? null,
    orchestration: 'research',
    permissionMode: 'plan',
    members: initEvent.members ?? agents,
    projectPath: cwd,
    researchState,
    note: 'Clab 深度研究已在后台独立运行（只读 plan 模式）。请用 workspace-inspect(kind="research", sessionId) 轮询进度，不要重复提交。',
  };
}

export async function stopWorkspaceDeepResearch(wsConfig, sessionId) {
  return wsJson(wsConfig, `/api/research/${encodeURIComponent(sessionId)}/stop`, {
    method: 'POST',
    body: {},
    timeoutMs: 6000,
  });
}

export async function resumeWorkspaceDeepResearch(wsConfig, sessionId) {
  return wsJson(wsConfig, `/api/research/${encodeURIComponent(sessionId)}/resume`, {
    method: 'POST',
    body: {},
    timeoutMs: 6000,
  });
}

// ── Clab 0.2.4 / 0.2.4.1 Workspace Intelligence, Governance & Steering APIs ──

export async function fetchWorkspaceTaskBoard(wsConfig) {
  return wsJson(wsConfig, '/api/task-board', { timeoutMs: 6000 });
}

export async function fetchWorkspaceMetrics(wsConfig) {
  const [overview, usage, quotas] = await Promise.all([
    wsJson(wsConfig, '/api/metrics/overview', { timeoutMs: 6000 }).catch(() => null),
    wsJson(wsConfig, '/api/metrics/usage', { timeoutMs: 6000 }).catch(() => null),
    wsJson(wsConfig, '/api/metrics/quotas', { timeoutMs: 5000 }).catch(() => null),
  ]);
  return { overview, usage, quotas };
}

export async function fetchWorkspaceLibrary(wsConfig, options = {}) {
  const q = typeof options.query === 'string' && options.query.trim() ? options.query.trim() : '';
  const limit = Math.min(30, Math.max(1, Math.floor(Number(options.limit) || 12)));
  const [stats, kgStats, papersRes] = await Promise.all([
    wsJson(wsConfig, '/api/library/stats', { timeoutMs: 5000 }).catch(() => null),
    wsJson(wsConfig, '/api/library/kg/stats', { timeoutMs: 5000 }).catch(() => null),
    wsJson(
      wsConfig,
      `/api/library/papers?limit=${limit}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
      { timeoutMs: 6000 },
    ).catch(() => ({ papers: [] })),
  ]);
  let evidence = null;
  let kgNodes = null;
  if (q) {
    const [evRes, kgRes] = await Promise.all([
      wsJson(wsConfig, '/api/library/evidence/search', {
        method: 'POST',
        body: { q, limit, ...(options.paperId ? { paperId: options.paperId } : {}) },
        timeoutMs: 10000,
      }).catch(() => null),
      wsJson(wsConfig, `/api/library/kg/search?q=${encodeURIComponent(q)}&limit=${limit}`, { timeoutMs: 5000 }).catch(() => null),
    ]);
    evidence = evRes;
    kgNodes = Array.isArray(kgRes?.nodes) ? kgRes.nodes : null;
  }
  return {
    stats,
    kgStats,
    papers: Array.isArray(papersRes?.papers) ? papersRes.papers : [],
    ...(evidence ? { evidence } : {}),
    ...(kgNodes ? { kgNodes } : {}),
  };
}

export async function verifyWorkspaceEvidence(wsConfig, claims) {
  const clean = (Array.isArray(claims) ? claims : [])
    .slice(0, 50)
    .map(c => ({
      claim: String(c?.claim ?? '').trim(),
      ...(typeof c?.quote === 'string' && c.quote.trim() ? { quote: c.quote.trim() } : {}),
      ...(Array.isArray(c?.spanIds) && c.spanIds.length ? { spanIds: c.spanIds.map(String) } : {}),
    }))
    .filter(c => c.claim);
  if (clean.length === 0) throw new Error('claims 不能为空。');
  return wsJson(wsConfig, '/api/library/evidence/verify', {
    method: 'POST',
    body: { claims: clean },
    timeoutMs: 15000,
  });
}

export async function fetchWorkspaceMemstore(wsConfig, options = {}) {
  const params = new URLSearchParams();
  if (options.status) params.set('status', String(options.status));
  if (options.scope) params.set('scope', String(options.scope));
  if (options.type) params.set('type', String(options.type));
  if (options.query) params.set('q', String(options.query));
  params.set('limit', String(Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 30)))));

  const [summary, listRes, conflictsRes, contextRes] = await Promise.all([
    wsJson(wsConfig, '/api/memstore/summary', { timeoutMs: 5000 }).catch(() => null),
    wsJson(wsConfig, `/api/memstore?${params.toString()}`, { timeoutMs: 6000 }).catch(() => ({ memories: [] })),
    wsJson(wsConfig, '/api/memstore/conflicts', { timeoutMs: 5000 }).catch(() => ({ conflicts: [] })),
    options.cwd
      ? wsJson(
          wsConfig,
          `/api/memstore/context?cwd=${encodeURIComponent(options.cwd)}&intent=${encodeURIComponent(options.intent || 'startup')}${options.query ? `&q=${encodeURIComponent(options.query)}` : ''}`,
          { timeoutMs: 5000 },
        ).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    summary,
    memories: Array.isArray(listRes?.memories) ? listRes.memories : [],
    conflicts: Array.isArray(conflictsRes?.conflicts) ? conflictsRes.conflicts : [],
    ...(contextRes ? { context: contextRes.injection ?? contextRes } : {}),
  };
}

export async function fetchWorkspaceTimeline(wsConfig, sessionId) {
  const sid = encodeURIComponent(sessionId);
  const [timeline, highlights, checkpoints, recovery] = await Promise.all([
    wsJson(wsConfig, `/api/agent-messages/timeline?sessionId=${sid}`, { timeoutMs: 5000 }).catch(() => null),
    wsJson(wsConfig, `/api/sessions/${sid}/task-highlights`, { timeoutMs: 5000 }).catch(() => null),
    wsJson(wsConfig, `/api/run-checkpoints?sessionId=${sid}`, { timeoutMs: 5000 }).catch(() => ({ checkpoints: [] })),
    wsJson(wsConfig, `/api/group-chat/recovery?sessionId=${sid}`, { timeoutMs: 4000 }).catch(() => null),
  ]);
  return {
    sessionId,
    timeline,
    highlights,
    checkpoints: Array.isArray(checkpoints?.checkpoints) ? checkpoints.checkpoints : [],
    recovery,
  };
}

export async function fetchWorkspaceRuntimes(wsConfig) {
  const [runtimes, customAcp, schedules] = await Promise.all([
    wsJson(wsConfig, '/api/agent-runtimes', { timeoutMs: 5000 }).catch(() => ({ runtimes: [] })),
    wsJson(wsConfig, '/api/agents/custom-acp', { timeoutMs: 5000 }).catch(() => ({ agents: [] })),
    wsJson(wsConfig, '/api/schedules', { timeoutMs: 5000 }).catch(() => ({ tasks: [] })),
  ]);
  return {
    runtimes: Array.isArray(runtimes?.runtimes) ? runtimes.runtimes : [],
    customAcp: Array.isArray(customAcp?.agents) ? customAcp.agents : [],
    schedules: Array.isArray(schedules?.tasks) ? schedules.tasks : [],
    timeZone: schedules?.timeZone ?? null,
  };
}

export async function fetchWorkspaceVerify(wsConfig, options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : '';
  const [commands, results] = await Promise.all([
    cwd ? wsJson(wsConfig, `/api/verify/commands?cwd=${encodeURIComponent(cwd)}`, { timeoutMs: 6000 }).catch(() => null) : Promise.resolve(null),
    options.sessionId
      ? wsJson(wsConfig, `/api/verify/results?sessionId=${encodeURIComponent(options.sessionId)}`, { timeoutMs: 5000 }).catch(() => null)
      : Promise.resolve(null),
  ]);
  return { cwd: cwd || null, commands, results };
}

export async function fetchWorkspaceGroupRecovery(wsConfig, sessionId) {
  return wsJson(wsConfig, `/api/group-chat/recovery?sessionId=${encodeURIComponent(sessionId)}`, { timeoutMs: 5000 });
}

export async function adjustWorkspaceGroupChat(wsConfig, { sessionId, roundId, action = 'steer', text, taskId }) {
  const body = {
    sessionId,
    roundId,
    action,
    ...(action === 'steer' ? { text: String(text ?? '').trim() } : {}),
    ...(action === 'stop' && taskId ? { taskId: String(taskId) } : {}),
  };
  return wsJson(wsConfig, '/api/group-chat/adjust', {
    method: 'POST',
    body,
    timeoutMs: 8000,
  });
}

export async function pinWorkspaceBlackboard(wsConfig, { sessionId, kind, text }) {
  return wsJson(wsConfig, '/api/blackboard/pin', {
    method: 'POST',
    body: { sessionId, kind, text },
    timeoutMs: 6000,
  });
}

export async function archiveWorkspaceBlackboard(wsConfig, { sessionId }) {
  return wsJson(wsConfig, '/api/blackboard/archive', {
    method: 'POST',
    body: { sessionId },
    timeoutMs: 6000,
  });
}

export async function resolveWorkspaceBlackboard(wsConfig, { sessionId, version }) {
  return wsJson(wsConfig, '/api/blackboard/resolve', {
    method: 'POST',
    body: { sessionId, version: Math.floor(Number(version)) },
    timeoutMs: 6000,
  });
}

export async function consolidateWorkspaceMemstore(wsConfig) {
  return wsJson(wsConfig, '/api/memstore/consolidate', {
    method: 'POST',
    body: {},
    timeoutMs: 10000,
  });
}

export async function reflectWorkspaceMemstore(wsConfig, options = {}) {
  return wsJson(wsConfig, '/api/memstore/reflect', {
    method: 'POST',
    body: options.sessionId ? { sessionId: options.sessionId } : {},
    timeoutMs: 15000,
  });
}

export async function forkWorkspaceCheckpoint(wsConfig, checkpointId) {
  return wsJson(wsConfig, `/api/run-checkpoints/${encodeURIComponent(checkpointId)}/fork`, {
    method: 'POST',
    body: {},
    timeoutMs: 8000,
  });
}
