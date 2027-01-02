/**
 * Real interactive multi-agent team orchestration for `lineex.clab` (`team-chat`).
 *
 * Unlike one-shot A2A `delegate-team` (where each agent runs in total isolation),
 * `team-chat` launches a real Clab Desktop `/api/group-chat` session (`debate`,
 * `relay`, `leader`, `supervisor`, `broadcast`, `dispatch`) via a tiny detached
 * SSE keeper (`bin/team-runner.mjs`) so Clab's 20-second disconnect abort never
 * interrupts multi-round agent-to-agent discussion when Rho's short-lived
 * extension worker exits.
 *
 * Security invariants:
 * - Tokens (`x-clab-token`) are NEVER passed on CLI argv or stored in run state;
 *   `bin/team-runner.mjs` reads `harness-token.json` directly from local disk.
 * - All state files are written atomically with mode 0600 inside Rho's plugin dir.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { displayNameForAgent, formatModelLabel, resolveAgentVendor } from './catalog.mjs';
import { isWriteCapablePermission, normalizeEffortLevel, normalizePermissionMode } from './engine-guards.mjs';
import { normalizeContinuousMode } from './continuous-loop.mjs';
import {
  AGENT_ID_PATTERN,
  atomicWriteJson,
  configPath,
  loadOptionalWorkspaceConfig,
  pluginConfigDir,
  readRawConfigFile,
  redactSecrets,
  sanitizeConfigForDisplay,
} from './config.mjs';
import {
  adjustWorkspaceGroupChat,
  fetchWorkspaceAgents,
  fetchWorkspaceBlackboard,
  fetchWorkspaceGroupRecovery,
  fetchWorkspaceSessionDetail,
  fetchWorkspaceTimeline,
} from './workspace.mjs';
import { hasWorktreeBase } from './dispatch.mjs';
import { discoverLocalAcpAgents } from './local-acp.mjs';
import { appendSteerDirective, readStandaloneSession } from './standalone-orchestrator.mjs';
import { listCheckpointsForSession } from './standalone-memstore.mjs';

export const TEAM_CHAT_MODES = Object.freeze([
  'discussion',
  'debate',
  'relay',
  'leader',
  'supervisor',
  'broadcast',
  'blind-review',
  'review',
  'ai-cross',
  'dispatch',
]);

export const TEAM_CHAT_PERMISSIONS = Object.freeze(['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess']);

const PARALLEL_MODES = new Set(['broadcast', 'leader', 'supervisor', 'dispatch']);
const RUNNER_SCRIPT = fileURLToPath(new URL('../bin/team-runner.mjs', import.meta.url));
const MAX_STORED_RUNS = 40;

export function teamRunsDir(env = process.env, platform = process.platform) {
  return path.join(pluginConfigDir(env, platform), 'team-runs');
}

export function teamRunStatePath(teamRunId, env = process.env, platform = process.platform) {
  const safe = String(teamRunId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 teamRunId。');
  return path.join(teamRunsDir(env, platform), `${safe}.json`);
}

async function readRunState(teamRunId) {
  try {
    const text = await fs.readFile(teamRunStatePath(teamRunId), 'utf8');
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function pruneOldRuns() {
  try {
    const dir = teamRunsDir();
    const names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
    if (names.length <= MAX_STORED_RUNS) return;
    const stats = await Promise.all(
      names.map(async name => {
        const full = path.join(dir, name);
        const st = await fs.stat(full).catch(() => null);
        return { full, mtime: st?.mtimeMs ?? 0 };
      }),
    );
    stats.sort((a, b) => b.mtime - a.mtime);
    await Promise.all(stats.slice(MAX_STORED_RUNS).map(s => fs.rm(s.full, { force: true }).catch(() => {})));
  } catch {
    // Non-fatal cleanup.
  }
}

export async function listTeamRuns({ projectRoot = null, limit = 15 } = {}) {
  const dir = teamRunsDir();
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
  } catch {
    return [];
  }
  const target = projectRoot ? path.resolve(projectRoot).toLowerCase() : null;
  const rows = [];
  for (const name of names) {
    try {
      const data = JSON.parse((await fs.readFile(path.join(dir, name), 'utf8')).replace(/^\uFEFF/, ''));
      if (!data?.teamRunId) continue;
      if (target && data.projectRoot && path.resolve(data.projectRoot).toLowerCase() !== target) continue;
      rows.push({
        teamRunId: data.teamRunId,
        sessionId: data.sessionId ?? null,
        title: data.title ?? '',
        orchestration: data.orchestration,
        requestedMode: data.requestedMode ?? data.orchestration,
        members: data.members ?? [],
        status: data.status ?? 'unknown',
        turnCount: Array.isArray(data.turns) ? data.turns.length : 0,
        noteCount: Array.isArray(data.notes) ? data.notes.length : 0,
        startedAt: data.startedAt ?? null,
        updatedAt: data.updatedAt ?? null,
        endedAt: data.endedAt ?? null,
        projectRoot: data.projectRoot ?? null,
      });
    } catch {
      // Skip corrupt entries.
    }
  }
  rows.sort((a, b) => String(b.updatedAt || b.startedAt || '').localeCompare(String(a.updatedAt || a.startedAt || '')));
  return rows.slice(0, Math.min(40, Math.max(1, limit)));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function normalizeRequestedAgents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : typeof item?.agentId === 'string' ? item.agentId.trim() : '';
    if (!id || !AGENT_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * Resolves live ready members, execution engine (`clab` or built-in `standalone`),
 * and safe orchestration for an interactive multi-agent team room.
 */
export async function planTeamChatLaunch({
  wsConfig,
  requestedEngine = 'auto',
  requestedAgents = [],
  requestedMode = 'discussion',
  requestedPermission = 'default',
  projectRoot,
  checkGit = hasWorktreeBase,
  discoverLocal = discoverLocalAcpAgents,
}) {
  const mode = TEAM_CHAT_MODES.includes(requestedMode) ? requestedMode : 'discussion';
  const permission = normalizePermissionMode(requestedPermission, 'default');
  const wantEngine = ['auto', 'standalone', 'clab'].includes(requestedEngine) ? requestedEngine : 'auto';

  let engine = wantEngine === 'standalone' ? 'standalone' : 'clab';
  let roster = null;
  const notes = [];

  if (engine === 'clab') {
    if (wsConfig?.workspaceUrl) {
      try {
        roster = await fetchWorkspaceAgents(wsConfig);
      } catch (err) {
        if (wantEngine === 'clab') throw err;
        engine = 'standalone';
        notes.push('本机 Clab Desktop 工作区不可达，已自动切换至 Rho 内置独立多智能体引擎（直连本地 ACP CLI）。');
      }
    } else if (wantEngine === 'clab') {
      throw new Error('已指定 engine="clab"，但未检测到运行中的 Clab Desktop 工作区服务；请启动 Clab Desktop 或改用 engine="standalone" / "auto"。');
    } else {
      engine = 'standalone';
      notes.push('未检测到运行中的 Clab Desktop，已自动使用 Rho 内置独立多智能体引擎（直连本地 ACP CLI，无需启动 Clab.exe）。');
    }
  }

  if (engine === 'standalone') {
    const local = await discoverLocal();
    roster = { agents: local.agents };
    if (wantEngine === 'standalone') {
      notes.push('已启用 Rho 原生多智能体执行引擎（直接调度本机 ACP CLI）。');
    }
  }

  const byId = new Map(roster.agents.map(a => [a.id, a]));
  const ready = roster.agents.filter(a => a.availability === 'ready');

  if (ready.length === 0) {
    throw new Error(
      engine === 'standalone'
        ? '内置独立多智能体引擎未发现本机可用的 ACP CLI（请确认已安装 Codex / Antigravity / DeepSeek Harness / Gemini CLI）。'
        : 'Clab 当前没有已就绪（ready）的 Agent 成员；请在 Clab Desktop 中登录至少 2 位成员，或改用 engine="standalone"。',
    );
  }

  const requested = normalizeRequestedAgents(requestedAgents);
  const pool = requested.length > 0 ? requested : ready.map(a => a.id).slice(0, 4);

  const skipped = [];
  let chosen = [];
  let effectivePermission = permission;

  const canUse = (agent, perm) => {
    if (!agent || agent.availability !== 'ready') return false;
    if (Array.isArray(agent.permissionModes) && agent.permissionModes.length > 0) {
      if (agent.permissionModes.includes(perm)) return true;
      if ((perm === 'autoReview' || perm === 'fullAccess') && agent.permissionModes.includes('acceptEdits')) return true;
      return false;
    }
    return true;
  };

  for (const id of pool) {
    const a = byId.get(id);
    if (canUse(a, effectivePermission)) chosen.push(id);
    else skipped.push({ id, name: a?.name || displayNameForAgent(id), avail: a?.availability || 'unknown' });
  }

  // If strict `plan` filtered out ready cross-vendor members (e.g. DeepSeek Harness
  // only enforces default/acceptEdits in Clab), keep them in the team under `default` + read-only guard
  // instead of collapsing the multi-agent team to a single member.
  if (effectivePermission === 'plan' && chosen.length < 2) {
    const fallbackReady = pool.filter(id => canUse(byId.get(id), 'default'));
    if (fallbackReady.length >= 2) {
      chosen = fallbackReady;
      effectivePermission = 'default';
      notes.push('部分成员不支持强制 plan 沙箱；已自动切换为 default 权限并附加只读沟通约束，确保多智能体团队正常互评（不自动写入文件）。');
    }
  }

  // If user requested unavailable agents (e.g. claude/gemini) and fewer than 2 remain, backfill with live ready members.
  if (chosen.length < 2 && ready.length >= 2) {
    const extras = ready.map(a => a.id).filter(id => !chosen.includes(id) && canUse(byId.get(id), effectivePermission));
    if (extras.length > 0) {
      const added = extras.slice(0, Math.max(0, 3 - chosen.length));
      chosen = [...chosen, ...added];
      if (skipped.length > 0) {
        notes.push(`已跳过未就绪成员（${skipped.map(s => `${s.name}:${s.avail}`).join('、')}），自动补入本机就绪成员：${added.map(id => byId.get(id)?.name || id).join('、')}。`);
      }
    }
  } else if (skipped.length > 0 && chosen.length >= 2) {
    notes.push(`已跳过未就绪成员：${skipped.map(s => `${s.name}（${s.avail}）`).join('、')}。`);
  }

  chosen = chosen.slice(0, 4);
  if (chosen.length < 2) {
    throw new Error(
      `多智能体相互沟通至少需要 2 位就绪的 Agent；当前仅检测到 ${chosen.length} 位可用（${chosen.map(id => byId.get(id)?.name || id).join('、') || '无'}）。`,
    );
  }

  // Non-git safety: discussion, debate & relay are naturally serial (no concurrent file writes).
  let orchestration = mode;
  const isGit = await checkGit(projectRoot);
  if (!isGit && PARALLEL_MODES.has(orchestration) && isWriteCapablePermission(effectivePermission)) {
    orchestration = 'relay';
    notes.push('当前目录未初始化 Git 提交且开启了可写权限，为避免并发写冲突已转为顺序接力（relay）。');
  }

  return {
    engine,
    members: chosen,
    memberDetails: chosen.map(id => {
      const a = byId.get(id);
      return {
        id,
        name: a?.name || displayNameForAgent(id),
        vendor: a?.vendor || resolveAgentVendor(id),
        defaultModel: a?.defaultModel ? formatModelLabel(a.defaultModel) : null,
      };
    }),
    orchestration,
    requestedMode: mode,
    permissionMode: effectivePermission,
    readOnlyGuard: permission === 'plan',
    isGit,
    notes,
  };
}

function buildTeamSummaryResponse(state, extra = {}) {
  const turns = Array.isArray(state?.turns) ? state.turns : [];
  const notes = Array.isArray(state?.notes) ? state.notes : [];
  const transcriptLines = [];
  if (notes.length > 0) {
    transcriptLines.push(...notes.map(n => `> **执行引擎**：${n}`));
    transcriptLines.push('');
  }
  for (const t of turns) {
    const phaseTag = t.phase ? ` · ${t.phase}` : '';
    const modelLabel = formatModelLabel(t.model);
    const label = `${t.displayName || displayNameForAgent(t.agentId)}${modelLabel ? ` · \`${modelLabel}\`` : ''}${t.round ? `（第 ${t.round} 轮${phaseTag}）` : phaseTag}`;
    transcriptLines.push(`### ${label} [${t.status || 'done'}]`);
    transcriptLines.push('');
    transcriptLines.push(t.text || t.error || '（进行中…）');
    transcriptLines.push('');
  }
  return {
    teamRunId: state.teamRunId,
    engine: state.engine ?? 'clab',
    sessionId: state.sessionId ?? null,
    roundId: state.roundId ?? null,
    guidanceAvailable: Boolean(state.guidanceAvailable && state.status === 'running'),
    stage: state.stage ?? null,
    progress: Array.isArray(state.progress) ? state.progress : [],
    title: state.title ?? '',
    orchestration: state.orchestration,
    requestedMode: state.requestedMode ?? state.orchestration,
    permissionMode: state.permissionMode ?? 'default',
    members: state.members ?? [],
    memberDetails: state.memberDetails ?? [],
    status: state.status ?? 'running',
    runnerAlive: state.status === 'running' ? isPidAlive(state.runnerPid) : false,
    activeRunIds: state.activeRunIds ?? [],
    startedAt: state.startedAt ?? null,
    updatedAt: state.updatedAt ?? null,
    endedAt: state.endedAt ?? null,
    notes,
    turns,
    transcript: transcriptLines.join('\n').trim(),
    ...(state.error ? { error: state.error } : {}),
    ...extra,
  };
}

/**
 * Starts a new interactive Clab multi-agent team discussion OR sends a follow-up
 * message into an existing team `sessionId`.
 */
export async function startOrSendTeamChat(input, context) {
  const prompt = String(input?.prompt ?? '').trim();
  if (!prompt) throw new Error('team-chat(start/send) 必须提供讨论问题 prompt。');

  const projectRoot = path.resolve(context?.projectRoot || process.cwd());
  const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
  const displayCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath(), input?.profile);
  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile }).catch(() => null);

  let existingSessionId = typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
  let inheritedMembers = [];
  let inheritedMode = null;
  let inheritedEngine = null;
  if (!existingSessionId && typeof input?.teamRunId === 'string' && input.teamRunId.trim()) {
    const prev = await readRunState(input.teamRunId.trim());
    if (prev?.sessionId) {
      existingSessionId = prev.sessionId;
      inheritedMembers = prev.members ?? [];
      inheritedMode = prev.orchestration ?? null;
      inheritedEngine = prev.engine ?? null;
    }
  }
  if (!inheritedEngine && existingSessionId?.startsWith('rho-team-')) {
    inheritedEngine = 'standalone';
  }

  const requestedEngine = input?.engine || inheritedEngine || displayCfg.executionEngine || 'auto';
  const plan = await planTeamChatLaunch({
    wsConfig,
    requestedEngine,
    requestedAgents: Array.isArray(input?.agents) && input.agents.length > 0 ? input.agents : inheritedMembers,
    requestedMode: input?.mode || inheritedMode || 'discussion',
    requestedPermission: input?.permission || displayCfg.defaultPermission || 'default',
    projectRoot,
  });

  const teamRunId = `team-${plan.orchestration}-${randomUUID().slice(0, 8)}`;
  const title = (typeof input?.title === 'string' && input.title.trim())
    || `[Rho Team:${plan.orchestration}] ${prompt.slice(0, 48)}`;
  const effort = normalizeEffortLevel(input?.reasoningEffort || displayCfg.defaultEffort || 'auto', 'auto');
  const effectiveEffort = effort === 'auto'
    ? undefined
    : (plan.engine === 'clab' && ['max', 'ultra', 'persistent'].includes(effort) && plan.members.includes('codex'))
      ? 'high'
      : effort;
  const maxTurns = Number.isInteger(Number(input?.maxTurns)) && Number(input?.maxTurns) >= 1
    ? Math.min(20, Math.floor(Number(input.maxTurns)))
    : undefined;

  const messageText = plan.readOnlyGuard
    ? `【只读多智能体讨论】请各位成员聚焦分析、互评与结论收敛，不要修改或写入项目文件。\n\n${prompt}`
    : prompt;

  const effectiveLang = ['auto', 'zh', 'en'].includes(input?.answerLanguage)
    ? input.answerLanguage
    : (displayCfg.answerLanguage || 'auto');
  const effectiveAutoVerify = typeof input?.autoVerify === 'boolean'
    ? input.autoVerify
    : Boolean(displayCfg.autoVerify || plan.permissionMode === 'autoReview');
  const effectiveContinuousMode = normalizeContinuousMode(
    input?.continuousMode || displayCfg.defaultContinuousMode || 'off',
    { reasoningEffort: effort, permissionMode: plan.permissionMode },
  );

  const stateFile = teamRunStatePath(teamRunId);
  const initialState = {
    teamRunId,
    engine: plan.engine,
    sessionId: existingSessionId,
    roundId: null,
    guidanceAvailable: false,
    stage: 'starting',
    progress: [],
    title: title.slice(0, 120),
    projectRoot,
    workspaceUrl: plan.engine === 'clab' ? (wsConfig?.workspaceUrl ?? null) : null,
    clabDataDir: wsConfig?.clabDataDir ?? null,
    orchestration: plan.orchestration,
    requestedMode: plan.requestedMode,
    permissionMode: plan.permissionMode,
    readOnlyGuard: plan.readOnlyGuard,
    reasoningEffort: effort,
    continuousMode: effectiveContinuousMode,
    answerLanguage: effectiveLang,
    autoVerify: effectiveAutoVerify,
    members: plan.members,
    memberDetails: plan.memberDetails,
    requestBody: {
      ...(existingSessionId ? { sessionId: existingSessionId } : {}),
      message: messageText,
      title: title.slice(0, 120),
      agentIds: plan.members,
      orchestration: plan.orchestration,
      cwd: projectRoot,
      permissionMode: plan.engine === 'clab' && (plan.permissionMode === 'autoReview' || plan.permissionMode === 'fullAccess')
        ? 'acceptEdits'
        : plan.permissionMode,
      answerLanguage: effectiveLang,
      autoVerify: effectiveAutoVerify,
      continuousMode: effectiveContinuousMode,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
    },
    status: 'starting',
    runnerPid: null,
    activeRunIds: [],
    notes: [...plan.notes],
    turns: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    endedAt: null,
    error: null,
  };

  await atomicWriteJson(stateFile, initialState);
  void pruneOldRuns();

  const child = spawn(process.execPath, [RUNNER_SCRIPT, stateFile], {
    cwd: projectRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env },
  });
  child.unref();

  const waitMs = Math.min(15000, Math.max(2000, Math.floor(Number(input?.waitMs) || 8000)));
  const deadline = Date.now() + waitMs;
  let latest = initialState;

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const current = await readRunState(teamRunId);
    if (current) {
      latest = current;
      if (['completed', 'failed', 'stopped'].includes(current.status)) break;
      if (current.sessionId && (current.turns.length > 0 || current.notes.length > plan.notes.length)) {
        // Wait briefly for initial frame settlement if already underway, then return promptly
        if (Date.now() - Date.parse(initialState.startedAt) >= Math.min(waitMs, 4000)) break;
      }
    }
  }

  let blackboard = null;
  if (latest.sessionId) {
    if (plan.engine === 'standalone') {
      const localSess = await readStandaloneSession(latest.sessionId).catch(() => null);
      blackboard = localSess?.blackboard ?? null;
    } else if (wsConfig?.workspaceUrl) {
      const bb = await fetchWorkspaceBlackboard(wsConfig, latest.sessionId, false).catch(() => null);
      blackboard = bb?.state ?? null;
    }
  }

  const engineTag = 'Rho 多智能体执行引擎';
  return buildTeamSummaryResponse(latest, {
    ...(blackboard ? { blackboard } : {}),
    note: latest.status === 'completed'
      ? `${engineTag}（${plan.members.join(' + ')}，模式：${plan.orchestration}）已完成本轮相互沟通。可携带 sessionId="${latest.sessionId}" 发送追问或 @成员名 定向回复。`
      : `${engineTag}（${plan.members.join(' + ')}，模式：${plan.orchestration}）已在后台持续互评运行（sessionId="${latest.sessionId || 'initializing'}"）。请使用 team-chat(action="poll", teamRunId="${teamRunId}") 轮询最新发言，不要重复启动。`,
  });
}

/**
 * Polls a running or completed interactive multi-agent team discussion.
 * Combines live detached-runner state with Clab Desktop's persisted session & blackboard.
 */
export async function pollTeamChat(input) {
  const teamRunId = typeof input?.teamRunId === 'string' && input.teamRunId.trim() ? input.teamRunId.trim() : null;
  const sessionIdArg = typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
  if (!teamRunId && !sessionIdArg) {
    throw new Error('team-chat(action="poll") 需要提供 teamRunId 或 sessionId。');
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  const waitMs = Math.min(15000, Math.max(500, Math.floor(Number(input?.waitMs) || 6000)));

  if (teamRunId) {
    let latest = await readRunState(teamRunId);
    if (!latest) throw new Error(`未找到多智能体团队运行记录：${teamRunId}`);

    const prevCount = (latest.turns?.length ?? 0) + (latest.notes?.length ?? 0);
    const prevChars = (latest.turns ?? []).reduce((n, t) => n + (t.text?.length || 0), 0);
    const deadline = Date.now() + waitMs;

    while (['starting', 'running'].includes(latest.status) && Date.now() < deadline) {
      if (latest.runnerPid && !isPidAlive(latest.runnerPid)) {
        // Runner exited without finalizing — check one more time on disk then mark cleanly.
        const check = await readRunState(teamRunId);
        if (check) latest = check;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 450));
      const next = await readRunState(teamRunId);
      if (!next) break;
      latest = next;
      if (['completed', 'failed', 'stopped'].includes(latest.status)) break;
      const nowCount = (latest.turns?.length ?? 0) + (latest.notes?.length ?? 0);
      const nowChars = (latest.turns ?? []).reduce((n, t) => n + (t.text?.length || 0), 0);
      if (nowCount > prevCount || nowChars - prevChars >= 400) break;
    }

    let blackboard = null;
    let sessionMessages = null;
    let timeline = null;
    let highlights = null;
    let recovery = null;
    let checkpoints = null;
    const sid = latest.sessionId || sessionIdArg;
    if (sid) {
      if (latest.engine === 'standalone' || sid.startsWith('rho-team-')) {
        const [localSess, cps] = await Promise.all([
          readStandaloneSession(sid).catch(() => null),
          listCheckpointsForSession(sid).catch(() => []),
        ]);
        if (localSess) {
          blackboard = localSess.blackboard ?? null;
          sessionMessages = localSess.messages ?? null;
          timeline = { events: localSess.timeline ?? [] };
          highlights = localSess.highlights ?? null;
          recovery = localSess.recovery && !localSess.recovery.resolved ? localSess.recovery : null;
          checkpoints = cps;
        }
      } else if (wsConfig?.workspaceUrl) {
        const [detail, extra] = await Promise.all([
          fetchWorkspaceSessionDetail(wsConfig, sid, { limit: 24 }).catch(() => null),
          fetchWorkspaceTimeline(wsConfig, sid).catch(() => null),
        ]);
        if (detail) {
          blackboard = detail.blackboard ?? null;
          sessionMessages = detail.messages ?? null;
        }
        if (extra) {
          timeline = extra.timeline ?? null;
          highlights = extra.highlights ?? null;
          recovery = extra.recovery ?? null;
          checkpoints = extra.checkpoints ?? null;
        }
      }
    }

    return buildTeamSummaryResponse(latest, {
      ...(blackboard ? { blackboard } : {}),
      ...(sessionMessages ? { sessionMessages } : {}),
      ...(timeline ? { timeline } : {}),
      ...(highlights ? { highlights } : {}),
      ...(recovery ? { recovery } : {}),
      ...(checkpoints ? { checkpoints } : {}),
    });
  }

  // Session-only inspection when caller passes a sessionId directly.
  if (sessionIdArg.startsWith('rho-team-') || !wsConfig?.workspaceUrl) {
    const localSess = await readStandaloneSession(sessionIdArg).catch(() => null);
    if (localSess) {
      return {
        teamRunId: null,
        engine: 'standalone',
        sessionId: sessionIdArg,
        title: localSess.title ?? '',
        orchestration: localSess.orchestration ?? 'discussion',
        status: 'completed',
        session: localSess,
        messages: localSess.messages ?? [],
        timeline: { events: localSess.timeline ?? [] },
        ...(localSess.highlights ? { highlights: localSess.highlights } : {}),
        ...(localSess.blackboard ? { blackboard: localSess.blackboard } : {}),
      };
    }
  }
  if (!wsConfig?.workspaceUrl) {
    throw new Error('缺少本机 Clab 工作区连接，无法查询该 sessionId。');
  }
  const detail = await fetchWorkspaceSessionDetail(wsConfig, sessionIdArg, { limit: 24 });
  return {
    teamRunId: null,
    sessionId: sessionIdArg,
    title: detail.session?.title ?? '',
    orchestration: detail.session?.orchestration ?? 'group',
    status: 'completed',
    session: detail.session,
    messages: detail.messages,
    ...(detail.blackboard ? { blackboard: detail.blackboard } : {}),
  };
}

/**
 * Stops an active interactive team discussion cleanly on Clab Desktop + terminates the detached runner.
 */
export async function stopTeamChat(input) {
  const teamRunId = typeof input?.teamRunId === 'string' && input.teamRunId.trim() ? input.teamRunId.trim() : null;
  if (!teamRunId) throw new Error('team-chat(action="stop") 需要提供 teamRunId。');
  const state = await readRunState(teamRunId);
  if (!state) throw new Error(`未找到多智能体团队运行记录：${teamRunId}`);

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  const stoppedRuns = [];
  if (wsConfig?.workspaceUrl && Array.isArray(state.activeRunIds)) {
    const headers = { Accept: 'application/json' };
    if (wsConfig.workspaceToken) headers['x-clab-token'] = wsConfig.workspaceToken;
    for (const runId of state.activeRunIds) {
      try {
        const r = await fetch(`${wsConfig.workspaceUrl}/api/runs/${encodeURIComponent(runId)}/stop`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(3000),
        });
        if (r.ok) stoppedRuns.push(runId);
      } catch {
        // Best-effort stop.
      }
    }
  }

  if (state.runnerPid && isPidAlive(state.runnerPid)) {
    try {
      if (process.platform === 'win32') {
        const taskkillExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        spawn(taskkillExe, ['/PID', String(state.runnerPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
      } else {
        process.kill(state.runnerPid, 'SIGTERM');
      }
    } catch {}
  }

  const next = {
    ...state,
    status: 'stopped',
    activeRunIds: [],
    endedAt: state.endedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(teamRunStatePath(teamRunId), next).catch(() => {});
  return {
    teamRunId,
    sessionId: next.sessionId ?? null,
    stopped: true,
    stoppedRuns,
  };
}

/**
 * Steers an active Clab 0.2.4.1 group chat mid-flight (`POST /api/group-chat/adjust`)
 * without stopping or restarting the team run.
 */
export async function steerTeamChat(input) {
  const text = String(input?.prompt ?? input?.text ?? '').trim();
  const taskId = typeof input?.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null;
  const adjustAction = taskId && !text ? 'stop' : 'steer';
  if (adjustAction === 'steer' && (!text || text.length > 1500)) {
    throw new Error('team-chat(action="steer") 需要提供 1–1500 字的运行中引导内容 prompt（或指定要单独停止的子任务 taskId）。');
  }

  let sessionId = typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
  let roundId = typeof input?.roundId === 'string' && input.roundId.trim() ? input.roundId.trim() : null;
  const teamRunId = typeof input?.teamRunId === 'string' && input.teamRunId.trim() ? input.teamRunId.trim() : null;

  let engine = null;
  if (teamRunId) {
    const state = await readRunState(teamRunId);
    if (state) {
      if (!sessionId) sessionId = state.sessionId ?? null;
      if (!roundId) roundId = state.roundId ?? null;
      engine = state.engine ?? null;
    }
  }
  if (engine === 'standalone' && teamRunId) {
    if (adjustAction !== 'steer') {
      throw new Error('内置独立引擎暂不支持单独停止单个子任务；请使用 action="stop" 停止整轮团队。');
    }
    const res = await appendSteerDirective(teamRunId, text);
    return {
      teamRunId,
      engine: 'standalone',
      sessionId,
      roundId,
      action: 'steer',
      accepted: true,
      result: res,
    };
  }
  if (!sessionId || !roundId) {
    throw new Error('当前团队缺少 sessionId 或 roundId（可能已结束或尚未进入可引导阶段）；请先 poll 确认 guidanceAvailable 后再 steer。');
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  if (!wsConfig?.workspaceUrl) {
    throw new Error('team-chat(action="steer") 需要连接本机 Clab Desktop 工作区服务。');
  }

  const res = await adjustWorkspaceGroupChat(wsConfig, {
    sessionId,
    roundId,
    action: adjustAction,
    ...(adjustAction === 'steer' ? { text } : { taskId }),
  });

  return {
    teamRunId,
    sessionId,
    roundId,
    action: adjustAction,
    accepted: true,
    result: res,
  };
}

/**
 * Inspects Clab 0.2.4.1 interrupted-team recovery state (`GET /api/group-chat/recovery`)
 * and optionally launches a detached recovery resume when `ticket` + `confirm: true` are supplied.
 */
export async function recoverTeamChat(input, context) {
  let sessionId = typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
  const teamRunId = typeof input?.teamRunId === 'string' && input.teamRunId.trim() ? input.teamRunId.trim() : null;
  let prevState = null;
  if (teamRunId) {
    prevState = await readRunState(teamRunId);
    if (!sessionId && prevState?.sessionId) sessionId = prevState.sessionId;
  }
  if (!sessionId) {
    throw new Error('team-chat(action="recovery") 需要提供 sessionId 或 teamRunId。');
  }

  const wsConfig = await loadOptionalWorkspaceConfig({ profile: input?.profile });
  const isStandaloneRecovery = prevState?.engine === 'standalone'
    || sessionId.startsWith('rho-team-')
    || !wsConfig?.workspaceUrl;

  if (isStandaloneRecovery) {
    const [localSess, checkpoints] = await Promise.all([
      readStandaloneSession(sessionId).catch(() => null),
      listCheckpointsForSession(sessionId).catch(() => []),
    ]);
    if (!localSess) {
      throw new Error(`未找到可恢复的本地独立团队会话：${sessionId}`);
    }
    const localRec = localSess.recovery && !localSess.recovery.resolved
      ? localSess.recovery
      : (prevState && ['stopped', 'failed', 'error'].includes(prevState.status)
        ? {
            ticket: `rec-${sessionId.slice(-8)}`,
            mode: prevState.orchestration || localSess.orchestration || 'discussion',
            prompt: prevState.requestBody?.message || '',
            completedTurns: prevState.turns?.length || 0,
            resolved: false,
          }
        : null);
    if (input?.confirm !== true) {
      return {
        teamRunId,
        engine: 'standalone',
        sessionId,
        recoverable: Boolean(localRec),
        recovery: localRec,
        checkpoints,
      };
    }
    const resumePrompt = localRec?.prompt
      ? `【断点恢复续跑】承接上次中断前已完成的内容，继续推进并补全未完成部分与最终收敛：\n\n${localRec.prompt}`
      : '【断点恢复续跑】请承接前序发言与共享黑板，补全未完成结论并给出最终收敛。';
    return startOrSendTeamChat(
      {
        action: 'send',
        engine: 'standalone',
        sessionId,
        mode: localRec?.mode || localSess.orchestration || prevState?.orchestration || 'discussion',
        agents: localSess.members || prevState?.members || [],
        permissionMode: localSess.permissionMode || prevState?.permissionMode || 'default',
        prompt: resumePrompt,
        waitMs: input?.waitMs || 4000,
      },
      context,
    );
  }

  const recovery = await fetchWorkspaceGroupRecovery(wsConfig, sessionId).catch(() => null);
  const ticket = typeof input?.ticket === 'string' && input.ticket.trim()
    ? input.ticket.trim()
    : (typeof recovery?.ticket === 'string' ? recovery.ticket : null);

  if (input?.confirm !== true) {
    return {
      teamRunId,
      sessionId,
      recoverable: Boolean(recovery && !recovery.issue),
      recovery,
    };
  }
  if (!ticket) {
    throw new Error('该群聊当前没有可恢复的分工票据（ticket）；请先确认 recovery 状态。');
  }

  const projectRoot = path.resolve(context?.projectRoot || prevState?.projectRoot || process.cwd());
  const nextRunId = `team-recover-${randomUUID().slice(0, 8)}`;
  const stateFile = teamRunStatePath(nextRunId);
  const initialState = {
    teamRunId: nextRunId,
    sessionId,
    roundId: null,
    guidanceAvailable: false,
    stage: 'recovering',
    progress: [],
    title: prevState?.title ? `[恢复] ${prevState.title}` : `[Rho Team Recovery] ${sessionId.slice(0, 8)}`,
    projectRoot,
    workspaceUrl: wsConfig.workspaceUrl,
    clabDataDir: wsConfig.clabDataDir ?? null,
    orchestration: prevState?.orchestration || 'leader',
    requestedMode: prevState?.requestedMode || 'recovery',
    permissionMode: prevState?.permissionMode || 'default',
    readOnlyGuard: Boolean(prevState?.readOnlyGuard),
    members: prevState?.members || [],
    memberDetails: prevState?.memberDetails || [],
    requestBody: {
      sessionId,
      teamRecovery: { ticket, confirm: true },
    },
    status: 'starting',
    runnerPid: null,
    activeRunIds: [],
    notes: ['正在恢复上次中断的 Clab 多智能体分工轮次…'],
    turns: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    endedAt: null,
    error: null,
  };
  await atomicWriteJson(stateFile, initialState);
  void pruneOldRuns();

  const child = spawn(process.execPath, [RUNNER_SCRIPT, stateFile], {
    cwd: projectRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env },
  });
  child.unref();

  const waitMs = Math.min(12000, Math.max(1500, Math.floor(Number(input?.waitMs) || 4000)));
  const deadline = Date.now() + waitMs;
  let latest = initialState;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const cur = await readRunState(nextRunId);
    if (cur) {
      latest = cur;
      if (['completed', 'failed', 'stopped'].includes(cur.status)) break;
    }
  }
  return buildTeamSummaryResponse(latest, { recovery });
}
