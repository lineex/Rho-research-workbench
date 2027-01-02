#!/usr/bin/env node
/**
 * Detached SSE keeper for interactive Clab multi-agent team discussions (`team-chat`).
 *
 * Spawned by `lib/team-chat.mjs` so Clab Desktop's `/api/group-chat` stays connected
 * across multi-round agent-to-agent debates, relays, leader/supervisor delegations,
 * and broadcasts even after Rho's short-lived extension-worker exits.
 *
 * Security:
 * - Reads `harness-token.json` directly from local disk; NEVER receives tokens on argv/env.
 * - Writes sanitized progress & turns atomically (0600) to the state file.
 */

import fs from 'node:fs/promises';
import { displayNameForAgent, formatModelLabel, resolveAgentVendor } from '../lib/catalog.mjs';
import {
  atomicWriteJson,
  loadOptionalWorkspaceConfig,
  redactSecrets,
} from '../lib/config.mjs';
import { discoverLocalAcpAgents, runLocalAcpTurn } from '../lib/local-acp.mjs';
import { runStandaloneTeam } from '../lib/standalone-orchestrator.mjs';
import { normalizeContinuousMode, resolveMaxContinuousCycles, runContinuousTaskLoop } from '../lib/continuous-loop.mjs';

const stateFile = process.argv[2];
if (!stateFile) process.exit(2);

const MAX_RUNTIME_MS = 14 * 60 * 1000;

async function readState() {
  const raw = await fs.readFile(stateFile, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

async function persist(state) {
  state.updatedAt = new Date().toISOString();
  // Never persist raw requestBody secrets (there are none, keep file compact).
  const toSave = { ...state };
  delete toSave.requestBody;
  await atomicWriteJson(stateFile, toSave);
}

async function main() {
  const state = await readState();
  const requestBody = state.requestBody;
  if (!requestBody) throw new Error('Missing requestBody in team-run state.');

  const isStandalone = state.engine === 'standalone';
  const wsConfig = isStandalone ? null : await loadOptionalWorkspaceConfig();
  const workspaceUrl = isStandalone ? null : (state.workspaceUrl || wsConfig?.workspaceUrl);
  const workspaceToken = isStandalone ? null : (wsConfig?.workspaceToken || null);
  if (!isStandalone && !workspaceUrl) throw new Error('Unable to resolve local Clab workspace URL.');

  state.runnerPid = process.pid;
  state.status = 'running';
  await persist(state);

  const ac = new AbortController();
  const maxTimer = setTimeout(() => ac.abort(), MAX_RUNTIME_MS);
  maxTimer.unref?.();

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (workspaceToken) headers['x-clab-token'] = workspaceToken;

  const activeRuns = new Set();
  const turnByRunId = new Map();
  const blockToRunId = new Map();
  const roundCounter = new Map();
  let lastPersistAt = 0;
  let dirty = false;

  const flush = async (force = false) => {
    if (!dirty && !force) return;
    const now = Date.now();
    if (!force && now - lastPersistAt < 400) return;
    state.activeRunIds = [...activeRuns];
    dirty = false;
    lastPersistAt = now;
    await persist(state).catch(() => {});
  };

  const stopOnSignal = async () => {
    ac.abort();
    if (!isStandalone && workspaceUrl) {
      for (const runId of activeRuns) {
        await fetch(`${workspaceUrl}/api/runs/${encodeURIComponent(runId)}/stop`, {
          method: 'POST',
          headers: workspaceToken ? { 'x-clab-token': workspaceToken } : {},
          signal: AbortSignal.timeout(2500),
        }).catch(() => {});
      }
    }
    state.status = 'stopped';
    state.activeRunIds = [];
    state.guidanceAvailable = false;
    state.endedAt = new Date().toISOString();
    await persist(state).catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void stopOnSignal());
  process.on('SIGINT', () => void stopOnSignal());

  const ensureTurn = (runId, agentId, model, meta = {}) => {
    const key = runId || `${agentId}-${state.turns.length}`;
    let turn = turnByRunId.get(key);
    if (!turn) {
      const count = (roundCounter.get(agentId) || 0) + 1;
      roundCounter.set(agentId, count);
      turn = {
        runId: runId || null,
        agentId: agentId || 'unknown',
        displayName: displayNameForAgent(agentId || 'unknown'),
        vendor: resolveAgentVendor(agentId || 'unknown', model),
        model: formatModelLabel(model) || null,
        round: Number.isInteger(meta.round) && meta.round > 0 ? meta.round : count,
        phase: typeof meta.phase === 'string' && meta.phase ? meta.phase : null,
        status: 'running',
        text: '',
        tools: [],
        error: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
      };
      turnByRunId.set(key, turn);
      state.turns.push(turn);
      dirty = true;
    } else {
      if (model && !turn.model) { turn.model = model; dirty = true; }
      if (typeof meta.phase === 'string' && meta.phase && !turn.phase) { turn.phase = meta.phase; dirty = true; }
    }
    return turn;
  };

  const handlePermission = async frame => {
    const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
    if (!requestId || !workspaceUrl) return;
    const tool = String(frame.toolName || '').toLowerCase();
    const isReadOnlyTool = /^(read|glob|grep|ls|list|search|find|websearch|webfetch|view|cat)/.test(tool);
    const allow = !state.readOnlyGuard && isReadOnlyTool;
    const body = allow
      ? { requestId, behavior: 'allow', optionId: 'allow_once' }
      : { requestId, behavior: 'deny', reasonCode: 'user_rejected', message: '后台多智能体讨论模式不自动批准写入/执行操作，请仅基于已有信息完成分析与讨论。' };
    await fetch(`${workspaceUrl}/api/permission-response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(workspaceToken ? { 'x-clab-token': workspaceToken } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    }).catch(() => {});
  };

  const handleFrame = frame => {
    if (!frame || typeof frame !== 'object') return;
    const type = frame.type;

    if (type === 'group_init') {
      if (typeof frame.sessionId === 'string' && frame.sessionId) {
        state.sessionId = frame.sessionId;
        dirty = true;
      }
      if (typeof frame.roundId === 'string' && frame.roundId) {
        state.roundId = frame.roundId;
        dirty = true;
      }
      return;
    }

    if (type === 'group_stage' && typeof frame.stage === 'string') {
      state.stage = frame.stage;
      dirty = true;
      return;
    }

    if (type === 'group_guidance') {
      state.roundId = typeof frame.roundId === 'string' && frame.roundId ? frame.roundId : state.roundId ?? null;
      state.guidanceAvailable = Boolean(frame.roundId);
      dirty = true;
      return;
    }

    if (type === 'group_progress') {
      if (typeof frame.roundId === 'string' && frame.roundId) state.roundId = frame.roundId;
      if (!Array.isArray(state.progress)) state.progress = [];
      const key = frame.taskId || frame.id || `${frame.agentId || 'step'}-${frame.name || ''}`;
      const entry = {
        key,
        taskId: frame.taskId ?? frame.id ?? null,
        agentId: frame.agentId ?? null,
        name: frame.name ?? null,
        mode: frame.mode ?? null,
        status: frame.status ?? frame.state ?? 'running',
        canCancel: Boolean(frame.canCancel),
        canSteer: Boolean(frame.canSteer),
        updatedAt: new Date().toISOString(),
      };
      const idx = state.progress.findIndex(p => p.key === key);
      if (idx >= 0) state.progress[idx] = entry;
      else state.progress.push(entry);
      dirty = true;
      return;
    }

    if (type === 'group_review' && typeof frame.agentId === 'string') {
      state.notes.push(`${displayNameForAgent(frame.agentId)} 正在执行独立验收审查`);
      dirty = true;
      return;
    }

    if (type === 'group_note' && typeof frame.text === 'string' && frame.text.trim()) {
      state.notes.push(frame.text.trim());
      dirty = true;
      return;
    }

    if (type === 'run_start') {
      if (typeof frame.sessionId === 'string' && frame.sessionId) state.sessionId = frame.sessionId;
      if (typeof frame.runId === 'string' && frame.runId) activeRuns.add(frame.runId);
      ensureTurn(frame.runId, frame.agentId, frame.modelEffective || frame.model || null, {
        phase: frame.phase,
        round: frame.round,
      });
      dirty = true;
      return;
    }

    if (type === 'block_open' && frame.block) {
      const b = frame.block;
      const runId = frame.runId || null;
      if (b.id && runId) blockToRunId.set(b.id, runId);
      const turn = runId ? turnByRunId.get(runId) : state.turns.at(-1);
      if (b.type === 'text' && typeof b.text === 'string' && b.text && turn) {
        turn.text += b.text;
        dirty = true;
      } else if (b.type === 'tool' && turn) {
        turn.tools.push(String(b.name || 'tool'));
        dirty = true;
      } else if (b.type === 'error' && typeof b.message === 'string' && turn) {
        turn.error = redactSecrets(b.message.trim(), [workspaceToken]);
        turn.status = 'failed';
        dirty = true;
      }
      return;
    }

    if (type === 'block_delta' && frame.channel === 'text' && typeof frame.delta === 'string') {
      const runId = frame.runId || blockToRunId.get(frame.blockId) || null;
      const turn = runId ? turnByRunId.get(runId) : state.turns.at(-1);
      if (turn) {
        turn.text += frame.delta;
        dirty = true;
      }
      return;
    }

    if (type === 'permission_request') {
      void handlePermission(frame);
      return;
    }

    if (type === 'run_end' || type === 'turn_done') {
      const runId = typeof frame.runId === 'string' ? frame.runId : null;
      if (runId) activeRuns.delete(runId);
      const turn = runId ? turnByRunId.get(runId) : null;
      if (turn) {
        turn.status = frame.status === 'error' ? 'failed' : frame.status === 'aborted' ? 'stopped' : 'completed';
        if (typeof frame.firstTextMs === 'number') turn.firstTextMs = frame.firstTextMs;
        if (typeof frame.tokensPerSecond === 'number') turn.tokensPerSecond = frame.tokensPerSecond;
        if (typeof frame.tokens === 'number' && frame.tokens > 0) turn.tokens = frame.tokens;
        if (frame.recovered) turn.recovered = true;
        if (frame.failoverFrom) turn.failoverFrom = frame.failoverFrom;
        turn.endedAt = new Date().toISOString();
        dirty = true;
      }
      return;
    }

    if (type === 'error' && typeof frame.message === 'string' && frame.message.trim()) {
      state.error = redactSecrets(frame.message.trim(), [workspaceToken]);
      dirty = true;
    }
  };

  // Standalone Built-in Native ACP Orchestration Engine (ZERO external Clab.exe needed!)
  if (isStandalone) {
    try {
      const discovered = await discoverLocalAcpAgents();
      const byId = new Map(discovered.agents.map(a => [a.id, a]));
      const chosenAgents = (Array.isArray(state.members) ? state.members : [])
        .map(id => byId.get(id))
        .filter(Boolean);
      const finalAgents = chosenAgents.length > 0 ? chosenAgents : discovered.agents.slice(0, 4);
      if (finalAgents.length === 0) {
        throw new Error('内置独立多智能体引擎未发现本机可用的 ACP CLI（Codex / Antigravity / DeepSeek Harness / Gemini）。');
      }
      const continuousMode = normalizeContinuousMode(
        state.continuousMode || requestBody.continuousMode || 'off',
        { reasoningEffort: requestBody.reasoningEffort || 'auto', permissionMode: state.permissionMode || 'default' },
      );
      const runTeamCycle = async (promptText, cycleAutoVerify) => {
        const res = await runStandaloneTeam({
          agents: finalAgents,
          orchestration: state.orchestration || 'discussion',
          prompt: promptText,
          title: state.title,
          cwd: state.projectRoot || process.cwd(),
          permissionMode: state.permissionMode || 'default',
          readOnlyGuard: Boolean(state.readOnlyGuard),
          reasoningEffort: requestBody.reasoningEffort || 'auto',
          answerLanguage: requestBody.answerLanguage || 'auto',
          autoVerify: cycleAutoVerify,
          maxTurns: requestBody.maxTurns ?? null,
          sessionId: state.sessionId || requestBody.sessionId || null,
          teamRunId: state.teamRunId,
          signal: ac.signal,
          onFrame: frame => {
            handleFrame(frame);
            void flush(false);
          },
        });
        const lastGood = [...(res?.turns || [])].reverse().find(t => t.text && !t.error);
        return { text: lastGood?.text || '' };
      };

      if (continuousMode !== 'off') {
        const maxCycles = resolveMaxContinuousCycles();
        const requireVerify = continuousMode === 'until-verified' || state.permissionMode === 'autoReview';
        state.notes.push(`已启用持续任务模式（上限 ${maxCycles} 阶段${requireVerify ? ' · 自动审查验收' : ''}），将持续推进直到全部目标完成。`);
        dirty = true;
        await flush(true);
        await runContinuousTaskLoop({
          originalPrompt: requestBody.message,
          maxCycles,
          requireVerify,
          signal: ac.signal,
          onProgress: ev => {
            if (ev.type === 'cycle_start' && ev.cycle > 1) {
              state.notes.push(`持续任务模式：自动进入第 ${ev.cycle}/${ev.maxCycles} 阶段继续推进…`);
              dirty = true;
              void flush(true);
            } else if (ev.type === 'blocked') {
              state.notes.push(`持续任务模式：第 ${ev.cycle} 阶段需要人工确认：${ev.detail || '见上方说明'}`);
              dirty = true;
              void flush(true);
            } else if (ev.type === 'stalled') {
              state.notes.push('持续任务模式：连续 2 个阶段未产生新进展，已自动停止。');
              dirty = true;
              void flush(true);
            }
          },
          executeCycle: ({ prompt: cyclePrompt }) => runTeamCycle(cyclePrompt, false),
          verifyCycle: async ({ summary, lastOutput }) => {
            const reviewer = finalAgents.find(a => a.id !== finalAgents[0].id) || finalAgents[0];
            const r = await runLocalAcpTurn({
              agent: reviewer,
              cwd: state.projectRoot || process.cwd(),
              prompt: `请以只读方式独立验收以下团队交付是否已完全满足用户目标，并在末尾返回 JSON {"verdict":"pass|issues|unverified","summary":"..."}：\n\n【总目标】\n${requestBody.message}\n\n【待验收结果】\n${(lastOutput || summary).slice(0, 5000)}`,
              permissionMode: 'plan',
              reasoningEffort: requestBody.reasoningEffort || 'auto',
              answerLanguage: requestBody.answerLanguage || 'auto',
              signal: ac.signal,
            });
            return { text: r.text || '' };
          },
        });
      } else {
        await runTeamCycle(requestBody.message, Boolean(requestBody.autoVerify));
      }
      for (const turn of state.turns) {
        if (turn.status === 'running') {
          turn.status = 'completed';
          turn.endedAt = new Date().toISOString();
        }
      }
      state.status = state.error && state.turns.every(t => !t.text) ? 'failed' : 'completed';
    } catch (err) {
      state.status = ac.signal.aborted ? 'stopped' : 'failed';
      if (!ac.signal.aborted) {
        state.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(maxTimer);
      state.activeRunIds = [];
      state.guidanceAvailable = false;
      state.endedAt = new Date().toISOString();
      await flush(true);
    }
    return;
  }

  let res;
  try {
    res = await fetch(`${workspaceUrl}/api/group-chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(maxTimer);
    state.status = 'failed';
    state.error = redactSecrets(`连接 Clab 群聊失败：${err instanceof Error ? err.message : String(err)}`, [workspaceToken]);
    state.endedAt = new Date().toISOString();
    await persist(state);
    return;
  }

  if (!res.ok || !res.body) {
    clearTimeout(maxTimer);
    const errText = await res.text().catch(() => '');
    let detail = errText.slice(0, 300);
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error) detail = parsed.error;
    } catch {}
    state.status = 'failed';
    state.error = redactSecrets(`Clab 群聊返回 HTTP ${res.status}：${detail}`, [workspaceToken]);
    state.endedAt = new Date().toISOString();
    await persist(state);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1 || (sep = buffer.indexOf('\r\n\r\n')) !== -1) {
        const isCrlf = buffer.slice(sep, sep + 4) === '\r\n\r\n';
        const chunk = buffer.slice(0, sep);
        buffer = buffer.slice(sep + (isCrlf ? 4 : 2));
        for (const rawLine of chunk.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            handleFrame(JSON.parse(payload));
          } catch {}
        }
      }
      await flush(false);
    }
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        try { handleFrame(JSON.parse(line.slice(5).trim())); } catch {}
      }
    }
    for (const turn of state.turns) {
      if (turn.status === 'running') {
        turn.status = 'completed';
        turn.endedAt = new Date().toISOString();
      }
    }
    state.status = state.error && state.turns.every(t => !t.text) ? 'failed' : 'completed';
  } catch (err) {
    state.status = ac.signal.aborted ? 'stopped' : 'failed';
    if (!ac.signal.aborted) {
      state.error = redactSecrets(err instanceof Error ? err.message : String(err), [workspaceToken]);
    }
  } finally {
    clearTimeout(maxTimer);
    state.activeRunIds = [];
    state.guidanceAvailable = false;
    state.endedAt = new Date().toISOString();
    await flush(true);
  }
}

main().catch(async err => {
  try {
    const state = await readState();
    state.status = 'failed';
    state.error = err instanceof Error ? err.message : String(err);
    state.endedAt = new Date().toISOString();
    await persist(state);
  } catch {}
  process.exit(1);
});
