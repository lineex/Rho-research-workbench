#!/usr/bin/env node
/**
 * Detached background runner for standalone read-only plan & parallel multi-agent
 * batch tasks (`submit-plan` and `delegate-team`) — requires ZERO external Clab.exe.
 *
 * Usage: node bin/task-runner.mjs <taskId1> [taskId2 ...]
 */

import { discoverLocalAcpAgents, runLocalAcpTurn } from '../lib/local-acp.mjs';
import { readStandaloneTask, writeStandaloneTask } from '../lib/standalone-tasks.mjs';
import { updateTasksInStore } from '../lib/batch-store.mjs';
import { recordRunMetric } from '../lib/standalone-memstore.mjs';

const taskIds = process.argv.slice(2).filter(Boolean);
if (!taskIds.length) process.exit(1);

const MAX_CONCURRENCY = 4;

async function runSingleTask(taskId, agentMap) {
  const task = await readStandaloneTask(taskId);
  if (!task || task.cancelRequested || task.state === 'canceled') return;

  const agent = agentMap.get(task.agentId) || [...agentMap.values()][0];
  if (!agent) {
    task.state = 'failed';
    task.error = `本机未找到可用 ACP Agent：${task.agentId}`;
    await writeStandaloneTask(task);
    await updateTasksInStore(new Map([[taskId, { state: 'failed', error: task.error }]])).catch(() => {});
    return;
  }

  task.state = 'working';
  task.runnerPid = process.pid;
  task.statusMessage = `${agent.name} 正在只读 plan 模式下分析执行…`;
  await writeStandaloneTask(task);
  await updateTasksInStore(new Map([[taskId, { state: 'working' }]])).catch(() => {});

  const startedAt = Date.now();
  try {
    const res = await runLocalAcpTurn({
      agent,
      cwd: task.projectRoot || process.cwd(),
      prompt: task.prompt,
      permissionMode: 'plan',
      model: task.model || undefined,
      answerLanguage: task.answerLanguage || 'auto',
      timeoutMs: 180_000,
    });

    const latest = await readStandaloneTask(taskId);
    if (latest?.cancelRequested) {
      latest.state = 'canceled';
      await writeStandaloneTask(latest);
      return;
    }

    task.state = 'completed';
    task.text = res.text || '';
    task.model = res.model || task.model || null;
    task.tokens = res.tokens || 0;
    task.cost = res.cost ?? null;
    task.durationMs = res.durationMs || (Date.now() - startedAt);
    task.firstTextMs = res.firstTextMs ?? null;
    task.tokensPerSecond = res.tokensPerSecond ?? null;
    if (res.recovered) task.recovered = true;
    task.statusMessage = `已完成（${Math.round(task.durationMs / 1000)}s${task.tokensPerSecond ? ` · ${task.tokensPerSecond} tok/s` : ''}）`;
    await writeStandaloneTask(task);
    await updateTasksInStore(new Map([[taskId, { state: 'completed', text: task.text }]])).catch(() => {});
    await recordRunMetric({
      agentId: agent.id,
      model: task.model,
      mode: task.mode || 'plan',
      phase: task.role || 'plan',
      status: 'ok',
      tokens: task.tokens,
      cost: task.cost,
      durationMs: task.durationMs,
      firstTextMs: task.firstTextMs,
      tokensPerSecond: task.tokensPerSecond,
      recovered: Boolean(res.recovered),
      cwd: task.projectRoot,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const latest = await readStandaloneTask(taskId);
    if (latest?.cancelRequested) return;
    task.state = 'failed';
    task.error = msg;
    task.durationMs = Date.now() - startedAt;
    task.statusMessage = `执行失败：${msg.slice(0, 140)}`;
    await writeStandaloneTask(task);
    await updateTasksInStore(new Map([[taskId, { state: 'failed', error: msg }]])).catch(() => {});
    await recordRunMetric({
      agentId: agent.id,
      model: task.model,
      mode: task.mode || 'plan',
      phase: task.role || 'plan',
      status: 'error',
      durationMs: task.durationMs,
      cwd: task.projectRoot,
    });
  }
}

async function main() {
  const local = await discoverLocalAcpAgents();
  const agentMap = new Map(local.agents.map(a => [a.id, a]));

  // Bounded parallel worker pool
  let cursor = 0;
  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, taskIds.length) }, async () => {
    while (cursor < taskIds.length) {
      const idx = cursor++;
      await runSingleTask(taskIds[idx], agentMap);
    }
  });
  await Promise.all(workers);
}

main().catch(() => process.exit(1));
