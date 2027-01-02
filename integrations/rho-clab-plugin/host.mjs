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
  archiveWorkspaceBlackboard,
  consolidateWorkspaceMemstore,
  fetchWorkspaceAgents,
  fetchWorkspaceAttention,
  fetchWorkspaceBlackboard,
  fetchWorkspaceKnowledgeQuery,
  fetchWorkspaceKnowledgeStatus,
  fetchWorkspaceLibrary,
  fetchWorkspaceMemstore,
  fetchWorkspaceMetrics,
  fetchWorkspaceResearchStatus,
  fetchWorkspaceRuntimes,
  fetchWorkspaceSessionDetail,
  fetchWorkspaceSessions,
  fetchWorkspaceTaskBoard,
  fetchWorkspaceTimeline,
  fetchWorkspaceVerify,
  forkWorkspaceCheckpoint,
  pinWorkspaceBlackboard,
  probeWorkspace,
  reflectWorkspaceMemstore,
  resolveWorkspaceBlackboard,
  resumeWorkspaceDeepResearch,
  startWorkspaceDeepResearch,
  stopWorkspaceDeepResearch,
  verifyWorkspaceEvidence,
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
  recoverTeamChat,
  startOrSendTeamChat,
  steerTeamChat,
  stopTeamChat,
} from './lib/team-chat.mjs';
import {
  discoverLocalAcpAgents,
  probeLocalRuntimes,
  sanitizeLocalAgentsForDisplay,
} from './lib/local-acp.mjs';
import {
  listStandaloneSessions,
  mutateStandaloneBlackboard,
  readStandaloneSession,
  saveStandaloneSession,
} from './lib/standalone-orchestrator.mjs';
import {
  consolidateMemstore,
  forkStandaloneCheckpoint,
  getStandaloneMetrics,
  listCheckpointsForSession,
  queryMemstore,
  reflectMemstore,
} from './lib/standalone-memstore.mjs';
import {
  getStandaloneKbStatus,
  getStandaloneLibrary,
  manageStandaloneKb,
  queryStandaloneKb,
  verifyStandaloneEvidence,
} from './lib/standalone-kb.mjs';
import {
  cancelStandaloneTask,
  getStandaloneTaskStatus,
  isStandaloneTaskId,
  listStandaloneTasks,
  submitStandaloneBatch,
  submitStandalonePlan,
  waitForStandaloneTask,
  waitForStandaloneTasksBatch,
} from './lib/standalone-tasks.mjs';
import {
  getStandaloneResearchStatus,
  isStandaloneResearchId,
  resumeStandaloneDeepResearch,
  reviseStandaloneDeepResearch,
  startStandaloneDeepResearch,
  stopStandaloneDeepResearch,
} from './lib/standalone-research.mjs';
import {
  getExperimentStatus,
  launchExperimentDag,
  validateExperimentManifest,
} from './lib/standalone-experiment.mjs';
import {
  summarizeFileEvidence,
  verifyFileChanges,
} from './lib/file-evidence.mjs';
import {
  detectProjectVerifyCommands,
  getStandaloneAttention,
  getStandaloneTaskBoard,
} from './lib/standalone-workspace.mjs';
import {
  getZoteroCitations,
  getZoteroCollections,
  getZoteroLibraryView,
  probeZoteroMcp,
  queryZoteroKnowledge,
  resolveZoteroMcpUrl,
  searchZoteroAnnotations,
  verifyZoteroEvidence,
  writeZoteroNote,
} from './lib/zotero-mcp.mjs';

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

  const [localAcp, kbStatus, memStatus, zoteroMcp, metricsSnap, expSnap] = await Promise.all([
    discoverLocalAcpAgents().catch(() => ({ agents: [], readyCount: 0, settingsFile: null })),
    getStandaloneKbStatus().catch(() => ({ ready: true, counts: { paper: 0, chunks: 0, session: 0, memory: 0 }, revision: 1 })),
    queryMemstore({ limit: 1 }).catch(() => ({ totalCount: 0, revision: 1 })),
    probeNetwork
      ? probeZoteroMcp(display.zoteroMcpUrl, { timeoutMs: 2500 }).catch(e => ({ configured: true, reachable: false, error: e.message }))
      : Promise.resolve({ configured: Boolean(resolveZoteroMcpUrl(display.zoteroMcpUrl)), reachable: false, url: resolveZoteroMcpUrl(display.zoteroMcpUrl) }),
    getStandaloneMetrics().catch(() => ({ summary: { totalTurns: 0 } })),
    getExperimentStatus(context?.projectRoot || process.cwd()).catch(() => ({ manifestExists: false, latest: null })),
  ]);
  const standalone = {
    ready: localAcp.readyCount > 0,
    readyCount: localAcp.readyCount,
    agents: sanitizeLocalAgentsForDisplay(localAcp.agents),
    hasRhoSettings: Boolean(localAcp.settingsFile),
    metrics: metricsSnap?.summary || null,
    experiment: {
      manifestExists: Boolean(expSnap?.manifestExists),
      manifestPath: expSnap?.manifestPath || 'research-experiment.json',
      latestRunId: expSnap?.latest?.runId || null,
      artifactCount: expSnap?.latest?.summary?.artifactCount ?? 0,
    },
    kb: {
      ready: true,
      backend: zoteroMcp?.reachable ? 'zotero-mcp' : 'standalone-kb',
      zoteroReachable: Boolean(zoteroMcp?.reachable),
      zoteroItems: zoteroMcp?.cachedItems ?? 0,
      zoteroVectors: zoteroMcp?.totalVectors ?? 0,
      paperCount: zoteroMcp?.reachable ? (zoteroMcp.cachedItems || kbStatus.counts?.paper || 0) : (kbStatus.counts?.paper ?? 0),
      localDocCount: kbStatus.counts?.paper ?? 0,
      chunkCount: zoteroMcp?.reachable ? (zoteroMcp.totalVectors || kbStatus.counts?.chunks || 0) : (kbStatus.counts?.chunks ?? 0),
      sessionCount: kbStatus.counts?.session ?? 0,
      memoryCount: memStatus.totalCount ?? 0,
      revision: kbStatus.revision ?? 1,
    },
  };

  return {
    pluginVersion,
    projectRoot: context?.projectRoot ? path.resolve(context.projectRoot) : null,
    configured: display.configured,
    standaloneReady: standalone.ready,
    configError: rawState.error,
    config: display,
    standalone,
    zoteroMcp,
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

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const reqEngine = input?.engine || display.executionEngine || 'auto';
  const answerLanguage = input?.answerLanguage || display.answerLanguage || 'auto';
  const title = input?.title?.trim() || String(input.prompt).trim().slice(0, 60);

  if (reqEngine === 'standalone' || !display.configured) {
    return submitStandalonePlan({
      prompt: promptText,
      title,
      projectRoot,
      agentId: input?.agentId?.trim() || display.agentId || null,
      model: input?.model?.trim() || display.defaultModel || null,
      focus,
      answerLanguage,
    });
  }

  let config;
  try {
    config = await loadConfig({ profile: input?.profile });
  } catch (err) {
    if (reqEngine === 'clab') throw err;
    return submitStandalonePlan({
      prompt: promptText,
      title,
      projectRoot,
      agentId: input?.agentId?.trim() || display.agentId || null,
      model: input?.model?.trim() || display.defaultModel || null,
      focus,
    });
  }

  const agentId = input?.agentId?.trim() || config.agentId;
  const model = input?.model?.trim() || config.defaultModel || undefined;

  let submitted;
  try {
    submitted = await submitAgentTask(config, {
      prompt: promptText,
      title,
      projectRoot,
      agentId,
      model,
    });
  } catch (err) {
    if (reqEngine === 'clab') throw err;
    return submitStandalonePlan({
      prompt: promptText,
      title,
      projectRoot,
      agentId,
      model: model ?? null,
      focus,
    });
  }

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

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const reqEngine = input?.engine || display.executionEngine || 'auto';

  const runStandaloneDelegate = async () => {
    const localAcp = await discoverLocalAcpAgents().catch(() => ({ agents: [] }));
    const localIds = localAcp.agents.map(a => a.id);
    const fallbackAgents = localIds.length > 0
      ? localIds.slice(0, 4)
      : (display.defaultAgents?.length ? display.defaultAgents : ['codex', 'deepseek-harness']);
    const plan = buildTeamJobs({
      mode,
      prompt: input?.prompt,
      title: input?.title,
      projectRoot,
      agents: input?.agents,
      fallbackAgents,
      defaultModel: display.defaultModel,
      material: input?.material,
      criteria: input?.criteria,
      assignments: input?.assignments,
      contextFiles: input?.contextFiles,
    });
    return submitStandaloneBatch({
      plan,
      projectRoot,
      answerLanguage: display.answerLanguage || 'auto',
    });
  };

  if (reqEngine === 'standalone' || !display.configured) {
    return runStandaloneDelegate();
  }

  let config;
  try {
    config = await loadConfig({ profile: input?.profile });
  } catch (err) {
    if (reqEngine === 'clab') throw err;
    return runStandaloneDelegate();
  }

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

  let client;
  try {
    client = await createClientFactory().createFromUrl(config.baseUrl);
  } catch (err) {
    if (reqEngine === 'clab') throw err;
    return runStandaloneDelegate();
  }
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

  if (isStandaloneTaskId(taskId)) {
    const status = await getStandaloneTaskStatus(taskId);
    await updateTasksInStore(new Map([[taskId, status]])).catch(() => {});
    return status;
  }

  const config = await loadConfig({ profile: input?.profile });
  const status = await getTaskStatus(config, taskId);
  await updateTasksInStore(new Map([[taskId, status]])).catch(() => {});
  return status;
}

async function handleWaitTask(input, context) {
  const taskId = String(input?.taskId ?? '').trim();
  if (!taskId) throw new Error('taskId 不能为空。');
  if (context?.check) return { taskId, state: 'working', terminal: false, waitedMs: 0 };

  if (isStandaloneTaskId(taskId)) {
    return waitForStandaloneTask(taskId, input?.timeoutMs);
  }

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
  const allLocal = stored?.engine === 'standalone' || (pollIds.length > 0 && pollIds.every(isStandaloneTaskId));

  let waitedMs = 0;
  let statuses = new Map();
  let resolvedProfile = stored?.profile || input?.profile || 'standalone';
  if (allLocal) {
    const res = pollIds.length > 0
      ? await waitForStandaloneTasksBatch(pollIds, input?.timeoutMs)
      : { waitedMs: 0, statuses: new Map() };
    waitedMs = res.waitedMs;
    statuses = res.statuses;
  } else {
    const profile = input?.profile || stored?.profile;
    const config = await loadConfig({ profile });
    resolvedProfile = config.profile;
    const res = pollIds.length > 0
      ? await waitForTasksBatch(config, pollIds, input?.timeoutMs)
      : { waitedMs: 0, statuses: new Map() };
    waitedMs = res.waitedMs;
    statuses = res.statuses;
  }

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
    ...(allLocal ? { engine: 'standalone' } : {}),
    mode: stored?.mode ?? 'batch',
    title: stored?.title ?? null,
    profile: resolvedProfile,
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
  const [batches, localTasks] = await Promise.all([
    listBatches({
      projectRoot: input?.allProjects ? null : context?.projectRoot,
      limit,
    }),
    listStandaloneTasks({
      limit,
      status: input?.status || null,
      includeArtifacts: input?.includeArtifacts === true,
    }),
  ]);

  let nodeTasks = localTasks;
  if (input?.includeNode !== false) {
    try {
      const config = await loadConfig({ profile: input?.profile });
      const remote = await listNodeTasks(config, {
        limit,
        status: input?.status,
        pageToken: input?.pageToken,
        includeArtifacts: input?.includeArtifacts === true,
      });
      if (remote?.supported) {
        nodeTasks = {
          ...remote,
          tasks: [...(localTasks.tasks || []), ...(remote.tasks || [])].slice(0, limit),
          totalSize: (localTasks.totalSize || 0) + (remote.totalSize || 0),
        };
      }
    } catch {
      // Standalone tasks remain seamlessly returned when Clab A2A is absent/offline.
    }
  }

  return { batches, localTasks, nodeTasks };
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

  const localIds = targetIds.filter(isStandaloneTaskId);
  const remoteIds = targetIds.filter(id => !isStandaloneTaskId(id));
  const results = [];
  const updates = new Map();

  if (localIds.length > 0) {
    const settledLocal = await Promise.allSettled(localIds.map(id => cancelStandaloneTask(id)));
    for (let i = 0; i < localIds.length; i += 1) {
      const id = localIds[i];
      const r = settledLocal[i];
      if (r.status === 'fulfilled') {
        updates.set(id, { state: r.value.state || 'canceled' });
        results.push(r.value);
      } else {
        results.push({ taskId: id, canceled: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
      }
    }
  }

  if (remoteIds.length > 0) {
    const config = await loadConfig({ profile });
    const client = await createClientFactory().createFromUrl(config.baseUrl);
    const settled = await Promise.allSettled(remoteIds.map(id => cancelNodeTask(config, id, client)));
    for (let i = 0; i < remoteIds.length; i += 1) {
      const id = remoteIds[i];
      const r = settled[i];
      if (r.status === 'fulfilled') {
        updates.set(id, { state: r.value.state || 'canceled' });
        results.push(r.value);
      } else {
        results.push({ taskId: id, canceled: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
      }
    }
  }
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
  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const zoteroUrl = resolveZoteroMcpUrl(display.zoteroMcpUrl);
  const wantStandalone = prefer === 'standalone' || display.executionEngine === 'standalone';
  const wantZotero = prefer === 'zotero-mcp';
  const wsConfig = (wantStandalone || wantZotero) ? null : await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);

  // Explicit Zotero MCP OR Standalone/Auto primary Zotero MCP knowledge base!
  const runZoteroMerged = async ({ strict = false } = {}) => {
    const useZotero = Boolean(zoteroUrl) && (scope === 'all' || scope === 'paper');
    let zRes = null;
    let zErr = null;
    if (useZotero) {
      try {
        zRes = await queryZoteroKnowledge({
          url: zoteroUrl,
          query,
          scope,
          limit,
          collection: input?.collection || null,
          yearRange: input?.yearRange || null,
          semantic: input?.semantic !== false,
        });
      } catch (err) {
        zErr = err instanceof Error ? err.message : String(err);
        if (strict) throw err;
      }
    }
    const localRes = await queryStandaloneKb({
      query,
      scope: zRes && scope === 'paper' ? 'paper' : scope,
      limit,
      projectRoot: context?.projectRoot,
      sessionId: input?.sessionId,
      autoBootstrap: !zRes,
    }).catch(() => ({ hits: [], counts: { paper: 0, session: 0, memory: 0, total: 0 }, revision: 1 }));

    if (zRes) {
      const mergedHits = [...(zRes.hits || [])];
      if (scope === 'all') {
        for (const lh of localRes.hits || []) {
          if (lh.source !== 'paper' || mergedHits.length < limit) mergedHits.push(lh);
        }
      }
      return {
        transport: 'zotero-mcp',
        engine: 'zotero-mcp',
        zoteroUrl: zRes.zoteroUrl,
        query,
        scope,
        revision: zRes.revision,
        counts: {
          paper: zRes.counts?.paper ?? 0,
          annotation: zRes.counts?.annotation ?? 0,
          session: localRes.counts?.session ?? 0,
          memory: localRes.counts?.memory ?? 0,
          total: mergedHits.length,
        },
        hits: mergedHits.slice(0, limit),
      };
    }

    return {
      ...localRes,
      ...(zErr ? { zoteroError: zErr, note: `Zotero MCP (${zoteroUrl}) 当前不可达，已自动回退到插件内置本地知识库。` } : {}),
    };
  };

  if (wantZotero) {
    return runZoteroMerged({ strict: true });
  }

  if (wantStandalone) {
    return runZoteroMerged({ strict: false });
  }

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
    }
  }

  if (display.configured) {
    try {
      const config = await loadConfig({ profile: input?.profile });
      return await queryKnowledgeViaA2A(config, {
        query,
        scope,
        limit,
        revision: input?.revision,
        timeoutMs: input?.timeoutMs,
      });
    } catch (a2aErr) {
      if (prefer === 'a2a') throw a2aErr;
    }
  }

  // Primary standalone fallback: live Zotero MCP (http://127.0.0.1:23120/mcp) + local KB/sessions/memstore!
  return runZoteroMerged({ strict: false });
}

async function handleKbManage(input, context) {
  const action = input?.action;
  const validActions = [
    'status', 'list-docs', 'index-project', 'import-file', 'add-note', 'remove-doc',
    'zotero-status', 'zotero-collections', 'zotero-item', 'zotero-annotations', 'zotero-cite', 'zotero-write-note',
  ];
  if (!validActions.includes(action)) {
    throw new Error(`kb-manage 的 action 必须是 ${validActions.join(' / ')}。`);
  }
  if (context?.check) {
    return { dryRun: true, action, engine: action.startsWith('zotero-') ? 'zotero-mcp' : 'standalone-kb', ok: true };
  }
  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const zoteroUrl = resolveZoteroMcpUrl(display.zoteroMcpUrl);

  if (action === 'zotero-status') {
    return probeZoteroMcp(zoteroUrl, { timeoutMs: 4000 });
  }
  if (action === 'zotero-collections') {
    return getZoteroCollections({
      url: zoteroUrl,
      query: input?.query || '',
      parentCollection: input?.collection || null,
      recursive: input?.recursive === true,
      limit: input?.limit || 40,
    });
  }
  if (action === 'zotero-item') {
    const key = input?.itemKey || input?.docId;
    if (!key) throw new Error('kb-manage(action="zotero-item") 必须提供 itemKey 或 docId。');
    return getZoteroLibraryView({ url: zoteroUrl, paperId: key });
  }
  if (action === 'zotero-annotations') {
    return searchZoteroAnnotations({
      url: zoteroUrl,
      query: input?.query || '',
      itemKeys: input?.itemKeys || (input?.itemKey ? [input.itemKey] : null),
      limit: input?.limit || 15,
    });
  }
  if (action === 'zotero-cite') {
    const keys = input?.itemKeys || (input?.itemKey ? [input.itemKey] : (input?.docId ? [input.docId] : []));
    return getZoteroCitations({
      url: zoteroUrl,
      itemKeys: keys,
      format: input?.format || 'bibliography',
      style: input?.style || null,
    });
  }
  if (action === 'zotero-write-note') {
    return writeZoteroNote({
      url: zoteroUrl,
      content: input?.text,
      parentKey: input?.itemKey || null,
      tags: input?.tags || ['rho-clab'],
    });
  }
  if (action === 'status') {
    const [localSt, zSt] = await Promise.all([
      getStandaloneKbStatus(),
      probeZoteroMcp(zoteroUrl, { timeoutMs: 2500 }).catch(() => ({ configured: Boolean(zoteroUrl), reachable: false })),
    ]);
    return { ...localSt, zoteroMcp: zSt };
  }
  return manageStandaloneKb(input, context);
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
  const [rawState, localAcp] = await Promise.all([
    readRawConfigFile(configPath()),
    discoverLocalAcpAgents().catch(() => ({ agents: [], readyCount: 0 })),
  ]);
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), profile);
  const localClab = await detectLocalClab(display.clabDataDir);
  const localById = new Map(sanitizeLocalAgentsForDisplay(localAcp.agents).map(a => [a.id, a]));
  const configuredIds = new Set([
    ...(display.agentId ? [display.agentId] : []),
    ...(display.defaultAgents ?? []),
    ...(localClab.allowAgents ?? []),
  ]);

  const builtinMap = new Map(CLAB_BUILTIN_AGENTS.map(a => [a.id, a]));
  const agents = CLAB_BUILTIN_AGENTS.map(a => {
    const localMatch = localById.get(a.id);
    return {
      ...a,
      ...(localMatch ? { availability: 'ready', source: 'standalone-acp', defaultModel: localMatch.defaultModel, permissionModes: localMatch.permissionModes } : { availability: 'unknown' }),
      configured: configuredIds.has(a.id),
      allowedByLocalA2a: localClab.allowAgents.length === 0 || localClab.allowAgents.includes(a.id),
    };
  });

  for (const [id, localMatch] of localById) {
    if (!builtinMap.has(id)) {
      agents.unshift({
        ...localMatch,
        configured: configuredIds.has(id),
        allowedByLocalA2a: true,
      });
    }
  }

  for (const id of configuredIds) {
    if (!builtinMap.has(id) && !localById.has(id)) {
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
    standaloneEngine: true,
    standaloneReadyCount: localAcp.readyCount,
    readyCount: localAcp.readyCount,
    totalCount: agents.length,
    defaultAgentId: display.agentId,
    defaultAgents: display.defaultAgents,
    allowAgents: localClab.allowAgents,
    note: localAcp.readyCount > 0
      ? `已自动探测到 ${localAcp.readyCount} 位本机 ACP 执行成员（Rho 原生多智能体执行引擎就绪）。`
      : '暂未发现本机 ACP CLI；展示内置 Agent 目录。',
    agents,
  };
}

const WORKSPACE_INSPECT_KINDS = Object.freeze([
  'sessions',
  'session',
  'blackboard',
  'knowledge-status',
  'attention',
  'research',
  'task-board',
  'metrics',
  'library',
  'memstore',
  'timeline',
  'runtimes',
  'verify-commands',
  'experiments',
  'file-evidence',
]);

async function handleWorkspaceInspect(input, context) {
  const kind = input?.kind;
  if (!WORKSPACE_INSPECT_KINDS.includes(kind)) {
    throw new Error(`workspace-inspect 的 kind 必须是 ${WORKSPACE_INSPECT_KINDS.join(' / ')}。`);
  }
  if (['session', 'blackboard', 'research', 'timeline'].includes(kind)) {
    const sid = String(input?.sessionId ?? '').trim();
    if (!sid) throw new Error(`workspace-inspect(kind="${kind}") 必须提供 sessionId。`);
  }
  if (context?.check) {
    return { dryRun: true, kind, data: {} };
  }

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const forceStandalone = display.executionEngine === 'standalone';
  const wsConfig = forceStandalone ? null : await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);
  const sidArg = typeof input?.sessionId === 'string' ? input.sessionId.trim() : '';

  const inspectStandalone = async () => {
    if (kind === 'sessions') {
      const data = await listStandaloneSessions({
        projectRoot: context?.projectRoot,
        projectOnly: input?.projectOnly === true,
        limit: input?.limit,
      });
      return { kind, engine: 'standalone', ...data };
    }
    if (kind === 'session') {
      const localSess = await readStandaloneSession(sidArg);
      if (!localSess) throw new Error(`未找到本地独立会话：${sidArg}`);
      const checkpoints = await listCheckpointsForSession(sidArg).catch(() => []);
      return {
        kind,
        engine: 'standalone',
        session: { id: localSess.id, title: localSess.title, kind: localSess.kind, orchestration: localSess.orchestration, members: localSess.members, cwd: localSess.cwd, permissionMode: localSess.permissionMode, forkedFrom: localSess.forkedFrom ?? null, updatedAt: localSess.updatedAt },
        totalMessages: localSess.messages?.length ?? 0,
        messages: (localSess.messages || []).slice(-(Number(input?.limit) || 12)),
        blackboard: localSess.blackboard ?? null,
        highlights: localSess.highlights ?? null,
        checkpoints,
        recovery: localSess.recovery && !localSess.recovery.resolved ? localSess.recovery : null,
      };
    }
    if (kind === 'blackboard') {
      const localSess = await readStandaloneSession(sidArg);
      if (!localSess) throw new Error(`未找到本地独立会话：${sidArg}`);
      return { kind, engine: 'standalone', sessionId: sidArg, state: localSess.blackboard ?? null, highlights: localSess.highlights ?? null };
    }
    if (kind === 'timeline') {
      const [localSess, checkpoints] = await Promise.all([
        readStandaloneSession(sidArg),
        listCheckpointsForSession(sidArg).catch(() => []),
      ]);
      if (!localSess) throw new Error(`未找到本地独立会话：${sidArg}`);
      return {
        kind,
        engine: 'standalone',
        sessionId: sidArg,
        timeline: { events: localSess.timeline ?? [] },
        highlights: localSess.highlights ?? null,
        checkpoints,
        recovery: localSess.recovery && !localSess.recovery.resolved ? localSess.recovery : null,
      };
    }
    if (kind === 'knowledge-status') {
      const zoteroUrl = resolveZoteroMcpUrl(display.zoteroMcpUrl);
      const [localSt, zSt] = await Promise.all([
        getStandaloneKbStatus(),
        probeZoteroMcp(zoteroUrl, { timeoutMs: 2500 }).catch(() => ({ configured: Boolean(zoteroUrl), reachable: false })),
      ]);
      return { kind, ...localSt, zoteroMcp: zSt };
    }
    if (kind === 'library') {
      const zoteroUrl = resolveZoteroMcpUrl(display.zoteroMcpUrl);
      const pid = input?.paperId || null;
      const isLocalDocId = typeof pid === 'string' && (pid.startsWith('doc-') || pid.startsWith('note-'));
      if (zoteroUrl && !isLocalDocId) {
        try {
          const zLib = await getZoteroLibraryView({
            url: zoteroUrl,
            query: input?.query || '',
            collection: input?.collection || null,
            limit: input?.limit || 20,
            paperId: pid,
          });
          return { kind, ...zLib };
        } catch {
          // Graceful fallback to local standalone KB when Zotero is closed.
        }
      }
      return { kind, ...(await getStandaloneLibrary({ query: input?.query, limit: input?.limit, paperId: pid })) };
    }
    if (kind === 'memstore') {
      return {
        kind,
        ...(await queryMemstore({
          status: input?.status,
          scope: input?.scope,
          type: input?.type,
          query: input?.query,
          cwd: input?.projectOnly === false ? undefined : context?.projectRoot,
          limit: input?.limit,
        })),
      };
    }
    if (kind === 'research') {
      const data = await getStandaloneResearchStatus(sidArg);
      return { kind, engine: 'standalone', sessionId: sidArg, research: data };
    }
    if (kind === 'task-board') {
      return { kind, ...(await getStandaloneTaskBoard({ projectRoot: input?.projectOnly === false ? null : context?.projectRoot })) };
    }
    if (kind === 'attention') {
      const localAcp = await discoverLocalAcpAgents().catch(() => ({ readyCount: 0, agents: [] }));
      return { kind, ...(await getStandaloneAttention({ projectRoot: context?.projectRoot, localAcp })) };
    }
    if (kind === 'metrics') {
      return { kind, ...(await getStandaloneMetrics()) };
    }
    if (kind === 'runtimes') {
      return { kind, ...(await probeLocalRuntimes()) };
    }
    if (kind === 'verify-commands') {
      return { kind, ...(await detectProjectVerifyCommands(context?.projectRoot)) };
    }
    if (kind === 'experiments') {
      return {
        kind,
        ...(await getExperimentStatus(context?.projectRoot || process.cwd(), { runId: input?.runId || null })),
      };
    }
    if (kind === 'file-evidence') {
      const claims = Array.isArray(input?.fileClaims) ? input.fileClaims : [];
      const items = verifyFileChanges(claims, context?.projectRoot || process.cwd());
      return {
        kind,
        engine: 'standalone',
        projectRoot: path.resolve(context?.projectRoot || process.cwd()),
        summary: summarizeFileEvidence(items),
        items,
      };
    }
    throw new Error(`不支持的 workspace-inspect kind：${kind}`);
  };

  if (
    forceStandalone
    || !wsConfig?.workspaceUrl
    || kind === 'experiments'
    || kind === 'file-evidence'
    || sidArg.startsWith('rho-team-')
    || sidArg.startsWith('rho-res-')
  ) {
    return inspectStandalone();
  }

  try {
    if (kind === 'sessions') {
      const [remote, local] = await Promise.all([
        fetchWorkspaceSessions(wsConfig, {
          projectRoot: context?.projectRoot,
          projectOnly: input?.projectOnly === true,
          limit: input?.limit,
        }),
        listStandaloneSessions({
          projectRoot: context?.projectRoot,
          projectOnly: input?.projectOnly === true,
          limit: input?.limit,
        }).catch(() => ({ sessions: [] })),
      ]);
      return {
        kind,
        ...remote,
        sessions: [...(local.sessions || []), ...(remote.sessions || [])].slice(0, Math.min(40, Math.max(1, Number(input?.limit) || 15))),
      };
    }
    if (kind === 'session') {
      const data = await fetchWorkspaceSessionDetail(wsConfig, input.sessionId.trim(), { limit: input?.limit });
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
    if (kind === 'task-board') {
      const data = await fetchWorkspaceTaskBoard(wsConfig);
      return { kind, ...data };
    }
    if (kind === 'metrics') {
      const data = await fetchWorkspaceMetrics(wsConfig);
      return { kind, ...data };
    }
    if (kind === 'library') {
      const data = await fetchWorkspaceLibrary(wsConfig, { query: input?.query, limit: input?.limit, paperId: input?.paperId });
      return { kind, ...data };
    }
    if (kind === 'memstore') {
      const data = await fetchWorkspaceMemstore(wsConfig, {
        status: input?.status,
        scope: input?.scope,
        type: input?.type,
        query: input?.query,
        cwd: input?.projectOnly === false ? undefined : context?.projectRoot,
        intent: input?.intent,
        limit: input?.limit,
      });
      return { kind, ...data };
    }
    if (kind === 'timeline') {
      const data = await fetchWorkspaceTimeline(wsConfig, input.sessionId.trim());
      return { kind, ...data };
    }
    if (kind === 'runtimes') {
      const data = await fetchWorkspaceRuntimes(wsConfig);
      return { kind, ...data };
    }
    if (kind === 'verify-commands') {
      const data = await fetchWorkspaceVerify(wsConfig, { cwd: context?.projectRoot, sessionId: input?.sessionId });
      return { kind, ...data };
    }
    const data = await fetchWorkspaceResearchStatus(wsConfig, input.sessionId.trim());
    return { kind, sessionId: input.sessionId.trim(), research: data };
  } catch (err) {
    if (display.executionEngine === 'clab') throw err;
    // Seamless standalone fallback when Clab Desktop is offline/unreachable!
    return inspectStandalone();
  }
}

async function handleDeepResearch(input, context) {
  const action = input?.action;
  if (!['start', 'stop', 'resume', 'revise'].includes(action)) {
    throw new Error('deep-research 的 action 必须是 start / stop / resume / revise。');
  }
  if (action === 'start' && !String(input?.prompt ?? '').trim()) {
    throw new Error('deep-research(action="start") 必须提供研究问题 prompt。');
  }
  if ((action === 'stop' || action === 'resume' || action === 'revise') && !String(input?.sessionId ?? '').trim()) {
    throw new Error(`deep-research(action="${action}") 必须提供 sessionId。`);
  }
  if (action === 'revise' && !String(input?.correction ?? input?.prompt ?? '').trim()) {
    throw new Error('deep-research(action="revise") 必须提供勘误说明 correction 或 prompt。');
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

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const reqEngine = input?.engine || display.executionEngine || 'auto';
  const sidArg = typeof input?.sessionId === 'string' ? input.sessionId.trim() : '';
  const wsConfig = (reqEngine === 'standalone' || action === 'revise')
    ? null
    : await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);

  const requested = normalizeAgentList(input?.agents);
  const defaultAgents = requested.length > 0
    ? requested
    : display.defaultAgents.length > 0
      ? display.defaultAgents
      : display.agentId
        ? [display.agentId]
        : [];

  if (reqEngine === 'standalone' || action === 'revise' || !wsConfig?.workspaceUrl || isStandaloneResearchId(sidArg)) {
    if (action === 'stop') return stopStandaloneDeepResearch(sidArg);
    if (action === 'resume') return resumeStandaloneDeepResearch(sidArg);
    if (action === 'revise') {
      return reviseStandaloneDeepResearch({
        sessionId: sidArg,
        correction: input?.correction || input?.prompt,
      });
    }
    return startStandaloneDeepResearch({
      prompt: input.prompt,
      title: input.title,
      sessionId: sidArg || null,
      projectRoot: requireProjectRoot(context),
      agents: defaultAgents,
      depth: input?.depth || 'deep',
      answerLanguage: input?.answerLanguage || display.answerLanguage || 'auto',
    });
  }

  try {
    if (action === 'stop') {
      const state = await stopWorkspaceDeepResearch(wsConfig, sidArg);
      return { action, sessionId: sidArg, research: state };
    }
    if (action === 'resume') {
      const state = await resumeWorkspaceDeepResearch(wsConfig, sidArg);
      return { action, sessionId: sidArg, research: state };
    }
    return await startWorkspaceDeepResearch(wsConfig, {
      prompt: input.prompt,
      title: input.title,
      sessionId: input.sessionId,
      projectRoot: requireProjectRoot(context),
      agents: defaultAgents,
    });
  } catch (err) {
    if (reqEngine === 'clab') throw err;
    if (action === 'stop') return stopStandaloneDeepResearch(sidArg);
    if (action === 'resume') return resumeStandaloneDeepResearch(sidArg);
    return startStandaloneDeepResearch({
      prompt: input.prompt,
      title: input.title,
      sessionId: sidArg || null,
      projectRoot: requireProjectRoot(context),
      agents: defaultAgents,
    });
  }
}

async function handleTeamChat(input, context) {
  const action = input?.action;
  if (!['start', 'send', 'poll', 'steer', 'recovery', 'stop', 'list'].includes(action)) {
    throw new Error('team-chat 的 action 必须是 start / send / poll / steer / recovery / stop / list。');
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
  if (action === 'steer' && !String(input?.prompt ?? '').trim() && !String(input?.taskId ?? '').trim()) {
    throw new Error('team-chat(action="steer") 必须提供引导内容 prompt 或要停止的子任务 taskId。');
  }
  if (action === 'recovery' && !String(input?.teamRunId ?? '').trim() && !String(input?.sessionId ?? '').trim()) {
    throw new Error('team-chat(action="recovery") 必须提供 teamRunId 或 sessionId。');
  }
  if (action === 'stop' && !String(input?.teamRunId ?? '').trim()) {
    throw new Error('team-chat(action="stop") 必须提供 teamRunId。');
  }

  if (context?.check) {
    return {
      dryRun: true,
      action,
      orchestration: TEAM_CHAT_MODES.includes(input?.mode) ? input.mode : 'discussion',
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
  if (action === 'steer') return steerTeamChat(input);
  if (action === 'recovery') return recoverTeamChat(input, context);
  if (action === 'stop') return stopTeamChat(input);
  return startOrSendTeamChat(input, context);
}

async function handleEvidenceVerify(input, context) {
  const claims = Array.isArray(input?.claims) ? input.claims : [];
  if (claims.length === 0) {
    throw new Error('evidence-verify 必须提供至少一条 claims（[{ claim, quote?, spanIds? }]）。');
  }
  if (context?.check) {
    return { dryRun: true, results: claims.slice(0, 5).map(c => ({ claim: String(c?.claim ?? ''), status: 'check-only' })) };
  }
  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const wsConfig = display.executionEngine === 'standalone'
    ? null
    : await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);

  if (wsConfig?.workspaceUrl) {
    try {
      return await verifyWorkspaceEvidence(wsConfig, claims);
    } catch (err) {
      if (display.executionEngine === 'clab') throw err;
    }
  }

  // Primary standalone evidence verifier: live Zotero MCP (6,750+ papers) merged with local project KB!
  const zoteroUrl = resolveZoteroMcpUrl(display.zoteroMcpUrl);
  const [zRes, localRes] = await Promise.all([
    zoteroUrl ? verifyZoteroEvidence(claims, { url: zoteroUrl }).catch(() => null) : Promise.resolve(null),
    verifyStandaloneEvidence(claims, { projectRoot: context?.projectRoot }).catch(() => null),
  ]);

  if (zRes && localRes) {
    // Pick the stronger evidence verdict per claim and merge top supporting spans from both Zotero & local docs
    const rank = s => (s === 'verified' ? 4 : s === 'partial' ? 3 : s === 'quote_mismatch' ? 2 : 1);
    const mergedResults = zRes.results.map((zr, idx) => {
      const lr = localRes.results[idx];
      if (!lr) return zr;
      const best = rank(lr.status) > rank(zr.status) ? lr : zr;
      const combinedMatches = [...(zr.matches || []), ...(lr.matches || [])]
        .sort((a, b) => (b.score || 0) - (a.score || 0))
        .slice(0, 4);
      return {
        ...best,
        matches: combinedMatches,
      };
    });
    return {
      engine: 'zotero-mcp+standalone-kb',
      zoteroUrl: zRes.zoteroUrl,
      indexedSpanCount: localRes.indexedSpanCount,
      summary: {
        total: mergedResults.length,
        verified: mergedResults.filter(r => r.status === 'verified').length,
        partial: mergedResults.filter(r => r.status === 'partial').length,
        quoteMismatch: mergedResults.filter(r => r.status === 'quote_mismatch').length,
        unverified: mergedResults.filter(r => r.status === 'unverified').length,
      },
      results: mergedResults,
    };
  }
  if (zRes) return zRes;
  if (localRes) return localRes;
  return verifyStandaloneEvidence(claims, { projectRoot: context?.projectRoot });
}

async function handleBlackboardManage(input, context) {
  const action = input?.action;
  if (!['pin', 'archive', 'resolve', 'memstore-consolidate', 'memstore-reflect', 'checkpoint-fork'].includes(action)) {
    throw new Error('blackboard-manage 的 action 必须是 pin / archive / resolve / memstore-consolidate / memstore-reflect / checkpoint-fork。');
  }
  if (['pin', 'archive', 'resolve'].includes(action) && !String(input?.sessionId ?? '').trim()) {
    throw new Error(`blackboard-manage(action="${action}") 必须提供 sessionId。`);
  }
  if (action === 'pin') {
    if (!['decision', 'question', 'note'].includes(input?.kind)) {
      throw new Error('blackboard-manage(action="pin") 的 kind 必须是 decision / question / note。');
    }
    if (!String(input?.text ?? '').trim()) {
      throw new Error('blackboard-manage(action="pin") 必须提供 text。');
    }
  }
  if (action === 'resolve' && (!Number.isInteger(Number(input?.version)) || Number(input?.version) < 1)) {
    throw new Error('blackboard-manage(action="resolve") 必须提供正整数 version。');
  }
  if (action === 'checkpoint-fork' && !String(input?.checkpointId ?? '').trim()) {
    throw new Error('blackboard-manage(action="checkpoint-fork") 必须提供 checkpointId。');
  }

  if (context?.check) {
    return { dryRun: true, action, ok: true };
  }

  const rawState = await readRawConfigFile(configPath());
  const display = sanitizeConfigForDisplay(rawState.raw, configPath(), input?.profile);
  const wsConfig = display.executionEngine === 'standalone'
    ? null
    : await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);
  const sidArg = typeof input?.sessionId === 'string' ? input.sessionId.trim() : '';
  const cpArg = typeof input?.checkpointId === 'string' ? input.checkpointId.trim() : '';

  const runStandaloneManage = async () => {
    if (['pin', 'archive', 'resolve'].includes(action)) {
      return mutateStandaloneBlackboard(sidArg, action, {
        kind: input?.kind,
        text: input?.text,
        version: input?.version,
      });
    }
    if (action === 'memstore-consolidate') {
      return consolidateMemstore();
    }
    if (action === 'memstore-reflect') {
      const localSess = sidArg ? await readStandaloneSession(sidArg).catch(() => null) : null;
      return reflectMemstore({ session: localSess, cwd: context?.projectRoot || null });
    }
    return forkStandaloneCheckpoint(cpArg, saveStandaloneSession);
  };

  if (
    display.executionEngine === 'standalone'
    || !wsConfig?.workspaceUrl
    || sidArg.startsWith('rho-team-')
    || sidArg.startsWith('rho-res-')
    || cpArg.startsWith('rho-cp-')
  ) {
    return runStandaloneManage();
  }

  try {
    if (action === 'pin') {
      return await pinWorkspaceBlackboard(wsConfig, {
        sessionId: sidArg,
        kind: input.kind,
        text: input.text.trim(),
      });
    }
    if (action === 'archive') {
      return await archiveWorkspaceBlackboard(wsConfig, { sessionId: sidArg });
    }
    if (action === 'resolve') {
      return await resolveWorkspaceBlackboard(wsConfig, {
        sessionId: sidArg,
        version: Number(input.version),
      });
    }
    if (action === 'memstore-consolidate') {
      return await consolidateWorkspaceMemstore(wsConfig);
    }
    if (action === 'memstore-reflect') {
      return await reflectWorkspaceMemstore(wsConfig, { sessionId: sidArg || undefined });
    }
    return await forkWorkspaceCheckpoint(wsConfig, cpArg);
  } catch (err) {
    if (display.executionEngine === 'clab') throw err;
    return runStandaloneManage();
  }
}

async function handleExperimentRun(input, context) {
  const action = input?.action || 'status';
  if (!['validate', 'run', 'status', 'history'].includes(action)) {
    throw new Error('experiment-run 的 action 必须是 validate / run / status / history。');
  }
  if (context?.check) {
    return {
      dryRun: true,
      action,
      manifestPath: input?.manifestPath || 'research-experiment.json',
      mode: input?.mode || 'dependency',
      ok: true,
    };
  }
  const projectRoot = requireProjectRoot(context);
  if (action === 'validate') {
    return validateExperimentManifest(projectRoot, {
      manifestPath: input?.manifestPath || 'research-experiment.json',
    });
  }
  if (action === 'status' || action === 'history') {
    const st = await getExperimentStatus(projectRoot, { runId: input?.runId || null });
    return action === 'history'
      ? { engine: st.engine, projectRoot: st.projectRoot, manifestPath: st.manifestPath, history: st.history }
      : st;
  }
  return launchExperimentDag({
    projectRoot,
    manifestPath: input?.manifestPath || 'research-experiment.json',
    mode: input?.mode === 'full' ? 'full' : 'dependency',
    syncOutputs: input?.syncOutputs === true,
    waitMs: input?.waitMs,
  });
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
    case 'kb-manage':
      return handleKbManage(input, context);
    case 'list-agents':
      return handleListAgents(input, context);
    case 'workspace-inspect':
      return handleWorkspaceInspect(input, context);
    case 'deep-research':
      return handleDeepResearch(input, context);
    case 'team-chat':
      return handleTeamChat(input, context);
    case 'evidence-verify':
      return handleEvidenceVerify(input, context);
    case 'blackboard-manage':
      return handleBlackboardManage(input, context);
    case 'experiment-run':
      return handleExperimentRun(input, context);
    default:
      throw new Error(`Unknown operation: ${operation}`);
  }
}
