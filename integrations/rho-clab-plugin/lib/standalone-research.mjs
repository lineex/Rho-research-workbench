/**
 * Native Standalone Autonomous Deep Research Engine (`deep-research`) for `lineex.clab` v3.0.
 *
 * Mirrors Clab 0.2.4.1's `research` skill (`research-plan` → parallel `research-search`
 * → independent `research-review` → targeted gap-fill → `research-report`) completely
 * locally via local ACP CLIs + local Knowledge Base + Memstore, with detached execution,
 * real `stop` cancellation, and checkpointed `resume` without re-running finished phases.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, configPath, pluginConfigDir, readRawConfigFile, sanitizeConfigForDisplay } from './config.mjs';
import { discoverLocalAcpAgents, runLocalAcpTurn } from './local-acp.mjs';
import { queryStandaloneKb } from './standalone-kb.mjs';
import { queryZoteroKnowledge, resolveZoteroMcpUrl } from './zotero-mcp.mjs';
import {
  addMemoryItems,
  recordRunMetric,
  saveRunCheckpoint,
} from './standalone-memstore.mjs';
import {
  readStandaloneSession,
  saveStandaloneSession,
} from './standalone-orchestrator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESEARCH_RUNNER_BIN = path.resolve(HERE, '..', 'bin', 'research-runner.mjs');

export function standaloneResearchDir(env = process.env, platform = process.platform) {
  return path.join(pluginConfigDir(env, platform), 'standalone-research');
}

export function standaloneResearchPath(sessionId, env = process.env, platform = process.platform) {
  const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 research sessionId。');
  return path.join(standaloneResearchDir(env, platform), `${safe}.json`);
}

export function isStandaloneResearchId(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith('rho-res-');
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

export async function readStandaloneResearch(sessionId, env = process.env) {
  try {
    const raw = await fs.readFile(standaloneResearchPath(sessionId, env), 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeStandaloneResearch(state, env = process.env) {
  state.updatedAt = new Date().toISOString();
  await atomicWriteJson(standaloneResearchPath(state.sessionId, env), state);
  return state;
}

function spawnDetachedResearchRunner(sessionId, env = process.env) {
  const child = spawn(process.execPath, [RESEARCH_RUNNER_BIN, sessionId], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env },
  });
  child.unref();
  return child.pid || null;
}

function parseResearchPlan(text, agents) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed?.assignments) && parsed.assignments.length > 0) {
        return {
          strategy: String(parsed.strategy || '').trim(),
          assignments: parsed.assignments
            .filter(a => a && typeof a.question === 'string' && a.question.trim())
            .slice(0, Math.max(2, agents.length))
            .map((a, i) => ({
              id: `asg-${i + 1}`,
              agentId: agents.some(x => x.id === a.agentId) ? a.agentId : agents[i % agents.length].id,
              angle: String(a.angle || `取证视角 ${i + 1}`),
              question: String(a.question).trim(),
              expectedEvidence: String(a.expectedEvidence || '原始材料出处、数据口径与可复核定位'),
            })),
        };
      }
    } catch {}
  }
  const defaultAngles = [
    { angle: '原始材料与核心事实核对', expectedEvidence: '明确出处、数据/定义与定位信息' },
    { angle: '反例、边界条件与方法学质疑', expectedEvidence: '反例证据、前提假设缺口与替代解释' },
    { angle: '跨来源综合与实操落地评估', expectedEvidence: '不同来源的一致性比较与关键不确定项' },
  ];
  return {
    strategy: '多视角并行取证后独立审阅与综合报告。',
    assignments: agents.map((a, i) => ({
      id: `asg-${i + 1}`,
      agentId: a.id,
      angle: defaultAngles[i % defaultAngles.length].angle,
      question: `围绕研究问题从「${defaultAngles[i % defaultAngles.length].angle}」方向独立取证并列出出处与证据缺口。`,
      expectedEvidence: defaultAngles[i % defaultAngles.length].expectedEvidence,
    })),
  };
}

export async function startStandaloneDeepResearch({
  prompt,
  title = '',
  sessionId = null,
  projectRoot = process.cwd(),
  agents = [],
  env = process.env,
}) {
  const local = await discoverLocalAcpAgents({ env });
  if (!local.agents.length) {
    throw new Error('本机未发现可用的 ACP Agent，无法启动独立深度研究。');
  }
  const reqSet = new Set((agents || []).filter(Boolean));
  let selected = reqSet.size > 0
    ? local.agents.filter(a => reqSet.has(a.id))
    : local.agents.slice(0, 3);
  if (!selected.length) selected = local.agents.slice(0, 3);

  const effectiveId = sessionId && isStandaloneResearchId(sessionId)
    ? sessionId
    : `rho-res-${randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const root = path.resolve(projectRoot || process.cwd());

  const state = {
    sessionId: effectiveId,
    engine: 'standalone',
    orchestration: 'research',
    permissionMode: 'plan',
    title: (title || `[Deep Research] ${String(prompt).slice(0, 56)}`).slice(0, 120),
    prompt: String(prompt).trim(),
    cwd: root,
    members: selected.map(a => a.id),
    status: 'running',
    currentPhase: 'research-plan',
    completedPhases: [],
    kbHits: [],
    plan: null,
    assignments: [],
    evidenceLedger: [],
    review: null,
    report: '',
    error: null,
    stopRequested: false,
    runnerPid: null,
    createdAt: now,
    updatedAt: now,
  };

  await writeStandaloneResearch(state, env);

  // Also create/sync a linked standalone session so `sessions`, `session`, `blackboard` work seamlessly!
  const session = (await readStandaloneSession(effectiveId, env)) || {
    id: effectiveId,
    title: state.title,
    kind: 'group',
    engine: 'standalone',
    orchestration: 'research',
    members: state.members,
    cwd: root,
    permissionMode: 'plan',
    messages: [{ id: `u-${randomUUID().slice(0, 6)}`, role: 'user', content: state.prompt, created_at: now }],
    timeline: [],
    blackboard: { version: 1, decisions: [], questions: [], notes: [], resolved: false },
    createdAt: now,
    updatedAt: now,
  };
  await saveStandaloneSession(session, env);

  const runnerPid = spawnDetachedResearchRunner(effectiveId, env);
  state.runnerPid = runnerPid;
  await writeStandaloneResearch(state, env);

  return {
    action: 'start',
    engine: 'standalone',
    sessionId: effectiveId,
    status: 'running',
    currentPhase: 'research-plan',
    orchestration: 'research',
    permissionMode: 'plan',
    members: state.members,
    note: `已启动 Rho 内置自主深度研究（4 阶段：规划 → 并行取证 → 独立审阅 → 综合报告，无需 Clab.exe）。请通过 workspace-inspect(kind="research", sessionId="${effectiveId}") 查看实时进度。`,
  };
}

export async function getStandaloneResearchStatus(sessionId, env = process.env) {
  const state = await readStandaloneResearch(sessionId, env);
  if (!state) throw new Error(`未找到本地深度研究会话：${sessionId}`);
  if (state.status === 'running' && state.runnerPid && !isPidAlive(state.runnerPid)) {
    const fresh = await readStandaloneResearch(sessionId, env);
    if (fresh && fresh.status !== 'running') return fresh;
    state.status = state.stopRequested ? 'stopped' : 'error';
    state.error = state.error || (state.stopRequested ? null : '后台研究进程意外退出，可通过 deep-research(action="resume") 从断点续跑。');
    await writeStandaloneResearch(state, env).catch(() => {});
  }
  return {
    ...state,
    canResume: state.status === 'stopped' || state.status === 'error',
  };
}

export async function stopStandaloneDeepResearch(sessionId, env = process.env) {
  const state = await readStandaloneResearch(sessionId, env);
  if (!state) throw new Error(`未找到本地深度研究会话：${sessionId}`);
  state.stopRequested = true;
  if (state.status === 'running') {
    state.status = 'stopped';
  }
  await writeStandaloneResearch(state, env);
  if (state.runnerPid) killPidTree(state.runnerPid);
  return {
    action: 'stop',
    engine: 'standalone',
    sessionId,
    status: state.status,
    currentPhase: state.currentPhase,
    completedPhases: state.completedPhases,
    evidenceCount: state.evidenceLedger.length,
    canResume: true,
  };
}

export async function resumeStandaloneDeepResearch(sessionId, env = process.env) {
  const state = await readStandaloneResearch(sessionId, env);
  if (!state) throw new Error(`未找到本地深度研究会话：${sessionId}`);
  if (state.status === 'completed') {
    return { action: 'resume', engine: 'standalone', sessionId, status: 'completed', note: '该深度研究已完成最终报告。' };
  }
  state.stopRequested = false;
  state.status = 'running';
  state.error = null;
  const runnerPid = spawnDetachedResearchRunner(sessionId, env);
  state.runnerPid = runnerPid;
  await writeStandaloneResearch(state, env);
  return {
    action: 'resume',
    engine: 'standalone',
    sessionId,
    status: 'running',
    resumingFromPhase: state.currentPhase,
    completedPhases: state.completedPhases,
  };
}

/**
 * Core 4-phase autonomous research pipeline executed by `bin/research-runner.mjs`
 * (and directly callable in tests with a mock `runTurnFn`).
 */
export async function executeStandaloneResearchPipeline(sessionId, { env = process.env, runTurnFn = runLocalAcpTurn, agentsOverride = null } = {}) {
  const state = await readStandaloneResearch(sessionId, env);
  if (!state) throw new Error(`Research session not found: ${sessionId}`);

  const localAgents = agentsOverride || (await discoverLocalAcpAgents({ env })).agents;
  const agents = state.members
    .map(id => localAgents.find(a => a.id === id))
    .filter(Boolean);
  if (!agents.length) {
    state.status = 'error';
    state.error = '未找到可用的本机 ACP Agent';
    await writeStandaloneResearch(state, env);
    return state;
  }

  const session = (await readStandaloneSession(sessionId, env)) || {
    id: sessionId,
    title: state.title,
    kind: 'group',
    engine: 'standalone',
    orchestration: 'research',
    members: agents.map(a => a.id),
    cwd: state.cwd,
    permissionMode: 'plan',
    messages: [{ id: `u-${randomUUID().slice(0, 6)}`, role: 'user', content: state.prompt, created_at: state.createdAt }],
    timeline: [],
    blackboard: { version: 1, decisions: [], questions: [], notes: [], resolved: false },
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };

  const checkStopped = async () => {
    const fresh = await readStandaloneResearch(sessionId, env);
    return Boolean(fresh?.stopRequested);
  };

  const runStep = async (agent, phase, stepPrompt) => {
    const t0 = Date.now();
    const res = await runTurnFn({
      agent,
      cwd: state.cwd,
      prompt: `【只读研究约束】严禁修改、新建或删除任何文件；区分已核实来源与推断，不足处明确标“待核实”。\n\n${stepPrompt}`,
      permissionMode: 'plan',
      timeoutMs: 180_000,
      env,
    });
    session.messages.push({
      id: `m-${phase}-${randomUUID().slice(0, 6)}`,
      role: 'assistant',
      author_agent_id: agent.id,
      model: res.model || agent.defaultModel || null,
      phase,
      content: res.text || '',
      created_at: new Date().toISOString(),
    });
    session.timeline.push({
      id: `ev-${randomUUID().slice(0, 6)}`,
      kind: phase,
      from: agent.id,
      to: 'research',
      durationMs: res.durationMs || (Date.now() - t0),
      at: new Date().toISOString(),
    });
    await saveStandaloneSession(session, env);
    await recordRunMetric({
      agentId: agent.id,
      model: res.model || agent.defaultModel || null,
      mode: 'research',
      phase,
      status: 'ok',
      tokens: res.tokens || 0,
      cost: res.cost ?? null,
      durationMs: res.durationMs || (Date.now() - t0),
      cwd: state.cwd,
    }, env);
    return res;
  };

  const coordinator = agents[0];
  const reviewer = agents.length >= 2 ? agents[agents.length - 1] : coordinator;

  try {
    // PHASE 1: research-plan (+ local KB grounding!)
    if (!state.completedPhases.includes('research-plan')) {
      if (await checkStopped()) return state;
      state.currentPhase = 'research-plan';
      await writeStandaloneResearch(state, env);

      const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
      const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
      const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl, env);
      const [zKb, localKb] = await Promise.all([
        zUrl
          ? queryZoteroKnowledge({ url: zUrl, query: state.prompt, scope: 'paper', limit: 6, env }).catch(() => ({ hits: [] }))
          : Promise.resolve({ hits: [] }),
        queryStandaloneKb({ query: state.prompt, scope: 'all', limit: 6, projectRoot: state.cwd }, env).catch(() => ({ hits: [] })),
      ]);
      const combinedHits = [...(zKb.hits || []), ...(localKb.hits || [])].slice(0, 8);
      state.kbHits = combinedHits.map(h => ({ spanId: h.spanId, title: h.title, citation: h.citation, location: h.location, zoteroLink: h.zoteroLink || null, excerpt: h.text.slice(0, 260) }));

      const kbSection = state.kbHits.length
        ? `\n\n【Zotero MCP & 本地知识库初检命中（${state.kbHits.length} 条）】\n${state.kbHits.map((h, i) => `${i + 1}. [${h.spanId}] ${h.title} · ${h.citation} (${h.location}): ${h.excerpt}`).join('\n')}`
        : '\n\n（Zotero MCP 与本地知识库暂未命中直接文献，请基于项目文件与独立查证路径制定取证计划。）';

      const planPrompt = `你是自主深度研究的规划协调人（${coordinator.name}）。\n任务：根据研究问题、已有材料制定分工取证计划，成员列表：${agents.map(a => `${a.id}(${a.name})`).join('、')}。\n规则：分工仅用于带来独立证据、反例或不同方法的工作。\n请先简述策略，再给出 JSON 分工块：\n\`\`\`json\n{"strategy":"...","assignments":[{"agentId":"成员id","angle":"视角","question":"具体取证任务","expectedEvidence":"需记录的出处与定位"}]}\n\`\`\`\n\n【研究问题】\n${state.prompt}${kbSection}`;
      const planRes = await runStep(coordinator, 'research-plan', planPrompt);
      const parsed = parseResearchPlan(planRes.text, agents);
      state.plan = { raw: planRes.text, strategy: parsed.strategy };
      state.assignments = parsed.assignments;
      state.completedPhases.push('research-plan');
      await saveRunCheckpoint({ session, phase: 'research-plan', round: 1, label: 'Deep Research · 规划完成' }, env);
      await writeStandaloneResearch(state, env);
    }

    // PHASE 2: research-search (parallel cross-vendor evidence gathering)
    if (!state.completedPhases.includes('research-search')) {
      if (await checkStopped()) return state;
      state.currentPhase = 'research-search';
      await writeStandaloneResearch(state, env);

      const kbContext = state.kbHits.length
        ? `\n\n【可供核对的本地知识库片段】\n${state.kbHits.map(h => `- [${h.spanId}] ${h.title} (${h.location}): ${h.excerpt}`).join('\n')}`
        : '';

      const results = await Promise.all(
        (state.assignments || []).map(async asg => {
          const worker = agents.find(a => a.id === asg.agentId) || coordinator;
          const searchPrompt = `你是深度研究取证成员 ${worker.name}，负责视角「${asg.angle}」。\n任务：${asg.question}\n要求：核对原始材料，明确记录出处、定位信息（文件路径/spanId/PMID/DOI）和它能支持的结论，并显式列出仍缺的证据与反例。\n\n【总研究问题】\n${state.prompt}${kbContext}`;
          const res = await runStep(worker, 'research-search', searchPrompt);
          return {
            id: asg.id,
            agentId: worker.id,
            agentName: worker.name,
            angle: asg.angle,
            findings: res.text,
            at: new Date().toISOString(),
          };
        }),
      );
      state.evidenceLedger = results;
      state.completedPhases.push('research-search');
      await saveRunCheckpoint({ session, phase: 'research-search', round: 2, label: 'Deep Research · 并行取证完成' }, env);
      await writeStandaloneResearch(state, env);
    }

    // PHASE 3: research-review (independent evidence audit + optional targeted gap fill)
    if (!state.completedPhases.includes('research-review')) {
      if (await checkStopped()) return state;
      state.currentPhase = 'research-review';
      await writeStandaloneResearch(state, env);

      const ledgerText = (state.evidenceLedger || [])
        .map(e => `### ${e.agentName} · ${e.angle}\n${e.findings}`)
        .join('\n\n');
      const reviewPrompt = `你是自主深度研究的独立审阅者（${reviewer.name}）。\n请审阅下方取证记录：区分来源数量与独立样本，指出能改变结论的决定性证据缺口或反例，判断是否需要补充一轮定向取证。\n请在末尾附上 JSON：{"decision":"deliver|gap_fill","gapQuestion":"若需补查写清唯一最关键缺口","keyRisks":["..."]}\n\n【总研究问题】\n${state.prompt}\n\n【取证台账】\n${ledgerText}`;
      const revRes = await runStep(reviewer, 'research-review', reviewPrompt);
      state.review = { agentId: reviewer.id, text: revRes.text };

      // Optional targeted gap-fill if reviewer explicitly requests it
      const gapMatch = revRes.text.match(/\{[\s\S]*?"decision"\s*:\s*"gap_fill"[\s\S]*?\}/);
      if (gapMatch && !(await checkStopped())) {
        let gapQ = '针对审阅指出的最关键证据缺口执行一次定向核查。';
        try {
          const parsedGap = JSON.parse(gapMatch[0]);
          if (parsedGap.gapQuestion) gapQ = String(parsedGap.gapQuestion);
        } catch {}
        const filler = agents.find(a => a.id !== reviewer.id) || coordinator;
        const fillRes = await runStep(
          filler,
          'research-search',
          `独立审阅指出了以下关键缺口，请执行一次定向补查，仅补充可核实的新证据或明确标注当前材料无法证实：\n\n【补查问题】\n${gapQ}\n\n【总研究问题】\n${state.prompt}`,
        );
        state.evidenceLedger.push({
          id: `gap-${randomUUID().slice(0, 6)}`,
          agentId: filler.id,
          agentName: filler.name,
          angle: '定向缺口补查',
          findings: fillRes.text,
          at: new Date().toISOString(),
        });
      }

      state.completedPhases.push('research-review');
      await saveRunCheckpoint({ session, phase: 'research-review', round: 3, label: 'Deep Research · 独立审阅完成' }, env);
      await writeStandaloneResearch(state, env);
    }

    // PHASE 4: research-report (cited final synthesis + blackboard + memstore)
    if (!state.completedPhases.includes('research-report')) {
      if (await checkStopped()) return state;
      state.currentPhase = 'research-report';
      await writeStandaloneResearch(state, env);

      const ledgerText = (state.evidenceLedger || [])
        .map(e => `### ${e.agentName} · ${e.angle}\n${e.findings}`)
        .join('\n\n');
      const reportPrompt = `你是最终研究报告执笔人（${coordinator.name}）。\n请将关键论断与支持它们的来源（spanId/文件/PMID/DOI/取证成员）逐一对应起来，输出结构化研究报告：\n1. **核心结论与证据强度**\n2. **证据对照与来源追溯**\n3. **反例、证据局限与未决问题**（证据不足处明确标“待核实”）\n4. **可执行建议与下一步验证**\n\n【研究问题】\n${state.prompt}\n\n【取证台账】\n${ledgerText}\n\n【独立审阅意见】\n${state.review?.text || '（无）'}`;
      const repRes = await runStep(coordinator, 'research-report', reportPrompt);
      state.report = repRes.text;
      state.completedPhases.push('research-report');
      state.status = 'completed';
      state.currentPhase = 'completed';

      // Update blackboard & persist distilled finding into standalone memstore
      session.blackboard.version = (session.blackboard.version || 1) + 1;
      session.blackboard.decisions = [
        ...(session.blackboard.decisions || []).slice(-6),
        { text: state.report.slice(0, 700), by: coordinator.id, at: new Date().toISOString() },
      ];
      await saveStandaloneSession(session, env);
      await saveRunCheckpoint({ session, phase: 'research-report', round: 4, label: 'Deep Research · 最终报告完成' }, env);
      await addMemoryItems(
        [{
          type: 'fact',
          scope: 'project',
          text: `[Deep Research] ${state.prompt}\n\n${state.report.slice(0, 1200)}`,
          summary: `深度研究结论：${state.prompt.slice(0, 100)}`,
          cwd: state.cwd,
          sessionId,
          source: 'deep-research',
          tags: ['deep-research', ...state.members],
        }],
        env,
      ).catch(() => {});
      await writeStandaloneResearch(state, env);
    }
    return state;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.status = state.stopRequested ? 'stopped' : 'error';
    state.error = state.stopRequested ? null : msg;
    await writeStandaloneResearch(state, env);
    return state;
  }
}
