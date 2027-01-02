/**
 * Native Standalone Autonomous Deep Research Engine (`deep-research`) for Rho (`lineex.clab` v5.0).
 *
 * Features:
 * - 4-phase autonomous read-only pipeline (`research-plan` → parallel `research-search`
 *   → independent `research-review` + gap fill → `research-report`) + `depth: "quick"`
 *   cited direct-answer fast path when Zotero MCP / local KB already holds rich evidence
 * - Numbered Evidence Register (`[[S1]]..[[Sn]]`) + local verified Experiment DAG
 *   artifact citations (`[[A-<ID>]]`) with SHA-256 provenance
 * - Deterministic post-report citation integrity audit (`citationAudit`)
 * - Non-destructive errata & revision tracking (`reviseStandaloneDeepResearch`)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, configPath, pluginConfigDir, readRawConfigFile, sanitizeConfigForDisplay } from './config.mjs';
import { discoverLocalAcpAgents, runLocalAcpTurn } from './local-acp.mjs';
import { queryStandaloneKb } from './standalone-kb.mjs';
import { getExperimentStatus } from './standalone-experiment.mjs';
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

const CITATION_TOKEN_RE = /\[\[(S\d+|A-[a-z][a-z0-9_-]{0,39})\]\]/gi;

function contentSha256(str) {
  return createHash('sha256').update(String(str ?? '')).digest('hex').slice(0, 16);
}

/**
 * Builds a numbered citable evidence register combining Zotero MCP / local KB hits (`S1..Sn`)
 * and verified local experiment DAG outputs (`A-<ID>`).
 */
export function buildEvidenceRegister(kbHits = [], experimentArtifacts = []) {
  const sources = [];
  let sIdx = 0;
  for (const h of kbHits || []) {
    sIdx += 1;
    const id = `S${sIdx}`;
    sources.push({
      id,
      kind: h.spanId?.startsWith?.('zotero:') ? 'zotero' : 'kb',
      spanId: h.spanId || null,
      title: h.title || id,
      citation: h.citation || '',
      location: h.location || '',
      zoteroLink: h.zoteroLink || null,
      excerpt: String(h.excerpt || '').slice(0, 320),
      hash: contentSha256(`${h.spanId || ''}|${h.location || ''}|${h.excerpt || ''}`),
    });
  }
  for (const art of experimentArtifacts || []) {
    const id = art.citationId || `A-${String(art.id || 'OUT').toUpperCase()}`;
    sources.push({
      id,
      kind: 'experiment-artifact',
      artifactKind: art.kind || 'table',
      title: art.path || art.id,
      citation: `本地实验产物 · 步骤 ${art.stepId || 'unknown'} · SHA-256 ${String(art.version || '').slice(0, 12)}`,
      location: art.path || '',
      excerpt: String(art.excerpt || '').slice(0, 480),
      hash: String(art.version || '').slice(0, 16),
    });
  }
  return sources;
}

/**
 * Deterministically audits `[[S#]]` and `[[A-...]]` citation tokens in a generated report
 * against the session's evidence register.
 */
export function auditReportCitations(reportText, register = []) {
  const knownIds = new Set((register || []).map(r => String(r.id).toUpperCase()));
  const cited = [];
  const missing = [];
  const seenCited = new Set();
  const seenMissing = new Set();

  for (const m of String(reportText ?? '').matchAll(CITATION_TOKEN_RE)) {
    const id = m[1].toUpperCase();
    if (knownIds.has(id)) {
      if (!seenCited.has(id)) { seenCited.add(id); cited.push(id); }
    } else if (!seenMissing.has(id)) {
      seenMissing.add(id);
      missing.push(id);
    }
  }
  const uncited = [...knownIds].filter(id => !seenCited.has(id));
  return {
    registerSize: knownIds.size,
    citedCount: cited.length,
    citedIds: cited,
    missingIds: missing,
    uncitedIds: uncited,
    valid: missing.length === 0,
    coverageRatio: knownIds.size > 0 ? Number((cited.length / knownIds.size).toFixed(3)) : 0,
  };
}

export async function startStandaloneDeepResearch({
  prompt,
  title = '',
  sessionId = null,
  projectRoot = process.cwd(),
  agents = [],
  depth = 'deep',
  answerLanguage = 'auto',
  env = process.env,
}) {
  const local = await discoverLocalAcpAgents({ env });
  if (!local.agents.length) {
    throw new Error('本机未发现可用的 ACP Agent，无法启动自主深度研究。');
  }
  const reqSet = new Set((agents || []).filter(Boolean));
  let selected = reqSet.size > 0
    ? local.agents.filter(a => reqSet.has(a.id))
    : local.agents.slice(0, 3);
  if (!selected.length) selected = local.agents.slice(0, 3);

  const effectiveId = sessionId && isStandaloneResearchId(sessionId)
    ? sessionId
    : `rho-res-${randomUUID().slice(0, 10)}`;
  const effectiveDepth = depth === 'quick' ? 'quick' : 'deep';
  const now = new Date().toISOString();
  const root = path.resolve(projectRoot || process.cwd());

  const state = {
    sessionId: effectiveId,
    engine: 'standalone',
    orchestration: 'research',
    permissionMode: 'plan',
    depth: effectiveDepth,
    answerLanguage: ['auto', 'zh', 'en'].includes(answerLanguage) ? answerLanguage : 'auto',
    title: (title || `[Deep Research] ${String(prompt).slice(0, 56)}`).slice(0, 120),
    prompt: String(prompt).trim(),
    cwd: root,
    members: selected.map(a => a.id),
    status: 'running',
    currentPhase: 'research-plan',
    completedPhases: [],
    kbHits: [],
    evidenceRegister: [],
    experimentRunId: null,
    plan: null,
    assignments: [],
    evidenceLedger: [],
    review: null,
    report: '',
    citationAudit: null,
    revisions: [],
    fastPathUsed: false,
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
    depth: effectiveDepth,
    currentPhase: 'research-plan',
    orchestration: 'research',
    permissionMode: 'plan',
    members: state.members,
    note: effectiveDepth === 'quick'
      ? `已启动 Rho 原生快速引证研究（优先基于 Zotero MCP、本地知识库与已验证实验产物直接给出带引用简答）。请通过 workspace-inspect(kind="research", sessionId="${effectiveId}") 查看结果。`
      : `已启动 Rho 原生自主 4 阶段深度研究（规划并检索 Zotero MCP → 跨厂商并行取证 → 独立审阅与补查 → 引文综合报告与引用核查）。请通过 workspace-inspect(kind="research", sessionId="${effectiveId}") 查看实时进度。`,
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
      answerLanguage: state.answerLanguage || 'auto',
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
      ...(res.firstTextMs != null ? { firstTextMs: res.firstTextMs } : {}),
      ...(res.tokensPerSecond != null ? { tokensPerSecond: res.tokensPerSecond } : {}),
      created_at: new Date().toISOString(),
    });
    session.timeline.push({
      id: `ev-${randomUUID().slice(0, 6)}`,
      kind: phase,
      from: agent.id,
      to: 'research',
      durationMs: res.durationMs || (Date.now() - t0),
      firstTextMs: res.firstTextMs ?? null,
      tokensPerSecond: res.tokensPerSecond ?? null,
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
      firstTextMs: res.firstTextMs ?? null,
      tokensPerSecond: res.tokensPerSecond ?? null,
      recovered: Boolean(res.recovered),
      cwd: state.cwd,
    }, env);
    return res;
  };

  const coordinator = agents[0];
  const reviewer = agents.length >= 2 ? agents[agents.length - 1] : coordinator;

  try {
    // PHASE 1: research-plan (+ Zotero MCP + local KB + verified experiment DAG artifact grounding!)
    if (!state.completedPhases.includes('research-plan')) {
      if (await checkStopped()) return state;
      state.currentPhase = 'research-plan';
      await writeStandaloneResearch(state, env);

      const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
      const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
      const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl, env);
      const [zKb, localKb, expStatus] = await Promise.all([
        zUrl
          ? queryZoteroKnowledge({ url: zUrl, query: state.prompt, scope: 'paper', limit: 6, env }).catch(() => ({ hits: [] }))
          : Promise.resolve({ hits: [] }),
        queryStandaloneKb({ query: state.prompt, scope: 'all', limit: 6, projectRoot: state.cwd }, env).catch(() => ({ hits: [] })),
        getExperimentStatus(state.cwd, { env }).catch(() => null),
      ]);
      const combinedHits = [...(zKb.hits || []), ...(localKb.hits || [])].slice(0, 8);
      state.kbHits = combinedHits.map(h => ({ spanId: h.spanId, title: h.title, citation: h.citation, location: h.location, zoteroLink: h.zoteroLink || null, excerpt: h.text.slice(0, 260) }));
      const expArtifacts = Array.isArray(expStatus?.latest?.artifacts) ? expStatus.latest.artifacts : [];
      state.experimentRunId = expStatus?.latest?.runId || null;
      state.evidenceRegister = buildEvidenceRegister(state.kbHits, expArtifacts);

      const registerLines = state.evidenceRegister.length
        ? state.evidenceRegister.map(r => `- [[${r.id}]] ${r.title}${r.citation ? ` · ${r.citation}` : ''}${r.location ? ` (${r.location})` : ''}${r.excerpt ? `\n  摘录：${r.excerpt}` : ''}`).join('\n')
        : '（暂无预检命中来源或本地实验产物。）';

      // Fast direct-answer path when caller requested `depth: "quick"` and sufficient verified evidence exists
      if (state.depth === 'quick' && state.evidenceRegister.length >= 2) {
        state.fastPathUsed = true;
        const quickPrompt = `你是研究报告执笔人（${coordinator.name}）。当前已具备可直接引用的原始证据登记表，请直接给出带严格编号引用（格式 [[S1]]、[[A-...]]）的精炼研究简答，写明：\n1. **直接结论（附 [[S#]] / [[A-...]] 引用）**\n2. **证据来源与局限**\n3. **若需深度追查的下一步建议**\n严禁编造登记表以外的编号。\n\n【研究问题】\n${state.prompt}\n\n【证据登记表】\n${registerLines}`;
        const quickRes = await runStep(coordinator, 'research-report', quickPrompt);
        state.report = quickRes.text;
        state.citationAudit = auditReportCitations(state.report, state.evidenceRegister);
        state.completedPhases.push('research-plan', 'research-report');
        state.status = 'completed';
        state.currentPhase = 'completed';
        session.blackboard.version = (session.blackboard.version || 1) + 1;
        session.blackboard.decisions = [
          ...(session.blackboard.decisions || []).slice(-6),
          { text: state.report.slice(0, 700), by: coordinator.id, at: new Date().toISOString() },
        ];
        await saveStandaloneSession(session, env);
        await saveRunCheckpoint({ session, phase: 'research-report', round: 1, label: 'Deep Research · 快速引证简答完成' }, env);
        await writeStandaloneResearch(state, env);
        return state;
      }

      const kbSection = `\n\n【统一证据登记表（共 ${state.evidenceRegister.length} 条；引用请使用 [[S#]] 或 [[A-...]]）】\n${registerLines}`;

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
      const regText = (state.evidenceRegister || []).length
        ? `\n\n【统一证据登记表（请严格使用 [[S#]] 或 [[A-...]] 标注对应论断）】\n${state.evidenceRegister.map(r => `- [[${r.id}]] ${r.title}${r.citation ? ` · ${r.citation}` : ''}`).join('\n')}`
        : '';
      const reportPrompt = `你是最终研究报告执笔人（${coordinator.name}）。\n请将关键论断与支持它们的来源（[[S#]] / [[A-...]] / spanId / 文件 / PMID / DOI / 取证成员）逐一对应起来，严禁编造不存在的编号，输出结构化研究报告：\n1. **核心结论与证据强度**\n2. **证据对照与来源追溯**\n3. **反例、证据局限与未决问题**（证据不足处明确标“待核实”）\n4. **可执行建议与下一步验证**\n\n【研究问题】\n${state.prompt}${regText}\n\n【取证台账】\n${ledgerText}\n\n【独立审阅意见】\n${state.review?.text || '（无）'}`;
      const repRes = await runStep(coordinator, 'research-report', reportPrompt);
      state.report = repRes.text;
      state.citationAudit = auditReportCitations(state.report, state.evidenceRegister);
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

/**
 * Non-destructive report revision / errata pass: keeps original `state.report` intact,
 * traces which claims/calculations are affected by the user's correction, re-checks
 * Zotero MCP / local KB if helpful, and appends a versioned entry to `state.revisions[]`.
 */
export async function reviseStandaloneDeepResearch({
  sessionId,
  correction,
  env = process.env,
  runTurnFn = runLocalAcpTurn,
  agentsOverride = null,
}) {
  const cleanCorrection = String(correction ?? '').trim();
  if (!cleanCorrection) throw new Error('deep-research(action="revise") 必须提供更正说明 prompt 或 correction。');
  const state = await readStandaloneResearch(sessionId, env);
  if (!state) throw new Error(`未找到深度研究会话：${sessionId}`);
  const baseReport = state.revisions?.length
    ? state.revisions[state.revisions.length - 1].report
    : state.report;
  if (!baseReport) throw new Error('该深度研究尚未生成初稿报告，请等待完成或先 resume。');

  const localAgents = agentsOverride || (await discoverLocalAcpAgents({ env })).agents;
  const memberAgents = (state.members || []).map(id => localAgents.find(a => a.id === id)).filter(Boolean);
  const editor = memberAgents[memberAgents.length - 1] || memberAgents[0] || localAgents[0];
  if (!editor) throw new Error('未找到可用的本机 ACP Agent 来生成修订稿。');

  const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
  const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
  const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl, env);
  const extraZ = zUrl
    ? await queryZoteroKnowledge({ url: zUrl, query: cleanCorrection, scope: 'paper', limit: 3, env }).catch(() => ({ hits: [] }))
    : { hits: [] };

  const register = Array.isArray(state.evidenceRegister) ? [...state.evidenceRegister] : [];
  let nextS = register.filter(r => /^S\d+$/i.test(r.id)).length;
  for (const h of extraZ.hits || []) {
    if (register.some(r => r.spanId && r.spanId === h.spanId)) continue;
    nextS += 1;
    register.push({
      id: `S${nextS}`,
      kind: 'zotero',
      spanId: h.spanId || null,
      title: h.title || `S${nextS}`,
      citation: h.citation || '',
      location: h.location || '',
      excerpt: String(h.text || '').slice(0, 320),
      hash: contentSha256(`${h.spanId || ''}|${h.text || ''}`),
    });
  }
  state.evidenceRegister = register;

  const regLines = register.map(r => `- [[${r.id}]] ${r.title}${r.citation ? ` · ${r.citation}` : ''}`).join('\n');
  const revPrompt = `你是研究报告勘误修订执笔人（${editor.name}）。\n用户指出了原报告中一处需要更正的内容，请：\n1. 先列出【受影响的计算、对比与结论清单】；\n2. 基于证据登记表输出完整的【修订后报告正文】（保持 [[S#]] / [[A-...]] 编号有效，不得编造来源）；\n3. 标明若仍有依赖未验证项的地方。\n\n【用户勘误要求】\n${cleanCorrection}\n\n【证据登记表】\n${regLines || '（无）'}\n\n【当前原稿】\n${baseReport}`;

  const t0 = Date.now();
  const res = await runTurnFn({
    agent: editor,
    cwd: state.cwd,
    prompt: `【只读研究勘误约束】严禁修改工作区文件，保留原稿供对照。\n\n${revPrompt}`,
    permissionMode: 'plan',
    answerLanguage: state.answerLanguage || 'auto',
    timeoutMs: 180_000,
    env,
  });

  const revNum = (state.revisions?.length || 0) + 1;
  const revision = {
    version: revNum,
    correction: cleanCorrection,
    editorAgentId: editor.id,
    model: res.model || editor.defaultModel || null,
    report: res.text || '',
    citationAudit: auditReportCitations(res.text || '', register),
    durationMs: res.durationMs || (Date.now() - t0),
    createdAt: new Date().toISOString(),
  };
  state.revisions = [...(state.revisions || []), revision];
  await writeStandaloneResearch(state, env);

  await recordRunMetric({
    agentId: editor.id,
    model: revision.model,
    mode: 'research',
    phase: 'research-revise',
    status: 'ok',
    tokens: res.tokens || 0,
    cost: res.cost ?? null,
    durationMs: revision.durationMs,
    firstTextMs: res.firstTextMs ?? null,
    tokensPerSecond: res.tokensPerSecond ?? null,
    cwd: state.cwd,
  }, env).catch(() => {});

  return {
    action: 'revise',
    engine: 'standalone',
    sessionId,
    revisionVersion: revNum,
    originalPreserved: true,
    citationAudit: revision.citationAudit,
    revision,
  };
}
