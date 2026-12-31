/**
 * Rho third-party plugin host for Clab (`lineex.clab`).
 *
 * Bridges Rho with a local or remote Clab node over:
 * 1. Clab A2A v1.0 (`run_agent` locked to read-only `plan` mode, `knowledge_query`,
 *    `getTask`, `listTasks`, `cancelTask`), plus multi-agent collaboration batches.
 * 2. Optional Clab Local Workspace HTTP API (live agent roster, sessions, group
 *    blackboards, structured knowledge gateway, detached read-only Deep Research).
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  CLAB_BUILTIN_AGENTS,
  assessVendorIndependence,
  displayNameForAgent,
  resolveAgentVendor,
} from './lib/catalog.mjs';
import {
  AGENT_ID_PATTERN,
  configPath,
  detectLocalClab,
  loadConfig,
  loadOptionalWorkspaceConfig,
  normalizeAgentList,
  readRawConfigFile,
  sanitizeConfigForDisplay,
  syncFromLocalClab,
  updateNonSecretSettings,
  validateConfig,
} from './lib/config.mjs';
import {
  PLAN_FOCUSES,
  TEAM_MODES,
  buildPlanPrompt,
  buildTeamJobs,
} from './lib/protocols.mjs';
import {
  cancelNodeTask,
  createClientFactory,
  getTaskStatus,
  listNodeTasks,
  probeA2ANode,
  queryKnowledgeViaA2A,
  submitAgentTask,
  waitForTask,
  waitForTasksBatch,
} from './lib/a2a.mjs';
import {
  fetchWorkspaceAgents,
  fetchWorkspaceAttention,
  fetchWorkspaceBlackboard,
  fetchWorkspaceKnowledgeQuery,
  fetchWorkspaceKnowledgeStatus,
  fetchWorkspaceResearchStatus,
  fetchWorkspaceSessionDetail,
  fetchWorkspaceSessions,
  probeWorkspace,
  resumeWorkspaceDeepResearch,
  startWorkspaceDeepResearch,
  stopWorkspaceDeepResearch,
} from './lib/workspace.mjs';
import {
  getBatch,
  listBatches,
  recordBatch,
  updateTasksInStore,
} from './lib/batch-store.mjs';
import {
  TEAM_CHAT_MODES,
  listTeamRuns,
  pollTeamChat,
  startOrSendTeamChat,
  stopTeamChat,
} from './lib/team-chat.mjs';

export { configPath, validateConfig };
const pluginVersion = createRequire(import.meta.url)('./package.json').version;

function requireProjectRoot(context) {
  return path.resolve(context?.projectRoot || process.cwd());
}

function summarizeBatchCounts(tasks) {
  const counts = { total: tasks.length, completed: 0, running: 0, failed: 0, canceled: 0, other: 0 };
  for (const t of tasks) {
    if (t.state === 'completed') counts.completed += 1;
    else if (t.state === 'submitted' || t.state === 'working') counts.running += 1;
    else if (t.state === 'failed' || t.state === 'rejected' || t.state === 'submit-failed') counts.failed += 1;
    else if (t.state === 'canceled') counts.canceled += 1;
    else counts.other += 1;
  }
  return counts;
}

async function handleStatus(input, context) {
  if (context?.check) {
    return {
      dryRun: true,
      configured: false,
      config: { configPath: configPath(), activeProfile: input?.profile || 'default', profiles: [] },
      a2a: { reachable: false, authStatus: 'unverified' },
      workspace: { configured: false, reachable: false },
      localClab: { found: false },
      recentBatchCount: 0,
    };
  }
  const filename = configPath();
  const rawState = await readRawConfigFile(filename);
  const display = sanitizeConfigForDisplay(rawState.raw, filename, input?.profile);
  const [localClab, wsConfig, batches] = await Promise.all([
    detectLocalClab(display.clabDataDir),
    loadOptionalWorkspaceConfig({ filename, profile: input?.profile }),
    listBatches({ projectRoot: context?.projectRoot, limit: 60 }),
  ]);

  let a2a = {
    reachable: false,
    baseUrl: display.baseUrl,
    latencyMs: null,
    node: null,
    card: null,
    authStatus: display.configured ? 'unverified' : 'unconfigured',
    totalTasks: null,
    error: display.configured ? null : (display.validationError || rawState.error || '尚未配置 Clab A2A 连接。'),
  };
  let workspace = {
    configured: Boolean(wsConfig?.workspaceUrl),
    autoDetected: Boolean(wsConfig?.workspaceAutoDetected),
    reachable: false,
    url: wsConfig?.workspaceUrl ?? null,
    latencyMs: null,
    authStatus: wsConfig?.workspaceUrl ? 'unverified' : 'none',
    activeRuns: 0,
    error: null,
  };

  const probeNetwork = input?.probe !== false;
  if (probeNetwork) {
    const tasks = [];
    if (display.configured) {
      tasks.push(
        loadConfig({ filename, profile: input?.profile })
          .then(cfg => probeA2ANode(cfg))
          .then(res => { a2a = res; })
          .catch(err => { a2a.error = err instanceof Error ? err.message : String(err); }),
      );
    }
    if (wsConfig?.workspaceUrl) {
      tasks.push(
        probeWorkspace(wsConfig)
          .then(res => { workspace = { ...res, autoDetected: Boolean(wsConfig?.workspaceAutoDetected) }; })
          .catch(err => { workspace.error = err instanceof Error ? err.message : String(err); }),
      );
    }
    await Promise.all(tasks);
  }

  return {
    pluginVersion,
    projectRoot: context?.projectRoot ? path.resolve(context.projectRoot) : null,
    configured: display.configured,
    configError: rawState.error,
    config: display,
    a2a,
    workspace,
    localClab,
    recentBatchCount: batches.length,
  };
}

async function handleSyncLocalClab(input, context) {
  if (input?.agentId !== undefined && !AGENT_ID_PATTERN.test(String(input.agentId).trim())) {
    throw new Error('agentId 格式无效。');
  }
  if (context?.check) {
    return {
      dryRun: true,
      synced: false,
      configPath: configPath(),
      note: 'dry-run 模式不读取本机 Clab 配置或写入文件。',
    };
  }
  return syncFromLocalClab({
    clabDataDir: input?.clabDataDir,
    agentId: input?.agentId,
    workspaceUrl: input?.workspaceUrl,
  });
}

async function handleUpdateSettings(input, context) {
  if ('token' in (input ?? {}) || 'workspaceToken' in (input ?? {})) {
    throw new Error('安全限制：不得通过工具或界面提交令牌。');
  }
  if (input?.agentId !== undefined && !AGENT_ID_PATTERN.test(String(input.agentId).trim())) {
    throw new Error('agentId 格式无效。');
  }
  if (context?.check) {
    return {
      dryRun: true,
      updated: false,
      configPath: configPath(),
      note: 'dry-run 模式不修改配置文件。',
    };
  }
  const updated = await updateNonSecretSettings(input);
  return { updated: true, config: updated };
}

async function handleSubmitPlan(input, context) {
  const projectRoot = requireProjectRoot(context);
  const focus = PLAN_FOCUSES.includes(input?.focus) ? input.focus : 'plan';
  const promptText = buildPlanPrompt({
    prompt: input?.prompt,
    projectRoot,
    focus,
    contextFiles: input?.contextFiles,
  });

  if (input?.agentId !== undefined && !AGENT_ID_PATTERN.test(String(input.agentId).trim())) {
    throw new Error('agentId 格式无效。');
  }
  if (context?.check) {
    return { taskId: 'check-task', state: 'submitted', permissionMode: 'plan' };
  }

  const config = await loadConfig({ profile: input?.profile });
  const agentId = input?.agentId?.trim() || config.agentId;
  const model = input?.model?.trim() || config.defaultModel || undefined;
  const title = input?.title?.trim() || String(input.prompt).trim().slice(0, 60);

  const submitted = await submitAgentTask(config, {
    prompt: promptText,
    title,
    projectRoot,
    agentId,
    model,
  });

  const batchId = `plan-${randomUUID().slice(0, 8)}`;
  await recordBatch({
    batchId,
    mode: focus,
    title,
    profile: config.profile,
    projectRoot,
    tasks: [
      {
        agentId,
        displayName: displayNameForAgent(agentId),
        vendor: resolveAgentVendor(agentId, model),
        model: model ?? null,
        role: focus,
        roleLabel: focus,
        taskId: submitted.taskId,
        state: submitted.state,
        text: submitted.text,
        error: submitted.error ?? null,
      },
    ],
  }).catch(() => {
    // Non-fatal: task is already created on Clab.
  });

  return {
    ...submitted,
    batchId,
    focus,
    profile: config.profile,
    vendor: resolveAgentVendor(agentId, model),
    note: 'Clab 获得当前问题和项目路径；Rho 插件仅以只读 plan 模式提交。',
  };
}

async function handleDelegateTeam(input, context) {
  const projectRoot = requireProjectRoot(context);
  const mode = input?.mode;
  if (!TEAM_MODES.includes(mode)) {
    throw new Error(`不支持的协作模式：${mode}（可选：${TEAM_MODES.join(' / ')}）。`);
  }

  if (context?.check) {
    const plan = buildTeamJobs({
      mode,
      prompt: input?.prompt,
      title: input?.title,
      projectRoot,
      agents: input?.agents,
      fallbackAgents: ['codex', 'claude'],
      material: input?.material,
      criteria: input?.criteria,
      assignments: input?.assignments,
      contextFiles: input?.contextFiles,
    });
    return {
      dryRun: true,
      batchId: 'check-batch',
      mode: plan.mode,
      title: plan.title,
      permissionMode: 'plan',
      independence: plan.independence,
      tasks: plan.jobs.map((job, idx) => ({
        agentId: job.agentId,
        displayName: job.displayName,
        vendor: job.vendor,
        model: job.model,
        role: job.role,
        roleLabel: job.roleLabel,
        taskId: `check-task-${idx + 1}`,
        state: 'submitted',
      })),
    };
  }

  const config = await loadConfig({ profile: input?.profile });
  const fallbackAgents =
    config.defaultAgents && config.defaultAgents.length > 0
      ? config.defaultAgents
      : [config.agentId];

  const plan = buildTeamJobs({
    mode,
    prompt: input?.prompt,
    title: input?.title,
    projectRoot,
    agents: input?.agents,
    fallbackAgents,
    defaultModel: config.defaultModel,
    material: input?.material,
    criteria: input?.criteria,
    assignments: input?.assignments,
    contextFiles: input?.contextFiles,
  });

  const client = await createClientFactory().createFromUrl(config.baseUrl);
  const settled = await Promise.allSettled(
    plan.jobs.map(job =>
      submitAgentTask(
        config,
        {
          prompt: job.prompt,
          title: job.title,
          projectRoot,
          agentId: job.agentId,
          model: job.model ?? undefined,
          timeoutMs: 18000,
        },
        client,
      ),
    ),
  );

  const tasks = plan.jobs.map((job, idx) => {
    const outcome = settled[idx];
    if (outcome.status === 'fulfilled') {
      return {
        agentId: job.agentId,
        displayName: job.displayName,
        vendor: job.vendor,
        model: job.model,
        role: job.role,
        roleLabel: job.roleLabel,
        taskId: outcome.value.taskId,
        state: outcome.value.state,
        terminal: outcome.value.terminal,
        ...(outcome.value.text ? { text: outcome.value.text } : {}),
        error: outcome.value.error ?? null,
      };
    }
    return {
      agentId: job.agentId,
      displayName: job.displayName,
      vendor: job.vendor,
      model: job.model,
      role: job.role,
      roleLabel: job.roleLabel,
      taskId: null,
      state: 'submit-failed',
      terminal: true,
      error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    };
  });

  const submittedCount = tasks.filter(t => Boolean(t.taskId)).length;
  if (submittedCount === 0) {
    const firstErr = tasks.find(t => t.error)?.error || '全部子任务提交失败。';
    throw new Error(`多 Agent 协作提交失败：${firstErr}`);
  }

  const batchId = `${mode}-${randomUUID().slice(0, 8)}`;
  await recordBatch({
    batchId,
    mode: plan.mode,
    title: plan.title,
    profile: config.profile,
    projectRoot,
    independence: plan.independence,
    tasks,
  }).catch(() => {});

  return {
    batchId,
    mode: plan.mode,
    title: plan.title,
    profile: config.profile,
    permissionMode: 'plan',
    projectPath: projectRoot,
    independence: plan.independence,
    counts: summarizeBatchCounts(tasks),
    tasks,
    note: `已向 ${submittedCount}/${tasks.length} 位 Clab 成员并行提交只读 plan 任务。请使用 wait-batch(batchId="${batchId}") 轮询对比结果，不要重复提交。`,
  };
}

async function handleTaskStatus(input, context) {
  const taskId = String(input?.taskId ?? '').trim();
  if (!taskId) throw new Error('taskId 不能为空。');
  if (context?.check) return { taskId, state: 'working', terminal: false };

  const config = await loadConfig({ profile: input?.profile });
  const status = await getTaskStatus(config, taskId);
  await updateTasksInStore(new Map([[taskId, status]])).catch(() => {});
  return status;
}

async function handleWaitTask(input, context) {
  const taskId = String(input?.taskId ?? '').trim();
  if (!taskId) throw new Error('taskId 不能为空。');
  if (context?.check) return { taskId, state: 'working', terminal: false, waitedMs: 0 };

  const config = await loadConfig({ profile: input?.profile });
  const result = await waitForTask(config, taskId, input?.timeoutMs);
  await updateTasksInStore(new Map([[taskId, result]])).catch(() => {});
  return result;
}

async function handleWaitBatch(input, context) {
  const batchId = typeof input?.batchId === 'string' && input.batchId.trim() ? input.batchId.trim() : null;
  const explicitIds = Array.isArray(input?.taskIds)
    ? input.taskIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim())
    : [];
  if (!batchId && explicitIds.length === 0) {
    throw new Error('wait-batch 需要提供 batchId 或 taskIds。');
  }
  if (context?.check) {
    return {
      dryRun: true,
      batchId,
      allTerminal: false,
      waitedMs: 0,
      counts: { total: explicitIds.length, completed: 0, running: explicitIds.length, failed: 0, canceled: 0, other: 0 },
      tasks: [],
    };
  }

  let stored = null;
  if (batchId) {
    stored = await getBatch(batchId);
    if (!stored && explicitIds.length === 0) {
      throw new Error(`未在本地协作台账中找到批次：${batchId}`);
    }
  }

  const profile = input?.profile || stored?.profile;
  const config = await loadConfig({ profile });

  const entries = stored
    ? stored.tasks
    : explicitIds.map((id, idx) => ({
        agentId: 'unknown',
        displayName: `Task ${idx + 1}`,
        vendor: 'Unknown',
        model: null,
        role: `task-${idx + 1}`,
        roleLabel: `任务 ${idx + 1}`,
        taskId: id,
        state: 'submitted',
        error: null,
      }));

  const pollIds = entries.map(e => e.taskId).filter(Boolean);
  const { waitedMs, statuses } = pollIds.length > 0
    ? await waitForTasksBatch(config, pollIds, input?.timeoutMs)
    : { waitedMs: 0, statuses: new Map() };

  await updateTasksInStore(statuses).catch(() => {});

  const mergedTasks = entries.map(entry => {
    const live = entry.taskId ? statuses.get(entry.taskId) : null;
    if (!live) return entry;
    return {
      ...entry,
      state: live.state,
      terminal: Boolean(live.terminal),
      ...(live.timestamp ? { timestamp: live.timestamp } : {}),
      ...(live.statusMessage ? { statusMessage: live.statusMessage } : {}),
      ...(live.text ? { text: live.text } : entry.text ? { text: entry.text } : {}),
      ...(live.error ? { error: live.error } : entry.error ? { error: entry.error } : {}),
    };
  });

  const counts = summarizeBatchCounts(mergedTasks);
  return {
    batchId: stored?.batchId ?? batchId,
    mode: stored?.mode ?? 'batch',
    title: stored?.title ?? null,
    profile: config.profile,
    independence: stored?.independence ?? null,
    waitedMs,
    allTerminal: counts.running === 0,
    pending: counts.running > 0,
    counts,
    tasks: mergedTasks,
  };
}

async function handleListTasks(input, context) {
  const limit = Math.min(50, Math.max(1, Math.floor(Number(input?.limit) || 20)));
  if (context?.check) {
    return {
      dryRun: true,
      batches: [],
      nodeTasks: { supported: true, totalSize: 0, tasks: [] },
    };
  }
  const batches = await listBatches({
    projectRoot: input?.allProjects ? null : context?.projectRoot,
    limit,
  });

  let nodeTasks = { supported: false, totalSize: 0, nextPageToken: null, tasks: [], note: '未请求远端列表。' };
  if (input?.includeNode !== false) {
    try {
      const config = await loadConfig({ profile: input?.profile });
      nodeTasks = await listNodeTasks(config, {
        limit,
        status: input?.status,
        pageToken: input?.pageToken,
        includeArtifacts: input?.includeArtifacts === true,
      });
    } catch (err) {
      nodeTasks = {
        supported: false,
        totalSize: 0,
        nextPageToken: null,
        tasks: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { batches, nodeTasks };
}

async function handleCancelTask(input, context) {
  const taskId = typeof input?.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null;
  const batchId = typeof input?.batchId === 'string' && input.batchId.trim() ? input.batchId.trim() : null;
  if (!taskId && !batchId) {
    throw new Error('cancel-task 需要提供 taskId 或 batchId。');
  }
  if (context?.check) {
    return {
      dryRun: true,
      canceled: true,
      results: [{ taskId: taskId || 'check-task', state: 'canceled', canceled: true }],
    };
  }

  let targetIds = [];
  let profile = input?.profile;
  if (taskId) {
    targetIds = [taskId];
  } else if (batchId) {
    const batch = await getBatch(batchId);
    if (!batch) throw new Error(`未找到批次：${batchId}`);
    profile = profile || batch.profile;
    targetIds = (batch.tasks ?? [])
      .filter(t => t.taskId && !['completed', 'failed', 'canceled', 'rejected', 'submit-failed'].includes(t.state))
      .map(t => t.taskId);
    if (targetIds.length === 0) {
      return { batchId, canceled: false, results: [], note: '该批次中没有运行中的任务。' };
    }
  }

  const config = await loadConfig({ profile });
  const client = await createClientFactory().createFromUrl(config.baseUrl);
  const settled = await Promise.allSettled(targetIds.map(id => cancelNodeTask(config, id, client)));

  const updates = new Map();
  const results = targetIds.map((id, idx) => {
    const r = settled[idx];
    if (r.status === 'fulfilled') {
      updates.set(id, { state: r.value.state || 'canceled' });
      return r.value;
    }
    return {
      taskId: id,
      canceled: false,
      error: r.reason instanceof Error ? r.reason.message : String(r.reason),
    };
  });
  await updateTasksInStore(updates).catch(() => {});

  return {
    ...(batchId ? { batchId } : {}),
    canceled: results.some(r => r.canceled),
    results,
  };
}

async function handleKnowledgeQuery(input, context) {
  const query = String(input?.query ?? '').trim();
  if (!query) throw new Error('query 不能为空。');
  const scope = input?.scope || 'all';
  if (!['all', 'paper', 'session', 'memory'].includes(scope)) {
    throw new Error('scope 仅支持 all / paper / session / memory。');
  }
  const limit = Math.min(20, Math.max(1, Math.floor(Number(input?.limit) || 8)));

  if (context?.check) {
    return {
      dryRun: true,
      transport: 'a2a',
      query,
      scope,
      limit,
      hits: [],
    };
  }

  const prefer = input?.transport || 'auto';
  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });

  if (prefer !== 'a2a' && wsConfig?.workspaceUrl) {
    try {
      return await fetchWorkspaceKnowledgeQuery(wsConfig, {
        query,
        scope,
        kbScope: input?.kbScope || 'workspace',
        limit,
        revision: input?.revision,
        sessionId: input?.sessionId,
      });
    } catch (wsErr) {
      if (prefer === 'workspace-api') throw wsErr;
      // Gracefully fall back to A2A knowledge_query if local workspace API is unreachable.
    }
  }

  const config = await loadConfig({ profile: input?.profile });
  return queryKnowledgeViaA2A(config, {
    query,
    scope,
    limit,
    revision: input?.revision,
    timeoutMs: input?.timeoutMs,
  });
}

async function handleListAgents(input, context) {
  if (context?.check) {
    return {
      dryRun: true,
      liveRoster: false,
      readyCount: 0,
      totalCount: CLAB_BUILTIN_AGENTS.length,
      agents: CLAB_BUILTIN_AGENTS.map(a => ({ ...a, availability: 'unknown' })),
    };
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  if (wsConfig?.workspaceUrl) {
    try {
      const live = await fetchWorkspaceAgents(wsConfig);
      return live;
    } catch (err) {
      // Fall back to config + built-in catalog with honest diagnostic note.
      const fallback = await fallbackAgentCatalog(input?.profile);
      return {
        ...fallback,
        workspaceError: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return fallbackAgentCatalog(input?.profile);
}

async function fallbackAgentCatalog(profile) {
  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), profile);
  const localClab = await detectLocalClab(display.clabDataDir);
  const configuredIds = new Set([
    ...(display.agentId ? [display.agentId] : []),
    ...(display.defaultAgents ?? []),
    ...(localClab.allowAgents ?? []),
  ]);

  const builtinMap = new Map(CLAB_BUILTIN_AGENTS.map(a => [a.id, a]));
  const agents = CLAB_BUILTIN_AGENTS.map(a => ({
    ...a,
    availability: 'unknown',
    configured: configuredIds.has(a.id),
    allowedByLocalA2a: localClab.allowAgents.length === 0 || localClab.allowAgents.includes(a.id),
  }));

  for (const id of configuredIds) {
    if (!builtinMap.has(id)) {
      agents.unshift({
        id,
        name: id,
        vendor: resolveAgentVendor(id),
        kind: 'custom',
        capabilities: ['chat', 'plan'],
        availability: 'unknown',
        configured: true,
        allowedByLocalA2a: true,
      });
    }
  }

  return {
    liveRoster: false,
    readyCount: 0,
    totalCount: agents.length,
    defaultAgentId: display.agentId,
    defaultAgents: display.defaultAgents,
    allowAgents: localClab.allowAgents,
    note: '当前仅连接 A2A 节点（未连接 Clab 本地工作区 API），展示的是 Clab 内置 Agent 目录与本机配置，实时可用状态需配置 workspaceUrl。',
    agents,
  };
}

async function handleWorkspaceInspect(input, context) {
  const kind = input?.kind;
  if (!['sessions', 'session', 'blackboard', 'knowledge-status', 'attention', 'research'].includes(kind)) {
    throw new Error('workspace-inspect 的 kind 必须是 sessions / session / blackboard / knowledge-status / attention / research。');
  }
  if (['session', 'blackboard', 'research'].includes(kind)) {
    const sid = String(input?.sessionId ?? '').trim();
    if (!sid) throw new Error(`workspace-inspect(kind="${kind}") 必须提供 sessionId。`);
  }
  if (context?.check) {
    return { dryRun: true, kind, data: {} };
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  if (!wsConfig?.workspaceUrl) {
    throw new Error(
      'workspace-inspect 需要配置 Clab 本地工作区地址（workspaceUrl，例如 http://127.0.0.1:3000）。纯 A2A 连接请使用 status / list-tasks / knowledge-query。',
    );
  }

  if (kind === 'sessions') {
    const data = await fetchWorkspaceSessions(wsConfig, {
      projectRoot: context?.projectRoot,
      projectOnly: input?.projectOnly === true,
      limit: input?.limit,
    });
    return { kind, ...data };
  }
  if (kind === 'session') {
    const data = await fetchWorkspaceSessionDetail(wsConfig, input.sessionId.trim(), {
      limit: input?.limit,
    });
    return { kind, ...data };
  }
  if (kind === 'blackboard') {
    const data = await fetchWorkspaceBlackboard(wsConfig, input.sessionId.trim(), input?.withHistory === true);
    return { kind, sessionId: input.sessionId.trim(), ...data };
  }
  if (kind === 'knowledge-status') {
    const data = await fetchWorkspaceKnowledgeStatus(wsConfig);
    return { kind, ...data };
  }
  if (kind === 'attention') {
    const data = await fetchWorkspaceAttention(wsConfig);
    return { kind, ...data };
  }
  const data = await fetchWorkspaceResearchStatus(wsConfig, input.sessionId.trim());
  return { kind, sessionId: input.sessionId.trim(), research: data };
}

async function handleDeepResearch(input, context) {
  const action = input?.action;
  if (!['start', 'stop', 'resume'].includes(action)) {
    throw new Error('deep-research 的 action 必须是 start / stop / resume。');
  }
  if (action === 'start' && !String(input?.prompt ?? '').trim()) {
    throw new Error('deep-research(action="start") 必须提供研究问题 prompt。');
  }
  if ((action === 'stop' || action === 'resume') && !String(input?.sessionId ?? '').trim()) {
    throw new Error(`deep-research(action="${action}") 必须提供 sessionId。`);
  }

  if (context?.check) {
    return {
      dryRun: true,
      action,
      permissionMode: 'plan',
      orchestration: 'research',
      ...(action === 'start' ? { sessionId: 'check-research-session' } : { sessionId: input.sessionId }),
    };
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  if (!wsConfig?.workspaceUrl) {
    throw new Error(
      'deep-research 需要连接 Clab 本地工作区服务（请在设置中配置 workspaceUrl，如 http://127.0.0.1:3000）。',
    );
  }

  if (action === 'stop') {
    const state = await stopWorkspaceDeepResearch(wsConfig, input.sessionId.trim());
    return { action, sessionId: input.sessionId.trim(), research: state };
  }
  if (action === 'resume') {
    const state = await resumeWorkspaceDeepResearch(wsConfig, input.sessionId.trim());
    return { action, sessionId: input.sessionId.trim(), research: state };
  }

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const requested = normalizeAgentList(input?.agents);
  const agents =
    requested.length > 0
      ? requested
      : display.defaultAgents.length > 0
        ? display.defaultAgents
        : display.agentId
          ? [display.agentId]
          : [];

  return startWorkspaceDeepResearch(wsConfig, {
    prompt: input.prompt,
    title: input.title,
    sessionId: input.sessionId,
    projectRoot: requireProjectRoot(context),
    agents,
  });
}

async function handleTeamChat(input, context) {
  const action = input?.action;
  if (!['start', 'send', 'poll', 'stop', 'list'].includes(action)) {
    throw new Error('team-chat 的 action 必须是 start / send / poll / stop / list。');
  }
  if ((action === 'start' || action === 'send') && !String(input?.prompt ?? '').trim()) {
    throw new Error(`team-chat(action="${action}") 必须提供讨论内容 prompt。`);
  }
  if (action === 'send' && !String(input?.sessionId ?? '').trim() && !String(input?.teamRunId ?? '').trim()) {
    throw new Error('team-chat(action="send") 必须提供已有团队的 sessionId 或 teamRunId。');
  }
  if (action === 'poll' && !String(input?.teamRunId ?? '').trim() && !String(input?.sessionId ?? '').trim()) {
    throw new Error('team-chat(action="poll") 必须提供 teamRunId 或 sessionId。');
  }
  if (action === 'stop' && !String(input?.teamRunId ?? '').trim()) {
    throw new Error('team-chat(action="stop") 必须提供 teamRunId。');
  }

  if (context?.check) {
    return {
      dryRun: true,
      action,
      orchestration: TEAM_CHAT_MODES.includes(input?.mode) ? input.mode : 'debate',
      ...(action === 'list' ? { teams: [] } : { teamRunId: 'check-team-run', sessionId: 'check-team-session', status: 'running' }),
    };
  }

  if (action === 'list') {
    const teams = await listTeamRuns({
      projectRoot: input?.allProjects ? null : context?.projectRoot,
      limit: input?.limit ?? 15,
    });
    return { teams };
  }
  if (action === 'poll') return pollTeamChat(input);
  if (action === 'stop') return stopTeamChat(input);
  return startOrSendTeamChat(input, context);
}

export async function run(operation, input = {}, context = {}) {
  switch (operation) {
    case 'status':
      return handleStatus(input, context);
    case 'sync-local-clab':
      return handleSyncLocalClab(input, context);
    case 'update-settings':
      return handleUpdateSettings(input, context);
    case 'submit-plan':
      return handleSubmitPlan(input, context);
    case 'delegate-team':
      return handleDelegateTeam(input, context);
    case 'task-status':
      return handleTaskStatus(input, context);
    case 'wait-task':
      return handleWaitTask(input, context);
    case 'wait-batch':
      return handleWaitBatch(input, context);
    case 'list-tasks':
      return handleListTasks(input, context);
    case 'cancel-task':
      return handleCancelTask(input, context);
    case 'knowledge-query':
      return handleKnowledgeQuery(input, context);
    case 'list-agents':
      return handleListAgents(input, context);
    case 'workspace-inspect':
      return handleWorkspaceInspect(input, context);
    case 'deep-research':
      return handleDeepResearch(input, context);
    case 'team-chat':
      return handleTeamChat(input, context);
    default:
      throw new Error(`Unknown operation: ${operation}`);
  }
}
