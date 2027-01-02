/**
 * Native Standalone Task & Parallel Batch Engine for `lineex.clab` v3.0.
 *
 * Powers `submit-plan`, `delegate-team`, `task-status`, `wait-task`, `wait-batch`,
 * `list-tasks`, and `cancel-task` 100% locally via local ACP CLIs with ZERO
 * external Clab Desktop / A2A server dependency.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, pluginConfigDir } from './config.mjs';
import { displayNameForAgent, resolveAgentVendor } from './catalog.mjs';
import { discoverLocalAcpAgents } from './local-acp.mjs';
import { recordBatch, updateTasksInStore } from './batch-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASK_RUNNER_BIN = path.resolve(HERE, '..', 'bin', 'task-runner.mjs');
const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled', 'rejected', 'submit-failed']);
const MAX_STORED_TASKS = 120;

export function standaloneTasksDir(env = process.env, platform = process.platform) {
  return path.join(pluginConfigDir(env, platform), 'standalone-tasks');
}

export function standaloneTaskPath(taskId, env = process.env, platform = process.platform) {
  const safe = String(taskId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 standalone taskId。');
  return path.join(standaloneTasksDir(env, platform), `${safe}.json`);
}

export function isStandaloneTaskId(taskId) {
  return typeof taskId === 'string' && taskId.startsWith('local-');
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPidTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      const taskkillExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      spawn(taskkillExe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

export async function readStandaloneTask(taskId, env = process.env) {
  try {
    const raw = await fs.readFile(standaloneTaskPath(taskId, env), 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeStandaloneTask(task, env = process.env) {
  task.updatedAt = new Date().toISOString();
  await atomicWriteJson(standaloneTaskPath(task.taskId, env), task);
  return task;
}

async function pruneOldTasks(env = process.env) {
  try {
    const dir = standaloneTasksDir(env);
    const names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
    if (names.length <= MAX_STORED_TASKS) return;
    const stats = await Promise.all(
      names.map(async n => ({ full: path.join(dir, n), mtime: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })),
    );
    stats.sort((a, b) => b.mtime - a.mtime);
    await Promise.all(stats.slice(MAX_STORED_TASKS).map(s => fs.rm(s.full, { force: true }).catch(() => {})));
  } catch {}
}

function resolveLocalAgentForJob(requestedAgentId, localAgents) {
  if (!localAgents.length) {
    throw new Error('本机未发现可用的 ACP Agent（请安装 Codex / Antigravity / DeepSeek Harness / Gemini CLI）。');
  }
  const exact = localAgents.find(a => a.id === requestedAgentId);
  if (exact) return { agent: exact, substituted: false };
  // Graceful fallback to first ready local agent if requested one isn't installed locally
  return { agent: localAgents[0], substituted: Boolean(requestedAgentId) };
}

function spawnDetachedTaskRunner(taskIds, env = process.env) {
  const child = spawn(process.execPath, [TASK_RUNNER_BIN, ...taskIds], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env },
  });
  child.unref();
  return child.pid || null;
}

function formatTaskForApi(task) {
  return {
    taskId: task.taskId,
    engine: 'standalone',
    agentId: task.agentId,
    displayName: task.displayName || displayNameForAgent(task.agentId),
    vendor: task.vendor || resolveAgentVendor(task.agentId, task.model),
    model: task.model ?? null,
    title: task.title || null,
    mode: task.mode || 'plan',
    permissionMode: 'plan',
    state: task.state,
    terminal: TERMINAL_STATES.has(task.state),
    statusMessage: task.statusMessage || null,
    ...(task.text ? { text: task.text } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.tokens ? { tokens: task.tokens } : {}),
    ...(task.durationMs ? { durationMs: task.durationMs } : {}),
    ...(task.firstTextMs != null ? { firstTextMs: task.firstTextMs } : {}),
    ...(task.tokensPerSecond != null ? { tokensPerSecond: task.tokensPerSecond } : {}),
    ...(task.recovered ? { recovered: true } : {}),
    timestamp: task.updatedAt || task.createdAt,
  };
}

export async function submitStandalonePlan({
  prompt,
  title,
  projectRoot,
  agentId = null,
  model = null,
  focus = 'plan',
  answerLanguage = 'auto',
  env = process.env,
}) {
  const local = await discoverLocalAcpAgents({ env });
  const { agent, substituted } = resolveLocalAgentForJob(agentId, local.agents);
  const taskId = `local-plan-${randomUUID().slice(0, 8)}`;
  const batchId = `plan-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  const record = {
    taskId,
    batchId,
    engine: 'standalone',
    mode: focus,
    title: title || String(prompt).slice(0, 60),
    projectRoot: path.resolve(projectRoot || process.cwd()),
    agentId: agent.id,
    requestedAgentId: agentId || agent.id,
    substituted,
    displayName: agent.name || displayNameForAgent(agent.id),
    vendor: agent.vendor || resolveAgentVendor(agent.id, model || agent.defaultModel),
    model: model || agent.defaultModel || null,
    role: focus,
    roleLabel: focus,
    prompt,
    permissionMode: 'plan',
    answerLanguage,
    state: 'submitted',
    statusMessage: substituted
      ? `已由内置引擎使用本机就绪成员 ${agent.name} 替代未安装的 ${agentId} 执行只读规划`
      : `已由内置独立引擎提交给本机 ${agent.name}（只读 plan 模式）`,
    text: '',
    error: null,
    runnerPid: null,
    cancelRequested: false,
    createdAt: now,
    updatedAt: now,
  };

  await writeStandaloneTask(record, env);
  const runnerPid = spawnDetachedTaskRunner([taskId], env);
  record.runnerPid = runnerPid;
  await writeStandaloneTask(record, env);
  await pruneOldTasks(env);

  await recordBatch({
    batchId,
    engine: 'standalone',
    mode: focus,
    title: record.title,
    profile: 'standalone',
    projectRoot: record.projectRoot,
    tasks: [
      {
        agentId: record.agentId,
        displayName: record.displayName,
        vendor: record.vendor,
        model: record.model,
        role: focus,
        roleLabel: focus,
        taskId,
        state: 'submitted',
        text: '',
        error: null,
      },
    ],
  }).catch(() => {});

  return {
    ...formatTaskForApi(record),
    batchId,
    focus,
    profile: 'standalone',
    note: `已通过 Rho 原生多智能体执行引擎提交给本机 ${record.displayName}（只读 plan 模式）。请使用 wait-task(taskId="${taskId}") 获取结果。`,
  };
}

export async function submitStandaloneBatch({
  plan,
  projectRoot,
  answerLanguage = 'auto',
  env = process.env,
}) {
  const local = await discoverLocalAcpAgents({ env });
  if (!local.agents.length) {
    throw new Error('本机未发现可用的 ACP Agent，无法启动独立多智能体协作批次。');
  }

  const batchId = `${plan.mode}-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const root = path.resolve(projectRoot || process.cwd());

  const usedIds = new Set();
  const records = plan.jobs.map((job, idx) => {
    let chosen = local.agents.find(a => a.id === job.agentId);
    let substituted = false;
    if (!chosen) {
      // Pick a ready local agent not yet assigned when possible for cross-vendor diversity
      chosen = local.agents.find(a => !usedIds.has(a.id)) || local.agents[idx % local.agents.length];
      substituted = true;
    }
    usedIds.add(chosen.id);
    const taskId = `local-${plan.mode}-${randomUUID().slice(0, 8)}`;
    return {
      taskId,
      batchId,
      engine: 'standalone',
      mode: plan.mode,
      title: job.title,
      projectRoot: root,
      agentId: chosen.id,
      requestedAgentId: job.agentId,
      substituted,
      displayName: chosen.name || displayNameForAgent(chosen.id),
      vendor: chosen.vendor || resolveAgentVendor(chosen.id, job.model || chosen.defaultModel),
      model: job.model || chosen.defaultModel || null,
      role: job.role,
      roleLabel: job.roleLabel,
      prompt: job.prompt,
      permissionMode: 'plan',
      answerLanguage,
      state: 'submitted',
      statusMessage: substituted
        ? `本机未安装 ${job.agentId}，已自动由 ${chosen.name} 补位执行（只读 plan）`
        : `已提交给本机 ${chosen.name} 并行执行（只读 plan）`,
      text: '',
      error: null,
      runnerPid: null,
      cancelRequested: false,
      createdAt: now,
      updatedAt: now,
    };
  });

  for (const r of records) {
    await writeStandaloneTask(r, env);
  }
  const taskIds = records.map(r => r.taskId);
  const runnerPid = spawnDetachedTaskRunner(taskIds, env);
  for (const r of records) {
    r.runnerPid = runnerPid;
    await writeStandaloneTask(r, env);
  }
  await pruneOldTasks(env);

  const tasks = records.map(r => ({
    agentId: r.agentId,
    displayName: r.displayName,
    vendor: r.vendor,
    model: r.model,
    role: r.role,
    roleLabel: r.roleLabel,
    taskId: r.taskId,
    state: 'submitted',
    terminal: false,
    error: null,
  }));

  await recordBatch({
    batchId,
    engine: 'standalone',
    mode: plan.mode,
    title: plan.title,
    profile: 'standalone',
    projectRoot: root,
    independence: plan.independence,
    tasks,
  }).catch(() => {});

  return {
    batchId,
    engine: 'standalone',
    mode: plan.mode,
    title: plan.title,
    profile: 'standalone',
    permissionMode: 'plan',
    projectPath: root,
    independence: plan.independence,
    counts: { total: tasks.length, completed: 0, running: tasks.length, failed: 0, canceled: 0, other: 0 },
    tasks,
    note: `已通过 Rho 原生多智能体执行引擎向 ${tasks.length} 位本机 ACP 成员并行提交只读 plan 任务。请使用 wait-batch(batchId="${batchId}") 轮询对比结果。`,
  };
}

export async function getStandaloneTaskStatus(taskId, env = process.env) {
  const task = await readStandaloneTask(taskId, env);
  if (!task) throw new Error(`未找到本地独立任务：${taskId}`);
  if (!TERMINAL_STATES.has(task.state) && task.runnerPid && !isPidAlive(task.runnerPid)) {
    // Re-read once in case worker finished right before exiting
    const fresh = await readStandaloneTask(taskId, env);
    if (fresh && TERMINAL_STATES.has(fresh.state)) return formatTaskForApi(fresh);
    task.state = task.cancelRequested ? 'canceled' : 'failed';
    task.error = task.error || (task.cancelRequested ? '已取消' : '后台任务进程意外退出');
    await writeStandaloneTask(task, env).catch(() => {});
  }
  return formatTaskForApi(task);
}

export async function waitForStandaloneTask(taskId, timeoutMs = 20000, env = process.env) {
  const started = Date.now();
  const cap = Math.min(24000, Math.max(500, Number(timeoutMs) || 20000));
  const deadline = started + cap;

  while (true) {
    const status = await getStandaloneTaskStatus(taskId, env);
    if (status.terminal || Date.now() >= deadline) {
      await updateTasksInStore(new Map([[taskId, status]])).catch(() => {});
      return { ...status, waitedMs: Date.now() - started };
    }
    await new Promise(r => setTimeout(r, 350));
  }
}

export async function waitForStandaloneTasksBatch(taskIds, timeoutMs = 20000, env = process.env) {
  const started = Date.now();
  const cap = Math.min(24000, Math.max(500, Number(timeoutMs) || 20000));
  const deadline = started + cap;

  let statuses = new Map();
  while (true) {
    const list = await Promise.all(
      taskIds.map(async id => {
        try {
          return [id, await getStandaloneTaskStatus(id, env)];
        } catch (err) {
          return [id, { taskId: id, state: 'failed', terminal: true, error: err instanceof Error ? err.message : String(err) }];
        }
      }),
    );
    statuses = new Map(list);
    const allDone = [...statuses.values()].every(s => s.terminal);
    if (allDone || Date.now() >= deadline) {
      await updateTasksInStore(statuses).catch(() => {});
      return { waitedMs: Date.now() - started, statuses };
    }
    await new Promise(r => setTimeout(r, 400));
  }
}

export async function listStandaloneTasks({ limit = 20, status = null, includeArtifacts = false } = {}, env = process.env) {
  const dir = standaloneTasksDir(env);
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
  } catch {
    return { supported: true, engine: 'standalone', totalSize: 0, nextPageToken: null, tasks: [] };
  }
  const rows = [];
  for (const n of names) {
    const t = await readStandaloneTask(n.replace(/\.json$/, ''), env);
    if (!t) continue;
    if (status && t.state !== status) continue;
    const item = formatTaskForApi(t);
    if (!includeArtifacts) delete item.text;
    rows.push(item);
  }
  rows.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  return {
    supported: true,
    engine: 'standalone',
    totalSize: rows.length,
    nextPageToken: null,
    tasks: rows.slice(0, Math.min(50, Math.max(1, limit))),
  };
}

export async function cancelStandaloneTask(taskId, env = process.env) {
  const task = await readStandaloneTask(taskId, env);
  if (!task) throw new Error(`未找到本地独立任务：${taskId}`);
  if (TERMINAL_STATES.has(task.state)) {
    return { taskId, state: task.state, canceled: false, note: `任务已处于终态（${task.state}）。` };
  }
  task.cancelRequested = true;
  task.state = 'canceled';
  task.statusMessage = '已取消本地独立任务';
  await writeStandaloneTask(task, env);
  if (task.runnerPid) killPidTree(task.runnerPid);
  await updateTasksInStore(new Map([[taskId, { state: 'canceled' }]])).catch(() => {});
  return { taskId, engine: 'standalone', state: 'canceled', canceled: true };
}
