/**
 * Core logic for the Clab ACP v1 stdio bridge (`bin/clab-acp.mjs`).
 *
 * Allows Rho's native Agent conversation panel (`新建对话 ⌄ → Clab`) to chat
 * directly with Clab Desktop (single agent, multi-agent group orchestration,
 * and local knowledge base) over live Workspace SSE streaming with automatic
 * `harness-token.json` port discovery and A2A v1.0 fallback.
 *
 * Security invariants:
 * - Tokens (`x-clab-token`, A2A Bearer) stay strictly in memory and are NEVER
 *   emitted over stdout/stderr, session files, or error messages.
 * - Never writes anything other than valid JSON-RPC frames to stdout.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  CLAB_BUILTIN_AGENTS,
  displayNameForAgent,
  formatModelLabel,
  resolveAgentVendor,
} from './catalog.mjs';
import {
  atomicWriteJson,
  detectLocalClab,
  loadConfig,
  loadOptionalWorkspaceConfig,
  pluginConfigDir,
  redactSecrets,
} from './config.mjs';
import {
  fetchWorkspaceAgents,
  fetchWorkspaceKnowledgeQuery,
  fetchWorkspaceMetrics,
  fetchWorkspaceTaskBoard,
  probeWorkspace,
  verifyWorkspaceEvidence,
} from './workspace.mjs';
import {
  probeA2ANode,
  queryKnowledgeViaA2A,
  submitAgentTask,
  waitForTask,
  waitForTasksBatch,
} from './a2a.mjs';
import { buildPlanPrompt, buildTeamJobs } from './protocols.mjs';
import { canDispatch, planWorkspaceTurn, savedTeam } from './dispatch.mjs';
import { discoverLocalAcpAgents, extractExplicitPathsFromText, runLocalAcpTurn, sanitizeLocalAgentsForDisplay } from './local-acp.mjs';
import { runStandaloneTeam } from './standalone-orchestrator.mjs';
import {
  normalizeContinuousMode,
  parseReviewVerdict,
  resolveMaxContinuousCycles,
  runContinuousTaskLoop,
} from './continuous-loop.mjs';
import { normalizeEffortLevel, normalizePermissionMode } from './engine-guards.mjs';
import { getStandaloneKbStatus, queryStandaloneKb, verifyStandaloneEvidence } from './standalone-kb.mjs';
import { getStandaloneMetrics } from './standalone-memstore.mjs';
import { getStandaloneTaskBoard } from './standalone-workspace.mjs';
import { startStandaloneDeepResearch } from './standalone-research.mjs';
import { getExperimentStatus, launchExperimentDag, validateExperimentManifest } from './standalone-experiment.mjs';
import { probeZoteroMcp, queryZoteroKnowledge, resolveZoteroMcpUrl, verifyZoteroEvidence } from './zotero-mcp.mjs';
import { configPath, readRawConfigFile, sanitizeConfigForDisplay } from './config.mjs';

export const CLAB_ACP_VERSION = createRequire(import.meta.url)('../package.json').version;
const MAX_STORED_SESSIONS = 64;

export const CLAB_ENGINE_OPTIONS = Object.freeze([
  { value: 'standalone', name: 'Native ACP Engine (内置执行引擎)', description: 'Rho 原生多智能体执行引擎，直连本机 Codex / Antigravity / DeepSeek Harness / Gemini ACP CLI' },
  { value: 'auto', name: 'Auto (默认内置)', description: '优先使用内置多智能体执行引擎（支持可选外部工作区兼容）' },
  { value: 'clab', name: 'External Bridge (可选外部节点)', description: '可选：通过自定义外部工作区节点转发执行' },
]);

export const CLAB_MODE_OPTIONS = Object.freeze([
  { value: 'direct', name: 'Auto / Direct', description: '单 Agent 直接对话；多 Agent 团队自动智能分派（dispatch）' },
  { value: 'discussion', name: 'Discussion', description: '自由讨论：成员先独立思考，再针对彼此论据提问与回应，由协调人归纳共识与分歧' },
  { value: 'debate', name: 'Debate', description: '正反辩论与收敛：多轮质询暴露方案风险' },
  { value: 'relay', name: 'Relay', description: '接力协作：按顺序分工交接推进复杂任务' },
  { value: 'leader', name: 'Leader', description: '主控汇总：由主控拆解任务、调度执行并汇总' },
  { value: 'supervisor', name: 'Supervisor', description: '督导协作：主控拆解与定验收标准 → 成员执行 → 验收返工 → 汇总' },
  { value: 'broadcast', name: 'Compare (Broadcast)', description: '并行多方案对比：团队成员独立作答并横向对比' },
  { value: 'blind-review', name: 'Blind Review', description: '独立盲审：隔离原稿输入，多厂商独立评审' },
  { value: 'review', name: '3-Lens Review', description: '三维度评审：事实核查 / 结构逻辑 / 语言表达' },
  { value: 'ai-cross', name: 'Cross-Check', description: '跨厂商交叉复核：核验结论、公式与代码真伪' },
]);

export const CLAB_PERMISSION_OPTIONS = Object.freeze([
  { value: 'default', name: 'Default (默认询问)', description: '修改文件或执行命令前请求确认（通过 Rho 审批弹窗）' },
  { value: 'plan', name: 'Plan (只读规划)', description: '只读规划与分析模式，自动放行只读工具并拒绝写入' },
  { value: 'acceptEdits', name: 'Accept Edits (自动编辑)', description: '自动批准工作区读写与编辑，命令执行按需确认' },
  { value: 'autoReview', name: 'Auto-Review (自动审查模式)', description: '自动放行工作区编辑与安全命令，完成后自动触发跨厂商只读独立审查与缺陷返工' },
  { value: 'fullAccess', name: 'Full Access (完全权限模式)', description: '最高权限免审批直通（映射 Codex agent-full-access / Gemini yolo / Claude bypass）' },
]);

export const CLAB_EFFORT_OPTIONS = Object.freeze([
  { value: 'auto', name: 'Auto (自动)', description: '跟随成员默认思考深度' },
  { value: 'off', name: 'Off (关闭)', description: '极速直答，关闭深度推理' },
  { value: 'low', name: 'Low (低)', description: '快速响应，轻量思考' },
  { value: 'medium', name: 'Medium (中)', description: '速度与深度平衡' },
  { value: 'high', name: 'High (高)', description: '复杂任务深度推理' },
  { value: 'xhigh', name: 'XHigh (超高)', description: '极高推理深度（Antigravity / Codex）' },
  { value: 'max', name: 'Max (最大)', description: '最高常规推理深度' },
  { value: 'ultra', name: 'Ultra (极致)', description: '极致推理深度（Codex Ultra，其余成员自动映射至最高档）' },
  { value: 'persistent', name: 'Persistent (持续推进)', description: '类最新版 Codex 持续思考档位，自动联动持续任务模式直到任务完成' },
]);

export const CLAB_CONTINUOUS_OPTIONS = Object.freeze([
  { value: 'off', name: 'Single Turn (单次执行)', description: '标准单轮执行，完成后立即返回' },
  { value: 'until-done', name: 'Continuous (持续任务直到完成)', description: '内置持续推进引擎（类最新版 Codex）：自动检查剩余待办并多阶段续跑，直到彻底完成、遇阻塞或达安全上限' },
  { value: 'until-verified', name: 'Continuous + Review (持续推进并自动审查)', description: '持续推进任务直到完成，并经独立只读审查验收通过才结束（发现缺陷自动返工修复）' },
]);

export const CLAB_LANGUAGE_OPTIONS = Object.freeze([
  { value: 'auto', name: 'Auto (默认)', description: '跟随提问语言与模型默认设置（零提示词改写）' },
  { value: 'zh', name: '简体中文', description: '强制所有协作成员以简体中文输出结论与说明' },
  { value: 'en', name: 'English', description: 'Force all collaborating members to respond in English' },
]);

export const CLAB_SLASH_COMMANDS = Object.freeze([
  { name: 'goal', description: '启动内置持续任务模式（类 Codex Persistent），自动推进直到全部目标完成', input: { hint: '输入需要持续推进直到完成的完整任务目标' } },
  { name: 'continuous', description: '以持续任务 + 自动审查模式持续执行直到验收通过', input: { hint: '输入需要持续执行并自动审查验收的任务' } },
  { name: 'team', description: '直接拉起多智能体团队自由讨论与互评（discussion）', input: { hint: '输入需要多智能体相互沟通讨论的问题' } },
  { name: 'discussion', description: '多 Agent 自由讨论：先独立思考，再互相提问回应并归纳共识', input: { hint: '输入开放式研究/架构讨论议题' } },
  { name: 'debate', description: '多 Agent 正反辩论与主审收敛（debate）', input: { hint: '输入需要权衡的技术/研究决策' } },
  { name: 'relay', description: '多 Agent 顺序接力协作（relay）', input: { hint: '输入需分步接力的任务' } },
  { name: 'leader', description: '主控带队拆解与汇总（leader）', input: { hint: '输入复杂任务目标' } },
  { name: 'supervisor', description: '督导模式：拆解、独立验收、返工与汇总（supervisor）', input: { hint: '输入需要严格验收的复杂任务' } },
  { name: 'compare', description: '多 Agent 并行方案对比（broadcast）', input: { hint: '输入要对比的问题或方案' } },
  { name: 'blind-review', description: '跨厂商独立盲审（blind-review）', input: { hint: '粘贴待审文稿或说明待审文件' } },
  { name: 'review', description: '三维度深度评审：事实 / 结构 / 语言（review）', input: { hint: '输入待评审内容' } },
  { name: 'cross-check', description: '跨厂商交叉复核关键结论或代码（ai-cross）', input: { hint: '输入待核验的结论或文件' } },
  { name: 'research', description: '启动自主 4 阶段深度研究（结合 Zotero MCP 与实验产物）', input: { hint: '输入深度研究问题' } },
  { name: 'experiment', description: '校验或增量执行本地可复现实验 DAG（research-experiment.json）', input: { hint: '可选：status / validate / run / full' } },
  { name: 'kb', description: '检索 Zotero MCP 文献库、团队会话与长期记忆', input: { hint: '输入检索关键词' } },
  { name: 'verify', description: '通过 Zotero MCP 核验论文论断与逐字引文证据', input: { hint: '输入待核验的论文论断或引文' } },
  { name: 'board', description: '查看多智能体任务看板、首字耗时与输出速率指标', input: { hint: '' } },
  { name: 'agents', description: '查看本机已就绪的 ACP 执行成员名册', input: { hint: '' } },
  { name: 'status', description: '检查内置多智能体执行引擎与 Zotero MCP 状态', input: { hint: '' } },
]);

const SLASH_TO_MODE = new Map([
  ['team', 'discussion'],
  ['discussion', 'discussion'],
  ['compare', 'broadcast'],
  ['broadcast', 'broadcast'],
  ['blind-review', 'blind-review'],
  ['review', 'review'],
  ['cross-check', 'ai-cross'],
  ['ai-cross', 'ai-cross'],
  ['debate', 'debate'],
  ['relay', 'relay'],
  ['leader', 'leader'],
  ['supervisor', 'supervisor'],
  ['dispatch', 'direct'],
]);

export function acpSessionStorePath(env = process.env, platform = process.platform) {
  return path.join(pluginConfigDir(env, platform), 'lineex.clab.acp-sessions.json');
}

export async function loadStoredSessions(file = acpSessionStorePath()) {
  try {
    const raw = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object') {
      return raw.sessions;
    }
  } catch {
    // Missing or unreadable session cache starts fresh.
  }
  return {};
}

export async function saveStoredSession(sessionId, record, file = acpSessionStorePath()) {
  const sessions = await loadStoredSessions(file);
  sessions[sessionId] = {
    ...record,
    updatedAt: new Date().toISOString(),
  };
  const entries = Object.entries(sessions)
    .sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')))
    .slice(0, MAX_STORED_SESSIONS);
  await atomicWriteJson(file, { format: 1, sessions: Object.fromEntries(entries) });
}

export async function deleteStoredSession(sessionId, file = acpSessionStorePath()) {
  const sessions = await loadStoredSessions(file);
  if (!(sessionId in sessions)) return;
  delete sessions[sessionId];
  await atomicWriteJson(file, { format: 1, sessions });
}

/**
 * Extracts user prompt text and optional Rho Turn-1 workspace context block from ACP prompt blocks.
 * Strips the redundant `lineex.clab` self-routing skill section so Clab doesn't recursively call itself.
 */
export function parseRhoPrompt(promptBlocks = []) {
  const parts = [];
  for (const block of Array.isArray(promptBlocks) ? promptBlocks : []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text);
    }
  }
  const combined = parts.join('\n\n').trim();
  const ctxRe = /\[Rho workspace session context\]\r?\n([\s\S]*?)\r?\n\[\/Rho workspace session context\]/i;
  const match = combined.match(ctxRe);
  if (!match) {
    return { userText: combined, rhoContext: '' };
  }
  let rhoContext = match[1].trim();
  // Remove self-referential `lineex.clab` routing guide to prevent recursive delegation & prompt bloat.
  const clabSkillIdx = rhoContext.indexOf('# Installed Rho plugin Skill:');
  if (clabSkillIdx >= 0) {
    rhoContext = rhoContext.slice(0, clabSkillIdx).trim();
  }
  // Remove U+2060 word joiners inserted by Rho's slash-escape guard.
  rhoContext = rhoContext.replace(/\u2060/g, '');
  const userText = combined.replace(match[0], '').trim();
  return { userText: userText || combined, rhoContext };
}

/**
 * Parses an optional leading `/command` directive (e.g. `/compare ...`, `/kb ...`, `/status`).
 */
export function parseSlashDirective(rawText) {
  const text = String(rawText ?? '').replace(/^\u2060/, '').trim();
  const m = text.match(/^\/([a-z][a-z0-9-]{0,31})(?:\s+([\s\S]*))?$/i);
  if (!m) return { command: null, modeOverride: null, body: text };
  const cmd = m[1].toLowerCase();
  const body = (m[2] ?? '').trim();
  if (['kb', 'knowledge', 'agents', 'status', 'board', 'verify', 'experiment', 'research'].includes(cmd)) {
    return { command: cmd === 'knowledge' ? 'kb' : cmd, modeOverride: null, body };
  }
  if (cmd === 'goal' || cmd === 'continuous') {
    return {
      command: null,
      modeOverride: null,
      continuousOverride: cmd === 'continuous' ? 'until-verified' : 'until-done',
      body: body || text,
    };
  }
  if (SLASH_TO_MODE.has(cmd)) {
    return { command: cmd, modeOverride: SLASH_TO_MODE.get(cmd), body };
  }
  return { command: null, modeOverride: null, body: text };
}

/**
 * Detects explicit natural-language requests to launch an interactive multi-agent
 * team discussion (e.g. "拉起一个多智能体team相互沟通") so users don't get stuck
 * with a single agent when the composer is still on default Auto/Direct mode.
 */
export function detectTeamIntent(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;
  const triggers = [
    /(?:拉起|启动|组建|开启|召集|叫上|组织|创建|新建)[^\n。！？!?]{0,18}(?:多智能体|多\s*agent|智能体团队|agent\s*团队|team|群聊)/i,
    /(?:多智能体|多\s*agent|几个\s*agent|多个\s*agent|智能体团队|agent\s*团队|多\s*ai)[^\n。！？!?]{0,18}(?:team|团队|相互|互相|讨论|沟通|辩论|互评|协作|交流|头脑风暴|商量|评审)/i,
    /(?:让|请)[^\n。！？!?]{0,12}(?:多个|几位|几个|各位|多\s*)(?:智能体|agent|模型|成员)[^\n。！？!?]{0,16}(?:相互|互相|一起|共同|轮流|接力)(?:沟通|讨论|辩论|互评|交流|评审|协作)/i,
    /(?:multi[-\s]?agent|agent\s+team)[^\n.!?]{0,24}(?:team|discuss|debate|communicat|collaborat|talk|review|chat)/i,
  ];
  if (!triggers.some(re => re.test(text))) return null;
  if (/(?:督导|验收|返工|supervisor)/i.test(text)) return 'supervisor';
  if (/(?:主控|带队|拆解汇总|leader)/i.test(text)) return 'leader';
  if (/(?:接力|依次|轮流|relay)/i.test(text)) return 'relay';
  if (/(?:盲审|blind[-\s]?review)/i.test(text)) return 'blind-review';
  if (/(?:交叉复核|cross[-\s]?check|ai-cross)/i.test(text)) return 'ai-cross';
  if (/(?:并行对比|多方案对比|compare|broadcast)/i.test(text)) return 'broadcast';
  if (/(?:辩论|正反|反驳|辩题|debate)/i.test(text)) return 'debate';
  return 'discussion';
}

/**
 * Fetches live agent roster from Clab Workspace API (if running) AND/OR discovers
 * locally installed ACP CLIs for Standalone Built-in Engine so `session/new` & teams
 * work seamlessly even without Clab Desktop running.
 */
export async function discoverClabRoster(options = {}) {
  const rawEngine = ['auto', 'standalone', 'clab'].includes(options.engine) ? options.engine : 'auto';
  let effectiveEngine = rawEngine;
  if (rawEngine === 'auto' && !options.wsConfig) {
    const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
    const configuredEngine = sanitizeConfigForDisplay(rawCfg.raw, configPath()).executionEngine;
    if (configuredEngine === 'standalone') effectiveEngine = 'standalone';
  }
  const preferStandalone = effectiveEngine === 'standalone' || (effectiveEngine === 'auto' && Boolean(options.preferStandalone));

  if (preferStandalone) {
    const local = await discoverLocalAcpAgents().catch(() => ({ agents: [], readyCount: 0 }));
    if (local.agents.length > 0) {
      const sanitized = sanitizeLocalAgentsForDisplay(local.agents);
      return {
        live: false,
        standaloneLive: true,
        engine: 'standalone',
        wsConfig: null,
        readyAgents: sanitized,
        allAgents: sanitized,
        standaloneAgents: local.agents,
      };
    }
  }

  const wsConfig = effectiveEngine === 'standalone'
    ? null
    : (options.wsConfig ?? (await loadOptionalWorkspaceConfig().catch(() => null)));

  if (effectiveEngine !== 'standalone' && wsConfig?.workspaceUrl) {
    try {
      const live = await fetchWorkspaceAgents(wsConfig);
      const ready = live.agents.filter(a => a.availability === 'ready');
      const cfg = ready.length ? null : await loadConfig().catch(() => null);
      return {
        live: true,
        engine: 'clab',
        wsConfig,
        readyAgents: ready,
        allAgents: live.agents,
        standaloneAgents: [],
        configuredIds: cfg ? [...new Set([cfg.agentId, ...(cfg.defaultAgents ?? [])])] : [],
      };
    } catch {
      // Fall through to standalone local ACP discovery.
    }
  }

  if (effectiveEngine !== 'clab' && !preferStandalone) {
    const local = await discoverLocalAcpAgents().catch(() => ({ agents: [], readyCount: 0 }));
    if (local.agents.length > 0) {
      const sanitized = sanitizeLocalAgentsForDisplay(local.agents);
      return {
        live: false,
        standaloneLive: true,
        engine: 'standalone',
        wsConfig,
        readyAgents: sanitized,
        allAgents: sanitized,
        standaloneAgents: local.agents,
      };
    }
  }

  let configuredIds = ['codex', 'deepseek-harness', 'antigravity'];
  try {
    const cfg = await loadConfig();
    const list = [
      ...(Array.isArray(cfg.defaultAgents) ? cfg.defaultAgents : []),
      ...(cfg.agentId ? [cfg.agentId] : []),
    ].filter(Boolean);
    if (list.length > 0) configuredIds = [...new Set(list)];
  } catch {
    // Use default fallback order.
  }
  const agents = configuredIds.map(id => {
    const builtin = CLAB_BUILTIN_AGENTS.find(a => a.id === id);
    return {
      id,
      name: builtin?.name ?? displayNameForAgent(id),
      vendor: builtin?.vendor ?? resolveAgentVendor(id),
      availability: 'unknown',
      defaultModel: null,
    };
  });
  return {
    live: false,
    standaloneLive: false,
    engine: 'offline',
    wsConfig,
    readyAgents: agents,
    allAgents: agents,
    standaloneAgents: [],
  };
}

/**
 * Builds standard ACP v1 SessionConfigOption[] for Rho's composer chip & settings menu.
 */
export function buildConfigOptions(roster, current = {}) {
  const ready = Array.isArray(roster?.readyAgents) && roster.readyAgents.length > 0
    ? roster.readyAgents
    : [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', availability: 'unknown' }];

  const singleOptions = ready.map(a => {
    const modelLabel = formatModelLabel(a.defaultModel);
    return {
      value: `agent:${a.id}`,
      name: a.vendor ? `${a.name} (${a.vendor})` : a.name,
      description: modelLabel
        ? `直连本机 ACP 成员 ${a.name}（默认模型：${modelLabel}）`
        : `直连本机 ACP 成员 ${a.name}`,
    };
  });

  const teamOptions = [];
  if (ready.length >= 2) {
    const names = ready.slice(0, 4).map(a => a.name).join(' + ');
    const vendors = [...new Set(ready.slice(0, 4).map(a => a.vendor).filter(Boolean))].join(' / ');
    teamOptions.push({
      value: 'team:auto',
      name: `跨厂商团队 (${names})`,
      description: `原生多智能体协作团队（${vendors || '多成员'}），配合 Mode 可切换讨论/对比/盲审/复核/辩论`,
    });
    // Add convenient cross-vendor pairs when 3+ agents are ready
    if (ready.length >= 3) {
      const top = ready.slice(0, 3);
      for (let i = 0; i < top.length; i += 1) {
        for (let j = i + 1; j < top.length; j += 1) {
          teamOptions.push({
            value: `team:${top[i].id}+${top[j].id}`,
            name: `${top[i].name} + ${top[j].name}`,
            description: `双核跨厂商协作（${top[i].vendor} + ${top[j].vendor}）`,
          });
        }
      }
    }
  }

  // Rho restores a retained session's config before its first prompt. Losing
  // this option on a transient outage would either fail that restore or switch
  // the conversation silently to an unrelated provider.
  if (current.model === 'team:auto' || savedTeam(current.model).length) {
    if (!teamOptions.some(o => o.value === current.model)) {
      teamOptions.push({
        value: current.model,
        name: `已保存团队 (${current.model.slice(5)})`,
        description: '每轮按实际就绪状态及权限选择成员，保留原团队设置。',
      });
    }
  } else if (/^agent:[\w.-]+$/.test(current.model) && !singleOptions.some(o => o.value === current.model)) {
    singleOptions.push({ value: current.model, name: `${current.model.slice(6)}（待就绪）` });
  }

  const kbOptions = [
    {
      value: 'kb:all',
      name: 'Zotero MCP & 本地知识库 (文献 / 会话 / 记忆)',
      description: '直接检索 Zotero MCP 文献全文、批注、团队历史会话与长期记忆（只读、零模型消耗）',
    },
  ];

  const groupedModels = [
    { group: 'clab-agents', name: '本机就绪 ACP 成员', options: singleOptions },
    ...(teamOptions.length > 0 ? [{ group: 'clab-teams', name: '多智能体协作团队', options: teamOptions }] : []),
    { group: 'clab-kb', name: '统一文献与记忆知识库', options: kbOptions },
  ];

  const allModelValues = new Set([
    ...singleOptions.map(o => o.value),
    ...teamOptions.map(o => o.value),
    ...kbOptions.map(o => o.value),
  ]);
  const defaultModel = singleOptions[0]?.value ?? 'agent:codex';
  const currentModel = current.model && allModelValues.has(current.model) ? current.model : defaultModel;

  const validModes = new Set(CLAB_MODE_OPTIONS.map(o => o.value));
  const currentMode = current.mode && validModes.has(current.mode) ? current.mode : 'direct';

  const validPerms = new Set(CLAB_PERMISSION_OPTIONS.map(o => o.value));
  const currentPerm = current.permission && validPerms.has(current.permission) ? current.permission : 'default';

  const validEfforts = new Set(CLAB_EFFORT_OPTIONS.map(o => o.value));
  const currentEffort = current.reasoning_effort && validEfforts.has(current.reasoning_effort) ? current.reasoning_effort : 'auto';

  const validContinuous = new Set(CLAB_CONTINUOUS_OPTIONS.map(o => o.value));
  const currentContinuous = current.continuous_mode && validContinuous.has(current.continuous_mode) ? current.continuous_mode : 'off';

  const validEngines = new Set(CLAB_ENGINE_OPTIONS.map(o => o.value));
  const currentEngine = current.engine && validEngines.has(current.engine) ? current.engine : 'standalone';

  const validLangs = new Set(CLAB_LANGUAGE_OPTIONS.map(o => o.value));
  const currentLang = current.answer_language && validLangs.has(current.answer_language) ? current.answer_language : 'auto';

  return [
    {
      id: 'model',
      name: 'Agent / Team',
      category: 'model',
      description: '选择调度的单个 Agent、多智能体团队，或 Zotero 文献知识库',
      type: 'select',
      currentValue: currentModel,
      options: groupedModels,
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      description: '传递给底层 Agent 的思考深度档位（支持 Auto / Off / Low / Medium / High / XHigh / Max / Ultra / Persistent）',
      type: 'select',
      currentValue: currentEffort,
      options: [...CLAB_EFFORT_OPTIONS],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      description: '多智能体协作编排模式（自由讨论、辩论、接力、主控、督导、并行对比、盲审、三维度评审、跨厂商复核）',
      type: 'select',
      currentValue: currentMode,
      options: [...CLAB_MODE_OPTIONS],
    },
    {
      id: 'permission',
      name: 'Permission',
      description: '执行权限档位（默认询问 / 只读规划 / 自动编辑 / 自动审查模式 / 完全权限模式）',
      type: 'select',
      currentValue: currentPerm,
      options: [...CLAB_PERMISSION_OPTIONS],
    },
    {
      id: 'continuous_mode',
      name: 'Continuous Task',
      description: '持续任务模式（类最新版 Codex）：单次执行 / 持续推进直到完成 / 持续推进并自动审查验收',
      type: 'select',
      currentValue: currentContinuous,
      options: [...CLAB_CONTINUOUS_OPTIONS],
    },
    {
      id: 'answer_language',
      name: 'Language',
      description: '统一回答语言偏好（自动 / 简体中文 / English）',
      type: 'select',
      currentValue: currentLang,
      options: [...CLAB_LANGUAGE_OPTIONS],
    },
    {
      id: 'engine',
      name: 'Engine',
      description: '执行内核（默认 Native ACP 原生内置引擎）',
      type: 'select',
      currentValue: currentEngine,
      options: [...CLAB_ENGINE_OPTIONS],
    },
  ];
}

export function resolveTargetFromConfig(config, roster, modeOverride = null) {
  const readyIds = (roster?.readyAgents ?? []).map(a => a.id).filter(Boolean);
  const fallbackSingle = readyIds[0] || 'codex';
  const modelValue = String(config.model || `agent:${fallbackSingle}`);
  const mode = modeOverride || config.mode || 'direct';

  if (modelValue === 'kb:all') {
    return { kind: 'kb', mode, agentIds: [] };
  }
  if (modelValue.startsWith('team:')) {
    const spec = modelValue.slice(5);
    const members = spec === 'auto'
      ? (readyIds.length >= 2 ? readyIds.slice(0, 4) : [fallbackSingle])
      : spec.split('+').map(s => s.trim()).filter(Boolean);
    const orchestration = mode === 'direct' ? 'dispatch' : mode;
    return {
      kind: members.length >= 2 || mode !== 'direct' ? 'group' : 'direct',
      orchestration,
      agentIds: members.length > 0 ? members : [fallbackSingle],
    };
  }
  const agentId = modelValue.startsWith('agent:') ? modelValue.slice(6) : modelValue;
  if (mode !== 'direct') {
    // User chose a multi-agent orchestration mode while on a single agent: auto-expand to ready cross-vendor team with selected agent first.
    const team = [agentId, ...readyIds.filter(id => id !== agentId)].slice(0, 4);
    return {
      kind: 'group',
      orchestration: mode,
      agentIds: team.length > 0 ? team : [agentId],
    };
  }
  return { kind: 'direct', orchestration: 'direct', agentIds: [agentId || fallbackSingle] };
}

function mapToolKind(toolName) {
  const lower = String(toolName ?? '').toLowerCase();
  if (/read|cat|view|ls|list/.test(lower)) return 'read';
  if (/write|edit|patch|replace/.test(lower)) return 'edit';
  if (/delete|remove|rm/.test(lower)) return 'delete';
  if (/search|grep|find|glob|web/.test(lower)) return 'search';
  if (/bash|shell|exec|run|cmd|terminal/.test(lower)) return 'execute';
  if (/fetch|http|url/.test(lower)) return 'fetch';
  return 'other';
}

function formatKnowledgeMarkdown(result) {
  if (!result) return '未检索到相关知识条目。';
  if (typeof result.text === 'string' && result.text.trim()) {
    return result.text.trim();
  }
  const hits = Array.isArray(result.hits) ? result.hits : [];
  const label = result.transport === 'zotero-mcp' ? 'Zotero MCP & 本地知识库检索' : '本地统一知识库检索';
  const header = `### ${label}：\`${result.query}\`（共命中 ${hits.length} 条${result.revision != null ? ` · revision ${result.revision}` : ''}）`;
  if (hits.length === 0) {
    return `${header}\n\n当前知识库中暂无与该关键词匹配的文献、会话或记忆片段。`;
  }
  const lines = [header, ''];
  hits.forEach((h, i) => {
    const title = h.title || h.citation || h.id || `结果 ${i + 1}`;
    const source = h.source ? `[${h.source}]` : '';
    const cite = h.citation ? ` · ${h.citation}` : '';
    const snippet = String(h.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    lines.push(`${i + 1}. **${title}** ${source}${cite}`);
    if (snippet) lines.push(`   > ${snippet}`);
    lines.push('');
  });
  return lines.join('\n').trim();
}

export async function formatLiveStatusReport() {
  const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
  const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
  const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl);
  const [wsConfig, localClab, localAcp, kbStatus, zProbe] = await Promise.all([
    loadOptionalWorkspaceConfig().catch(() => null),
    detectLocalClab().catch(() => ({ found: false })),
    discoverLocalAcpAgents().catch(() => ({ agents: [], readyCount: 0 })),
    getStandaloneKbStatus().catch(() => ({ counts: { paper: 0, chunks: 0, session: 0, memory: 0 } })),
    probeZoteroMcp(zUrl, { timeoutMs: 2500 }).catch(() => ({ configured: Boolean(zUrl), reachable: false, url: zUrl })),
  ]);
  const [wsProbe, a2aProbe] = await Promise.all([
    wsConfig?.workspaceUrl ? probeWorkspace(wsConfig).catch(e => ({ reachable: false, error: e.message })) : Promise.resolve(null),
    loadConfig().then(cfg => probeA2ANode(cfg)).catch(() => null),
  ]);
  const lines = [`### Rho 原生多智能体执行引擎状态（v${CLAB_ACP_VERSION}）`, ''];
  lines.push(`- **内置 ACP v1 执行引擎**：${localAcp.readyCount > 0 ? `就绪（${localAcp.readyCount} 个本机 ACP 成员：${localAcp.agents.map(a => `${a.name}${a.defaultModel ? `/${a.defaultModel}` : ''}`).join('、')}）` : '未发现本机 ACP CLI'}`);
  lines.push(`- **Zotero MCP 文献知识库**：${zProbe?.reachable ? `在线（${zProbe.url} · ${zProbe.serverName} ${zProbe.serverVersion || ''} · 全文缓存 \`${zProbe.cachedItems}\` 篇 · 语义向量 \`${zProbe.totalVectors}\` 条 · ${zProbe.latencyMs}ms）` : `未连接（${zProbe?.url || '未配置'}，离线时自动回退本地项目文档库）`}`);
  lines.push(`- **本地会话与长期记忆**：离线文档 \`${kbStatus.counts?.paper ?? 0}\` 篇 · 团队会话 \`${kbStatus.counts?.session ?? 0}\` · 记忆 \`${kbStatus.counts?.memory ?? 0}\``);
  return lines.join('\n');
}

export async function formatLiveBoardReport(options = {}) {
  const wantStandalone = options.engine === 'standalone';
  const wsConfig = wantStandalone ? null : await loadOptionalWorkspaceConfig().catch(() => null);
  if (wsConfig?.workspaceUrl) {
    try {
      const [board, metrics] = await Promise.all([
        fetchWorkspaceTaskBoard(wsConfig).catch(() => null),
        fetchWorkspaceMetrics(wsConfig).catch(() => null),
      ]);
      if (board || metrics) {
        const lines = ['### Clab 跨项目任务看板与运行指标', ''];
        if (board) {
          const tasks = Array.isArray(board.tasks) ? board.tasks : [];
          const projects = Array.isArray(board.projects) ? board.projects : [];
          lines.push(`- **任务看板**：${projects.length} 个项目 · 当前任务 ${tasks.length} 项 · 并发上限 \`${board.limit ?? '-'}\``);
          for (const tk of tasks.slice(0, 6)) {
            lines.push(`  - \`${tk.status || 'active'}\` **${tk.title || tk.id}** (${tk.projectName || tk.projectId || '-'})`);
          }
        }
        if (metrics?.overview) {
          const ov = metrics.overview;
          const rate = typeof ov.tasks?.successRate === 'number' ? `${(ov.tasks.successRate * 100).toFixed(1)}%` : '-';
          lines.push(`- **会话与任务**：共 ${ov.sessions?.total ?? 0} 会话（单聊 ${ov.sessions?.direct ?? 0} / 群聊 ${ov.sessions?.group ?? 0}）· 运行 ${ov.tasks?.runsTotal ?? 0} 次（成功率 ${rate}）`);
        }
        const channels = Array.isArray(metrics?.usage?.channels) ? metrics.usage.channels : [];
        if (channels.length > 0) {
          lines.push('', '#### 渠道实测速度（近活跃模型）');
          for (const ch of channels.slice(0, 6)) {
            const ttft = typeof ch.firstTextMs === 'number' ? `${(ch.firstTextMs / 1000).toFixed(1)}s` : '-';
            const tps = typeof ch.tokensPerSecond === 'number' ? `${ch.tokensPerSecond.toFixed(1)} tok/s` : '-';
            lines.push(`- **${ch.model || ch.id}**（${ch.provider || 'custom'}）：调用 ${ch.calls ?? 0} 次 · 首字 ${ttft} · 速度 ${tps}${ch.rateLimited ? ` · 限流 ${ch.rateLimited}` : ''}`);
          }
        }
        return lines.join('\n');
      }
    } catch {}
  }

  // Native standalone task board & metrics (100% independent of Clab.exe!)
  const [board, metrics] = await Promise.all([
    getStandaloneTaskBoard({ projectRoot: options.cwd || null }),
    getStandaloneMetrics(),
  ]);
  const lines = ['### 多智能体任务看板与执行指标', ''];
  lines.push(`- **任务看板**：共 ${board.counts.total} 项（运行中 \`${board.counts.running}\` · 已完成 \`${board.counts.completed}\` · 失败/中断 \`${board.counts.failed + board.counts.stopped}\`）`);
  for (const it of (board.items || []).slice(0, 8)) {
    lines.push(`  - \`${it.status}\` [${it.kind}${it.mode ? `:${it.mode}` : ''}] **${it.title}**（${(it.agents || []).join(', ') || '-'}）`);
  }
  const s = metrics.summary;
  const ttftStr = s.p50FirstTextMs != null ? ` · 首字 p50 \`${(s.p50FirstTextMs / 1000).toFixed(1)}s\`` : '';
  const tpsStr = s.avgTokensPerSecond != null ? ` · 均速 \`${s.avgTokensPerSecond} tok/s\`` : '';
  const recStr = (s.recoveryCount || s.failoverCount) ? ` · 自愈/切换 \`${s.recoveryCount || 0}/${s.failoverCount || 0}\`` : '';
  lines.push(`- **本地运行指标**：累计 \`${s.totalTurns}\` 轮 · 成功率 \`${(s.successRate * 100).toFixed(1)}%\` · 总 Token \`${s.totalTokens}\` · 均耗 \`${(s.avgDurationMs / 1000).toFixed(1)}s\`${ttftStr}${tpsStr}${recStr}`);
  for (const a of (metrics.byAgent || []).slice(0, 6)) {
    const aTtft = a.p50FirstTextMs != null ? ` · 首字 ${(a.p50FirstTextMs / 1000).toFixed(1)}s` : '';
    const aTps = a.avgTokensPerSecond != null ? ` · ${a.avgTokensPerSecond} tok/s` : '';
    lines.push(`  - **${displayNameForAgent(a.agentId)}** (\`${a.lastModel || '-'}\`)：${a.turns} 轮 · 成功率 ${(a.successRate * 100).toFixed(0)}% · 均耗 ${(a.avgDurationMs / 1000).toFixed(1)}s${aTtft}${aTps}`);
  }
  return lines.join('\n');
}

export async function formatLiveEvidenceVerifyReport(claimText, options = {}) {
  const wantStandalone = options.engine === 'standalone';
  const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
  const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
  const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl);
  const wsConfig = wantStandalone ? null : await loadOptionalWorkspaceConfig().catch(() => null);
  let res = null;
  if (wsConfig?.workspaceUrl) {
    res = await verifyWorkspaceEvidence(wsConfig, [{ claim: claimText }]).catch(() => null);
  }
  if (!res && zUrl) {
    res = await verifyZoteroEvidence([{ claim: claimText }], { url: zUrl }).catch(() => null);
  }
  if (!res) {
    res = await verifyStandaloneEvidence([{ claim: claimText }], { projectRoot: options.cwd || null });
  }
  const items = Array.isArray(res?.results) ? res.results : [];
  if (items.length === 0) return 'Zotero MCP 与本地证据库均未返回匹配结果（请确认 Zotero 已运行并开启 MCP 插件）。';
  const engineNote = res.engine === 'zotero-mcp'
    ? `（Zotero MCP · ${res.zoteroUrl}）`
    : res.engine === 'standalone-kb'
      ? `（内置独立证据库 · 已索引 ${res.indexedSpanCount ?? 0} 片段）`
      : '（Clab 论文证据库）';
  const lines = [`### 论文与文档证据核验 ${engineNote}`, ''];
  for (const r of items) {
    const verdict = r.verdict || r.status || (r.quoteFound || r.quoteMatched ? 'verified' : 'unverified');
    lines.push(`- **论断**：${r.claim || claimText}`);
    lines.push(`- **判定**：\`${verdict}\`${typeof r.coverage === 'number' ? ` · 匹配度 ${(r.coverage * 100).toFixed(0)}%` : ''}`);
    const hits = Array.isArray(r.matches) ? r.matches : (Array.isArray(r.hits) ? r.hits : []);
    if (hits.length === 0) {
      lines.push('  - 暂未在 Zotero 文库或本地知识库中找到直接支撑段落。');
    } else {
      for (const h of hits.slice(0, 3)) {
        const cite = h.citation || h.title || h.paperTitle || h.spanId || '段落';
        const loc = h.location ? ` (${h.location})` : '';
        const link = h.zoteroLink ? ` · [打开 Zotero](${h.zoteroLink})` : '';
        lines.push(`  - **${cite}**${loc} \`${h.spanId || ''}\`${link}：> ${String(h.excerpt || h.text || h.snippet || '').replace(/\s+/g, ' ').slice(0, 260)}`);
      }
    }
  }
  return lines.join('\n');
}

export async function formatLiveRosterReport() {
  const roster = await discoverClabRoster({ engine: 'standalone' });
  const lines = [
    `### 本机 ACP 执行成员名册（${roster.readyAgents.length} 个就绪）`,
    '',
  ];
  for (const a of roster.readyAgents) {
    const modes = roster.live ? ` · 支持权限：${a.permissionModes.join(' / ') || '未确认'}` : '';
    lines.push(`- **${a.name}** (\`${a.id}\`) · ${a.vendor || 'Unknown'} · 状态：\`${a.availability}\`${modes}${a.defaultModel ? ` · 默认模型：\`${a.defaultModel}\`` : ''}`);
  }
  if (roster.live) {
    const others = roster.allAgents.filter(a => a.availability !== 'ready' && a.availability !== 'not-installed').slice(0, 8);
    if (others.length > 0) {
      lines.push('', '其他成员：' + others.map(a => `${a.name}（${a.availability}）`).join('、'));
    }
  }
  return lines.join('\n');
}

async function stopClabRuns(wsConfig, runIds) {
  if (!wsConfig?.workspaceUrl || !runIds.size) return;
  const headers = { Accept: 'application/json' };
  if (wsConfig.workspaceToken) headers['x-clab-token'] = wsConfig.workspaceToken;
  await Promise.allSettled(
    [...runIds].map(runId =>
      fetch(`${wsConfig.workspaceUrl}/api/runs/${encodeURIComponent(runId)}/stop`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(3000),
      }),
    ),
  );
}

async function forwardPermissionToRho(wsConfig, event, requestPermission, signal) {
  const requestId = typeof event.requestId === 'string' ? event.requestId : '';
  if (!requestId || !wsConfig?.workspaceUrl) return;
  const rawOptions = Array.isArray(event.options) && event.options.length > 0
    ? event.options
    : [
        { id: 'allow_once', kind: 'allow_once', label: '允许' },
        { id: 'reject_once', kind: 'reject_once', label: '拒绝' },
      ];
  const acpOptions = rawOptions.slice(0, 8).map(opt => ({
    optionId: String(opt.id),
    name: String(opt.label || opt.id),
    kind: opt.kind === 'allow_always' || opt.kind === 'reject_once' || opt.kind === 'reject_always' ? opt.kind : 'allow_once',
  }));

  let chosenOptionId = null;
  try {
    const resp = await requestPermission({
      toolCall: {
        toolCallId: String(event.toolUseId || requestId),
        title: `${event.toolName || 'Clab tool'}${event.rule ? ` (${event.rule})` : ''}`,
        status: 'pending',
        rawInput: event.input && typeof event.input === 'object' ? event.input : undefined,
      },
      options: acpOptions,
    });
    if (!signal.aborted && resp?.outcome?.outcome === 'selected') {
      chosenOptionId = resp.outcome.optionId;
    }
  } catch {
    chosenOptionId = null;
  }

  const matched = rawOptions.find(o => String(o.id) === chosenOptionId);
  const allow = Boolean(matched && String(matched.kind).startsWith('allow'));
  const body = allow
    ? { requestId, behavior: 'allow', optionId: String(matched.id) }
    : {
        requestId,
        behavior: 'deny',
        ...(matched ? { optionId: String(matched.id) } : {}),
        reasonCode: signal.aborted ? 'cancelled' : 'user_rejected',
      };

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (wsConfig.workspaceToken) headers['x-clab-token'] = wsConfig.workspaceToken;
  await fetch(`${wsConfig.workspaceUrl}/api/permission-response`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

/**
 * Streams a Clab Workspace `/api/chat` or `/api/group-chat` SSE response and translates
 * every block / tool / note / permission / usage frame into standard ACP v1 notifications.
 */
export async function streamClabWorkspaceTurn({
  wsConfig,
  endpoint,
  body,
  signal,
  onUpdate,
  requestPermission,
  isGroup = false,
  onSessionId,
}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (wsConfig.workspaceToken) headers['x-clab-token'] = wsConfig.workspaceToken;

  const activeRunIds = new Set();
  const onAbort = () => { void stopClabRuns(wsConfig, activeRunIds); };
  signal.addEventListener('abort', onAbort, { once: true });

  let res;
  try {
    res = await fetch(`${wsConfig.workspaceUrl}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) return { stopReason: 'cancelled', clabSessionId: body.sessionId ?? null };
    throw new Error(redactSecrets(`无法连接 Clab 本地工作区（${wsConfig.workspaceUrl}）：${err instanceof Error ? err.message : String(err)}`, [wsConfig.workspaceToken]));
  }

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '');
    signal.removeEventListener('abort', onAbort);
    let detail = errText.slice(0, 300);
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error) detail = parsed.error;
      else if (parsed?.confirm?.title) detail = `${parsed.confirm.title}：${parsed.confirm.detail || ''}`;
    } catch {
      // Keep raw error text.
    }
    throw new Error(redactSecrets(`Clab 返回 HTTP ${res.status}：${detail}`, [wsConfig.workspaceToken]));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let clabSessionId = body.sessionId ?? null;
  let printedAnyText = false;
  let noDispatch = false;
  let groupDone = false;
  let executionObserved = false;
  const blocks = new Map();
  const runState = new Map();
  const agentRounds = new Map();
  const queuedRunIds = [];
  const pendingNotes = [];
  let streamingRunId = null;
  const permissionTasks = [];

  const emitText = (text, messageId = 'clab-msg') => {
    if (!text) return;
    printedAnyText = true;
    onUpdate({
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    });
  };

  const emitNote = text => {
    if (!text) return;
    const prefix = printedAnyText ? '\n\n' : '';
    emitText(`${prefix}> **Clab**：${text}\n\n`, `clab-note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  };

  const flushPendingNotes = () => {
    while (pendingNotes.length > 0) emitNote(pendingNotes.shift());
  };

  const emitRunHeader = run => {
    if (!isGroup || !run || run.headerEmitted) return;
    run.headerEmitted = true;
    const label = displayNameForAgent(run.agentId);
    const roundSuffix = run.round > 1 ? ` · 第 ${run.round} 轮` : '';
    const phaseSuffix = run.phase && !['work', 'direct'].includes(run.phase) ? ` · ${run.phase}` : '';
    const prefix = printedAnyText ? '\n\n---\n\n' : '';
    emitText(`${prefix}### ${label}${run.model ? ` · \`${run.model}\`` : ''}${roundSuffix}${phaseSuffix}\n\n`, `hdr-${run.runId}`);
  };

  const ensureRun = (runId, agentId, model, meta = {}) => {
    if (!runId) return null;
    let run = runState.get(runId);
    if (!run) {
      const aid = agentId || 'agent';
      const round = Number.isInteger(meta.round) && meta.round > 0
        ? meta.round
        : (agentRounds.get(aid) || 0) + 1;
      agentRounds.set(aid, Math.max(agentRounds.get(aid) || 0, round));
      run = {
        runId,
        agentId: aid,
        model: model || '',
        round,
        phase: typeof meta.phase === 'string' ? meta.phase : '',
        headerEmitted: false,
        finished: false,
        bufferedUpdates: [],
      };
      runState.set(runId, run);
      if (isGroup) {
        if (!streamingRunId) {
          flushPendingNotes();
          streamingRunId = runId;
          emitRunHeader(run);
        } else if (streamingRunId !== runId) {
          queuedRunIds.push(runId);
        }
      }
    } else {
      if (model && !run.model) run.model = model;
      if (typeof meta.phase === 'string' && meta.phase && !run.phase) run.phase = meta.phase;
    }
    return run;
  };

  const dispatchForRun = (runId, update) => {
    if (!isGroup || !runId || !runState.has(runId) || runId === streamingRunId) {
      if (isGroup && runId && runState.has(runId)) emitRunHeader(runState.get(runId));
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.text) printedAnyText = true;
      onUpdate(update);
      return;
    }
    runState.get(runId).bufferedUpdates.push(update);
  };

  const advanceGroupQueue = (forceAll = false) => {
    if (!isGroup) return;
    streamingRunId = null;
    flushPendingNotes();
    while (queuedRunIds.length > 0) {
      const nextId = queuedRunIds.shift();
      const nextRun = runState.get(nextId);
      if (!nextRun) continue;
      streamingRunId = nextId;
      emitRunHeader(nextRun);
      for (const u of nextRun.bufferedUpdates) {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) printedAnyText = true;
        onUpdate(u);
      }
      nextRun.bufferedUpdates.length = 0;
      if (nextRun.finished || forceAll) {
        streamingRunId = null;
        flushPendingNotes();
        continue;
      }
      break;
    }
  };

  const emittedErrorsByRun = new Map();
  const formatExternalError = rawMsg => {
    let cleaned = redactSecrets(String(rawMsg ?? '').trim(), [wsConfig.workspaceToken]);
    if (/401\s+Unauthorized/i.test(cleaned) && /api\.openai\.com/i.test(cleaned) && /invalid_api_key/i.test(cleaned)) {
      cleaned += '\n\n> **建议修复**：外部 Clab 隔离审阅模式未继承 `~/.codex/config.toml` 中的自定义中转 `base_url` / `model_provider`，导致自定义 Key 被发往 `api.openai.com`。请在对话设置中将引擎切换为 **Native ACP Engine (内置执行引擎)** 即可正常使用自定义 Codex 配置与全员多智能体协作。';
    }
    return cleaned;
  };
  const shouldEmitError = (runId, rawMsg) => {
    const key = runId || '__global__';
    const norm = String(rawMsg ?? '').trim();
    if (!norm) return false;
    let seen = emittedErrorsByRun.get(key);
    if (!seen) {
      seen = new Set();
      emittedErrorsByRun.set(key, seen);
    }
    if (seen.has(norm)) return false;
    seen.add(norm);
    return true;
  };

  const handleFrame = frame => {
    if (!frame || typeof frame !== 'object') return;
    const type = frame.type;
    if (type === 'done') groupDone = noDispatch && frame.teamCompleted === false && !frame.pendingHumanReview;
    if (frame.runId || type === 'run_start' || type === 'run_end' || type === 'turn_done' || type === 'permission_request' ||
        type === 'error' || type?.startsWith('block_')) executionObserved = true;

    if (type === 'group_init' && typeof frame.sessionId === 'string') {
      clabSessionId = frame.sessionId;
      onSessionId?.(clabSessionId);
      return;
    }

    if (type === 'run_start') {
      if (typeof frame.runId === 'string' && frame.runId) activeRunIds.add(frame.runId);
      if (typeof frame.sessionId === 'string' && frame.sessionId) {
        clabSessionId = frame.sessionId;
        onSessionId?.(clabSessionId);
      }
      if (frame.runId) {
        ensureRun(frame.runId, frame.agentId || 'agent', frame.modelEffective || frame.model || '', {
          phase: frame.phase,
          round: frame.round,
        });
      }
      return;
    }

    if (type === 'group_review' && typeof frame.agentId === 'string') {
      const noteText = `${displayNameForAgent(frame.agentId)} 正在执行独立验收审查`;
      if (isGroup && streamingRunId) pendingNotes.push(noteText);
      else emitNote(noteText);
      return;
    }

    if (type === 'group_note' && typeof frame.text === 'string' && frame.text.trim()) {
      const noteText = frame.text.trim();
      if (noteText === '没有符合本轮权限要求的执行成员，未派发任务。') noDispatch = true;
      if (isGroup && streamingRunId) pendingNotes.push(noteText);
      else emitNote(noteText);
      return;
    }

    if (type === 'block_open' && frame.block) {
      const b = frame.block;
      const runId = frame.runId || null;
      blocks.set(b.id, { ...b, runId });
      if (b.type === 'text' && typeof b.text === 'string' && b.text) {
        dispatchForRun(runId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: b.id,
          content: { type: 'text', text: b.text },
        });
      } else if (b.type === 'note' && typeof b.text === 'string' && b.text.trim()) {
        dispatchForRun(runId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: b.id,
          content: { type: 'text', text: `\n\n> ${b.text.trim()}\n\n` },
        });
      } else if (b.type === 'error' && typeof b.message === 'string' && b.message.trim()) {
        if (shouldEmitError(runId, b.message)) {
          dispatchForRun(runId, {
            sessionUpdate: 'agent_message_chunk',
            messageId: b.id,
            content: { type: 'text', text: `\n\n**Clab 错误**：${formatExternalError(b.message)}\n` },
          });
        }
      } else if (b.type === 'tool') {
        const toolCallId = String(b.toolId || b.id);
        dispatchForRun(runId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: String(b.name || 'Clab tool'),
          name: String(b.name || 'Clab tool'),
          kind: mapToolKind(b.name),
          status: b.status === 'completed' ? 'completed' : b.status === 'failed' ? 'failed' : 'in_progress',
          ...(b.input && typeof b.input === 'object' ? { rawInput: b.input } : {}),
        });
      }
      return;
    }

    if (type === 'block_delta') {
      const b = blocks.get(frame.blockId);
      if (!b) return;
      const runId = frame.runId || b.runId || null;
      if (b.type === 'text' && frame.channel === 'text' && typeof frame.delta === 'string') {
        dispatchForRun(runId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: b.id,
          content: { type: 'text', text: frame.delta },
        });
      } else if (b.type === 'tool' && frame.channel === 'output' && typeof frame.delta === 'string') {
        b.output = (b.output || '') + frame.delta;
      }
      return;
    }

    if (type === 'block_patch') {
      const b = blocks.get(frame.blockId);
      if (!b || !frame.patch || typeof frame.patch !== 'object') return;
      Object.assign(b, frame.patch);
      if (b.type === 'tool') {
        const toolCallId = String(b.toolId || b.id);
        const status = b.status === 'completed' ? 'completed' : b.status === 'failed' || b.isError ? 'failed' : 'in_progress';
        dispatchForRun(frame.runId || b.runId || null, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: String(b.name || 'Clab tool'),
          status,
          ...(b.input && typeof b.input === 'object' ? { rawInput: b.input } : {}),
        });
      }
      return;
    }

    if (type === 'block_close') {
      const b = blocks.get(frame.blockId);
      if (!b) return;
      if (b.type === 'tool') {
        const toolCallId = String(b.toolId || b.id);
        const failed = frame.state === 'error' || frame.state === 'cancelled' || b.isError;
        dispatchForRun(frame.runId || b.runId || null, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: String(b.name || 'Clab tool'),
          status: failed ? 'failed' : 'completed',
        });
      }
      return;
    }

    if (type === 'permission_request') {
      permissionTasks.push(forwardPermissionToRho(wsConfig, frame, requestPermission, signal));
      return;
    }

    if (type === 'error' && typeof frame.message === 'string' && frame.message.trim()) {
      const errRunId = frame.runId || streamingRunId || null;
      if (shouldEmitError(errRunId, frame.message)) {
        const prefix = printedAnyText ? '\n\n' : '';
        emitText(`${prefix}**Clab 错误**：${formatExternalError(frame.message)}\n`, 'clab-err');
      }
      return;
    }

    if (type === 'run_end') {
      if (typeof frame.runId === 'string') {
        activeRunIds.delete(frame.runId);
        const run = runState.get(frame.runId);
        if (run) run.finished = true;
        if (isGroup && frame.runId === streamingRunId) advanceGroupQueue(false);
      }
      if (typeof frame.tokens === 'number' && frame.tokens > 0) {
        onUpdate({
          sessionUpdate: 'usage_update',
          used: frame.tokens,
          size: Math.max(frame.tokens * 2, 128000),
          ...(typeof frame.cost === 'number' ? { cost: { amount: frame.cost, currency: 'USD' } } : {}),
        });
      }
      return;
    }

    if (type === 'turn_done' && typeof frame.runId === 'string') {
      activeRunIds.delete(frame.runId);
      const run = runState.get(frame.runId);
      if (run) run.finished = true;
      if (isGroup && frame.runId === streamingRunId) advanceGroupQueue(false);
    }
  };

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
          } catch {
            // Invalid data could hide a run or a tool call. Never replay such a stream.
            executionObserved = true;
          }
        }
      }
    }
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        try { handleFrame(JSON.parse(line.slice(5).trim())); } catch { executionObserved = true; }
      }
    }
    if (isGroup) advanceGroupQueue(true);
  } catch (err) {
    if (signal.aborted) {
      return { stopReason: 'cancelled', clabSessionId };
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
    await Promise.allSettled(permissionTasks);
  }

  return {
    stopReason: signal.aborted ? 'cancelled' : 'end_turn',
    clabSessionId,
    confirmedNotDispatched: isGroup && groupDone && noDispatch && !executionObserved && !signal.aborted,
  };
}

/**
 * Fallback execution via Clab A2A v1.0 when Clab Desktop Workspace API is unavailable
 * (e.g., headless/remote Clab node).
 */
export async function runA2AFallbackTurn({ target, userText, cwd, signal, onUpdate }) {
  const cfg = await loadConfig();
  const emit = text => onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-a2a', content: { type: 'text', text } });

  if (target.kind === 'kb') {
    const kb = await queryKnowledgeViaA2A(cfg, { query: userText, scope: 'all', limit: 8 });
    emit(formatKnowledgeMarkdown(kb));
    return { stopReason: 'end_turn' };
  }

  if (target.kind === 'group') {
    const modeMap = {
      broadcast: 'compare',
      'blind-review': 'blind-review',
      review: 'review',
      'ai-cross': 'cross-check',
      discussion: 'debate',
      debate: 'debate',
      relay: 'compare',
      leader: 'compare',
      supervisor: 'compare',
      dispatch: 'compare',
    };
    const teamMode = modeMap[target.orchestration] || 'compare';
    const plan = buildTeamJobs({
      mode: teamMode,
      prompt: userText,
      projectRoot: cwd,
      agents: target.agentIds,
      fallbackAgents: cfg.defaultAgents ?? [cfg.agentId],
      defaultModel: cfg.defaultModel,
    });
    const submitted = await Promise.allSettled(
      plan.jobs.map(job => submitAgentTask(cfg, { prompt: job.prompt, title: job.title, projectRoot: cwd, agentId: job.agentId, model: job.model ?? undefined })),
    );
    const handles = plan.jobs.map((job, idx) => ({ job, res: submitted[idx] })).filter(x => x.res.status === 'fulfilled');
    const taskIds = handles.map(h => h.res.value.taskId);
    let statuses = new Map();
    for (let round = 0; round < 15 && !signal.aborted; round += 1) {
      const polled = await waitForTasksBatch(cfg, taskIds, 18000);
      statuses = polled.statuses;
      const done = taskIds.every(id => statuses.get(id)?.terminal);
      if (done) break;
    }
    if (signal.aborted) return { stopReason: 'cancelled' };
    for (const h of handles) {
      const st = statuses.get(h.res.value.taskId);
      emit(`### ${h.job.displayName} (${h.job.vendor})\n\n${st?.text || st?.error || `状态：${st?.state || 'unknown'}`}\n\n`);
    }
    return { stopReason: 'end_turn' };
  }

  const prompt = buildPlanPrompt({ prompt: userText, projectRoot: cwd, focus: 'plan' });
  const sub = await submitAgentTask(cfg, { prompt, projectRoot: cwd, agentId: target.agentIds[0] || cfg.agentId });
  let latest = sub;
  for (let round = 0; round < 15 && !signal.aborted; round += 1) {
    if (latest.terminal) break;
    latest = await waitForTask(cfg, sub.taskId, 18000);
  }
  if (signal.aborted) return { stopReason: 'cancelled' };
  emit(latest.text || latest.error || `Clab 任务状态：${latest.state}`);
  return { stopReason: 'end_turn' };
}

/**
 * Orchestrates a complete ACP `session/prompt` turn for one Clab session.
 */
export async function executeClabPrompt({
  session,
  promptBlocks,
  signal,
  onUpdate,
  requestPermission,
}) {
  const { userText, rhoContext } = parseRhoPrompt(promptBlocks);
  const directive = parseSlashDirective(userText);

  if (directive.command === 'status') {
    const text = await formatLiveStatusReport();
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-status', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  if (directive.command === 'agents') {
    const text = await formatLiveRosterReport();
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-agents', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  if (directive.command === 'board') {
    const text = await formatLiveBoardReport({ engine: session.config.engine, cwd: session.cwd });
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-board', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  if (directive.command === 'verify') {
    const text = directive.body
      ? await formatLiveEvidenceVerifyReport(directive.body, { engine: session.config.engine, cwd: session.cwd })
      : '请输入需要核验的论文论断或引文，例如：`/verify 森林更新速率随海拔升高而下降`';
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-verify', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  if (directive.command === 'experiment') {
    const sub = (directive.body || 'status').trim().toLowerCase();
    let text;
    try {
      if (sub === 'validate') {
        const v = await validateExperimentManifest(session.cwd);
        text = [
          `### 本地实验 DAG 校验（\`${v.manifestPath}\`）`,
          `- **状态**：${v.valid ? '通过' : '未通过'} · 输入数据 \`${v.dataCount}\` 个 · 步骤 \`${v.stepCount}\` 步`,
          ...v.order.map((s, i) => `  ${i + 1}. \`${s.id}\` (\`${s.script}\`) → ${s.outputs.map(o => `\`[[${o.citationId}]]\` ${o.path}`).join(', ')}`),
          ...(v.missingFiles.length ? [`- **缺失文件**：${v.missingFiles.join('、')}`] : []),
          ...(v.runtimeErrors.length ? [`- **运行时缺失**：${v.runtimeErrors.join('；')}`] : []),
        ].join('\n');
      } else if (sub === 'run' || sub === 'full') {
        const res = await launchExperimentDag({ projectRoot: session.cwd, mode: sub === 'full' ? 'full' : 'dependency' });
        text = res.status === 'completed'
          ? [
              `### 实验 DAG 执行完成（\`${res.runId}\` · mode=\`${res.mode}\`）`,
              `- 共 \`${res.summary.totalSteps}\` 步：执行 \`${res.summary.ranSteps}\` 步 · 缓存命中 \`${res.summary.cachedSteps}\` 步 · 产物 \`${res.summary.artifactCount}\` 个 · 耗时 \`${(res.summary.durationMs / 1000).toFixed(1)}s\``,
              ...(res.artifacts || []).map(a => `  - **[[${a.citationId}]]** \`${a.path}\` (${a.kind}, ${a.cached ? 'cached' : 'ran'}, SHA-256 \`${a.version.slice(0, 12)}\`)`),
            ].join('\n')
          : res.note || `实验 DAG \`${res.runId}\` 正在后台运行中（${res.completedSteps || 0}/${res.totalSteps}）。`;
      } else {
        const st = await getExperimentStatus(session.cwd);
        text = !st.manifestExists
          ? `当前工作区尚未创建 \`${st.manifestPath}\`。声明数据输入与 R/Python 步骤后，可运行 \`/experiment validate\` 或 \`/experiment run\` 进行 SHA-256 增量缓存复现。`
          : [
              `### 可复现实验 DAG 状态（\`${st.manifestPath}\`）`,
              st.latest
                ? `- **最近运行**：\`${st.latest.runId}\`（${st.latest.completedAt}）· 执行 ${st.latest.summary?.ranSteps ?? 0} / 缓存 ${st.latest.summary?.cachedSteps ?? 0} 步 · 产物 ${st.latest.summary?.artifactCount ?? 0} 个`
                : '- 尚未运行过，可输入 `/experiment validate` 或 `/experiment run`。',
              ...(st.latest?.artifacts || []).slice(0, 10).map(a => `  - **[[${a.citationId}]]** \`${a.path}\` (${a.kind}, SHA-256 \`${a.version.slice(0, 12)}\`)`),
            ].join('\n');
      }
    } catch (err) {
      text = `实验 DAG 操作失败：${err instanceof Error ? err.message : String(err)}`;
    }
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-exp', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  if (directive.command === 'research') {
    const q = directive.body.trim();
    const text = !q
      ? '请输入深度研究问题，例如：`/research 临床预测模型外部验证的校准评估方法与证据缺口`'
      : await startStandaloneDeepResearch({
          prompt: q,
          projectRoot: session.cwd,
          answerLanguage: session.config.answer_language || 'auto',
        }).then(r => `### 已启动自主深度研究（\`${r.sessionId}\`）\n\n- **参与成员**：${r.members.join(' + ')}\n- **当前阶段**：\`${r.currentPhase}\`\n- ${r.note}`);
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-research', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }

  const wantEngine = session.config.engine || 'auto';
  const usesNativeOnlyFeature =
    session.config.engine === 'standalone'
    || session.config.engine === 'auto'
    || Boolean(directive.continuousOverride)
    || (session.config.continuous_mode && session.config.continuous_mode !== 'off')
    || session.config.permission === 'autoReview'
    || session.config.permission === 'fullAccess'
    || session.config.reasoning_effort === 'persistent'
    || session.config.reasoning_effort === 'ultra'
    || session.config.mode === 'review'
    || session.config.mode === 'blind-review';
  const roster = await discoverClabRoster({
    engine: wantEngine,
    preferStandalone: wantEngine !== 'clab' && usesNativeOnlyFeature,
  });
  const wsConfig = roster.wsConfig;
  const effectiveText = directive.body || userText;

  if (directive.command === 'kb' || session.config.model === 'kb:all') {
    if (!effectiveText) {
      onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-kb-hint', content: { type: 'text', text: '请输入要检索的关键词，例如：`/kb 临床试验 敏感性分析`' } });
      return { stopReason: 'end_turn' };
    }
    const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
    const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
    const zUrl = resolveZoteroMcpUrl(dispCfg.zoteroMcpUrl);
    let result = null;
    if (wantEngine !== 'standalone' && wsConfig?.workspaceUrl) {
      result = await fetchWorkspaceKnowledgeQuery(wsConfig, { query: effectiveText, scope: 'all', kbScope: 'workspace', limit: 8 }).catch(() => null);
    }
    if (!result && zUrl) {
      const zRes = await queryZoteroKnowledge({ url: zUrl, query: effectiveText, scope: 'all', limit: 8 }).catch(() => null);
      if (zRes) {
        const localRes = await queryStandaloneKb({ query: effectiveText, scope: 'all', limit: 4, projectRoot: session.cwd, autoBootstrap: false }).catch(() => ({ hits: [] }));
        const extra = (localRes.hits || []).filter(h => h.source !== 'paper');
        result = { ...zRes, hits: [...(zRes.hits || []), ...extra].slice(0, 8) };
      }
    }
    if (!result && wantEngine !== 'standalone') {
      result = await loadConfig().then(cfg => queryKnowledgeViaA2A(cfg, { query: effectiveText, scope: 'all', limit: 8 })).catch(() => null);
    }
    if (!result) {
      result = await queryStandaloneKb({ query: effectiveText, scope: 'all', limit: 8, projectRoot: session.cwd });
    }
    onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-kb', content: { type: 'text', text: formatKnowledgeMarkdown(result) } });
    return { stopReason: 'end_turn' };
  }

  // Keep Rho's internal background GraphSynthesizer fast and single-agent instead of spawning
  // redundant multi-agent group chats in `state/graph-synthesizer`.
  const isInternalGraphSynthesizer =
    path.basename(session.cwd || '').toLowerCase() === 'graph-synthesizer'
    && /^Synthesize the causal Inquiry Web\b/i.test(effectiveText);
  if (isInternalGraphSynthesizer && wsConfig?.workspaceUrl && roster.live) {
    const pick = roster.readyAgents.find(a => a.id === 'codex') || roster.readyAgents[0];
    if (pick) {
      const perm = pick.permissionModes?.includes('plan') ? 'plan' : 'default';
      const res = await streamClabWorkspaceTurn({
        wsConfig,
        endpoint: '/api/chat',
        isGroup: false,
        signal,
        onUpdate,
        requestPermission,
        body: {
          message: effectiveText,
          cwd: session.cwd,
          agentId: pick.id,
          permissionMode: perm,
        },
      });
      return { stopReason: res.stopReason };
    }
  }

  const inferredTeamMode = !directive.command && session.config.mode === 'direct'
    ? detectTeamIntent(effectiveText)
    : null;
  const effectiveModeOverride = directive.modeOverride ?? inferredTeamMode;
  const target = resolveTargetFromConfig(session.config, roster, effectiveModeOverride);
  const systemPrompt = rhoContext
    ? `${rhoContext}\n\n[Clab in Rho] 当前对话运行在 Rho 工作区目录 ${session.cwd} 内，请基于项目实际文件与工具核验结果作答。`
    : undefined;

  if (wsConfig?.workspaceUrl && roster.live) {
    const route = await planWorkspaceTurn({ target, roster, session, text: effectiveText });
    if (signal.aborted) return { stopReason: 'cancelled' };
    const notify = text => onUpdate({
      sessionUpdate: 'agent_message_chunk', messageId: 'clab-routing',
      content: { type: 'text', text: `> **Clab**：${text}\n\n` },
    });
    if (inferredTeamMode && route.kind === 'group') {
      notify(`已自动拉起多智能体团队（${route.ids.map(displayNameForAgent).join(' + ')} · 模式：${route.orchestration}）进行相互沟通。`);
    }
    if (route.notes.length) notify(route.notes.join(''));
    const common = {
      message: route.message,
      cwd: session.cwd,
      permissionMode: route.permission,
      ...(route.effort ? { reasoningEffort: route.effort } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
    };
    let agentId = route.ids[0];
    if (route.kind === 'group') {
      const res = await streamClabWorkspaceTurn({
        wsConfig,
        endpoint: '/api/group-chat',
        isGroup: true,
        signal,
        onUpdate,
        requestPermission,
        onSessionId: id => {
          session.groupClabSessionId = id;
          if (!route.replyTarget) session.groupClabAgentIds = route.ids;
        },
        body: {
          ...common,
          ...(route.sessionId ? { sessionId: route.sessionId } : {}),
          ...(route.replyTarget ? { replyTarget: route.replyTarget } : {}),
          agentIds: route.ids,
          orchestration: route.orchestration,
        },
      });
      // A race between roster lookup and admission can leave the worker pool
      // empty. Retry only a *confirmed zero-dispatch* at most once. A timeout,
      // dropped stream, tool request or partial answer is never replayed.
      if (!res.confirmedNotDispatched || route.replyTarget || !['dispatch', 'leader', 'relay'].includes(route.orchestration)) {
        return { stopReason: res.stopReason };
      }
      const refreshed = await discoverClabRoster({ wsConfig });
      if (signal.aborted) return { stopReason: 'cancelled' };
      agentId = route.ids.find(id => refreshed.live && canDispatch(refreshed.allAgents.find(a => a.id === id), route.permission));
      if (!agentId) throw new Error('Clab 未派发任务，原团队暂无满足本轮权限的可用成员。请用 /agents 查看状态。');
      notify(`已确认上一轮未执行，改由 ${displayNameForAgent(agentId)} 单独回复。`);
    }

    const res = await streamClabWorkspaceTurn({
      wsConfig,
      endpoint: '/api/chat',
      isGroup: false,
      signal,
      onUpdate,
      requestPermission,
      onSessionId: id => {
        session.directClabSessionId = id;
        session.directClabAgentId = agentId;
      },
      body: {
        ...common,
        ...(route.kind === 'direct' && route.sessionId ? { sessionId: route.sessionId } : {}),
        message: effectiveText,
        agentId,
      },
    });
    return { stopReason: res.stopReason };
  }

  // Standalone Built-in Native ACP Orchestration Engine
  if (roster.standaloneLive && roster.standaloneAgents?.length > 0 && (wantEngine === 'standalone' || !roster.live)) {
    const byId = new Map(roster.standaloneAgents.map(a => [a.id, a]));
    const rawCfgForTurn = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
    const dispCfgForTurn = sanitizeConfigForDisplay(rawCfgForTurn.raw, configPath());
    const permissionMode = normalizePermissionMode(session.config.permission || dispCfgForTurn.defaultPermission || 'default', 'default');
    const reasoningEffort = normalizeEffortLevel(session.config.reasoning_effort || dispCfgForTurn.defaultEffort || 'auto', 'auto');
    const answerLanguage = session.config.answer_language && session.config.answer_language !== 'auto'
      ? session.config.answer_language
      : (dispCfgForTurn.answerLanguage || 'auto');
    const autoVerify = Boolean(dispCfgForTurn.autoVerify || permissionMode === 'autoReview');
    const continuousMode = normalizeContinuousMode(
      directive.continuousOverride || session.config.continuous_mode || dispCfgForTurn.defaultContinuousMode || 'off',
      { reasoningEffort, permissionMode },
    );
    const maxContinuousCycles = resolveMaxContinuousCycles();
    if (!(session.approvedPermissions instanceof Set)) session.approvedPermissions = new Set();
    if (!(session.referencedPaths instanceof Set)) session.referencedPaths = new Set();
    for (const p of extractExplicitPathsFromText(effectiveText)) session.referencedPaths.add(p);
    const promptReferencedPaths = [...session.referencedPaths];

    const emitStatusNote = (label, text) => {
      if (!text) return;
      onUpdate({
        sessionUpdate: 'agent_message_chunk',
        messageId: `sa-status-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        content: { type: 'text', text: `\n\n> **${label}**：${text}\n\n` },
      });
    };

    const pickIndependentReviewers = primaryAgent => {
      const primaryVendor = resolveAgentVendor(primaryAgent.id, primaryAgent.defaultModel);
      const crossVendor = roster.standaloneAgents.filter(
        a => a.id !== primaryAgent.id && resolveAgentVendor(a.id, a.defaultModel) !== primaryVendor,
      );
      const sameVendor = roster.standaloneAgents.filter(
        a => a.id !== primaryAgent.id && resolveAgentVendor(a.id, a.defaultModel) === primaryVendor,
      );
      const list = [...crossVendor, ...sameVendor];
      return list.length > 0 ? list : [primaryAgent];
    };

    const runIndependentReadOnlyAudit = async ({ primaryAgent, goalText, deliverableText, cycleTag = '' }) => {
      const candidates = pickIndependentReviewers(primaryAgent);
      const tag = cycleTag ? ` · ${cycleTag}` : '';
      const errors = [];
      for (const reviewer of candidates) {
        if (signal?.aborted) break;
        const reviewerModel = formatModelLabel(reviewer.defaultModel);
        const auditPrompt = [
          `你是「自动审查模式」的独立只读审查者（${reviewer.name}）。`,
          '严格保持只读，逐项核查下方交付结果与工作区实际变更是否忠实满足用户目标、是否存在逻辑/统计/代码缺陷、未验证推断或遗漏边界。',
          '请尽量直接基于下方交付材料和少量关键核验给出清晰中文审查结论，务必输出面向用户的完整正文。',
          '仅在关键验收点均充分通过时给 pass；若存在明确需修复问题给 issues 并逐条列出可执行的修改点。',
          '请在末尾输出一行 JSON：`{"verdict":"pass|issues|unverified","summary":"一句核心结论与关键缺陷或通过依据"}`。',
          '',
          `【原始目标】\n${goalText}`,
          '',
          `【待审查产出】\n${String(deliverableText || '').slice(0, 6000)}`,
        ].join('\n');
        let headerEmitted = false;
        const emitAuditHeader = () => {
          if (headerEmitted) return;
          headerEmitted = true;
          onUpdate({
            sessionUpdate: 'agent_message_chunk',
            messageId: `hdr-audit-${reviewer.id}-${Date.now()}`,
            content: {
              type: 'text',
              text: `\n\n---\n\n### 自动审查 · ${displayNameForAgent(reviewer.id)}${reviewerModel ? ` · \`${reviewerModel}\`` : ''}${tag}\n\n`,
            },
          });
        };
        try {
          // Do NOT emit raw `onToolEvent` frames during background read-only audit, so Rho's
          // TurnView never collapses the primary Agent/Team's full deliverable above it!
          const auditRes = await runLocalAcpTurn({
            agent: reviewer,
            cwd: session.cwd,
            prompt: systemPrompt ? `${systemPrompt}\n\n${auditPrompt}` : auditPrompt,
            permissionMode: 'plan',
            reasoningEffort,
            answerLanguage,
            signal,
            onTextDelta: (delta, msgId) => {
              if (!delta) return;
              emitAuditHeader();
              onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: msgId || `sa-audit-${reviewer.id}`, content: { type: 'text', text: delta } });
            },
            onPermission: requestPermission,
            sessionGrants: session.approvedPermissions,
            promptReferencedPaths,
          });
          if (!headerEmitted && auditRes?.text) {
            emitAuditHeader();
            onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: `sa-audit-${reviewer.id}-final`, content: { type: 'text', text: auditRes.text } });
          }
          return auditRes;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${displayNameForAgent(reviewer.id)}: ${msg}`);
        }
      }
      const combined = errors.join('；') || '无可用独立审查成员';
      emitStatusNote('自动审查', `独立审查未能完成（${combined}），以上已生成的交付结果保持完整。`);
      return { text: '{"verdict":"unverified","summary":"自动审查调用异常"}', error: combined };
    };

    // Single-agent fast path for GraphSynthesizer or direct mode
    if (isInternalGraphSynthesizer || target.kind === 'direct') {
      const chosenId = isInternalGraphSynthesizer
        ? (byId.has('codex') ? 'codex' : roster.standaloneAgents[0].id)
        : (target.agentIds.find(id => byId.has(id)) || roster.standaloneAgents[0].id);
      const agent = byId.get(chosenId);

      const executeSingleAttempt = async (promptText, msgPrefix = `sa-${agent.id}`) => {
        const res = await runLocalAcpTurn({
          agent,
          cwd: session.cwd,
          prompt: systemPrompt ? `${systemPrompt}\n\n${promptText}` : promptText,
          permissionMode: isInternalGraphSynthesizer ? 'plan' : permissionMode,
          reasoningEffort,
          answerLanguage: isInternalGraphSynthesizer ? 'auto' : answerLanguage,
          signal,
          onRecovery: rec => {
            if (rec?.notice) emitStatusNote('执行引擎', rec.notice);
          },
          onTextDelta: (delta, msgId) =>
            onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: msgId || msgPrefix, content: { type: 'text', text: delta } }),
          onToolEvent: u => onUpdate(u),
          onPermission: requestPermission,
          sessionGrants: session.approvedPermissions,
          promptReferencedPaths,
        });
        if (res.tokens > 0) {
          onUpdate({
            sessionUpdate: 'usage_update',
            used: res.tokens,
            size: Math.max(res.tokens * 2, 128000),
            ...(typeof res.cost === 'number' ? { cost: { amount: res.cost, currency: 'USD' } } : {}),
          });
        }
        return res;
      };

      if (!isInternalGraphSynthesizer && continuousMode !== 'off') {
        const requireVerify = continuousMode === 'until-verified' || permissionMode === 'autoReview';
        emitStatusNote(
          '持续任务模式',
          `已启动自主持续推进循环（成员：${displayNameForAgent(agent.id)} · 上限 ${maxContinuousCycles} 阶段${requireVerify ? ' · 完成后强制自动审查验收' : ''}），将持续推进直到任务完成。`,
        );
        const loopRes = await runContinuousTaskLoop({
          originalPrompt: effectiveText,
          maxCycles: maxContinuousCycles,
          requireVerify,
          signal,
          onProgress: ev => {
            if (ev.type === 'cycle_start' && ev.cycle > 1) {
              emitStatusNote('持续任务模式', `自动进入第 ${ev.cycle}/${ev.maxCycles} 阶段，承接前序进度继续推进…`);
            } else if (ev.type === 'cycle_error') {
              emitStatusNote('持续任务模式', `第 ${ev.cycle} 阶段发生异常（${ev.error}）${ev.consecutiveStalls < 2 ? '，准备自动修复并续跑…' : '，连续失败已停止。'}`);
            } else if (ev.type === 'verify_end') {
              const v = ev.verdict?.verdict || 'unverified';
              emitStatusNote(
                '自动审查验收',
                v === 'pass'
                  ? `验收通过（pass）${ev.verdict?.summary ? `：${ev.verdict.summary}` : ''}`
                  : v === 'issues'
                    ? `发现待修缺陷，将自动带回下一阶段修复：${ev.verdict?.summary || '详见上方审查意见'}`
                    : '审查已记录（未报告阻塞缺陷）。',
              );
            } else if (ev.type === 'blocked') {
              emitStatusNote('持续任务模式', `任务在第 ${ev.cycle} 阶段需要您确认后继续：${ev.detail || '请查看上方说明'}`);
            } else if (ev.type === 'stalled') {
              emitStatusNote('持续任务模式', '连续 2 个阶段未产生新进展，已自动停止以避免空转。');
            }
          },
          executeCycle: ({ cycle, prompt: cyclePrompt }) =>
            executeSingleAttempt(cyclePrompt, `sa-${agent.id}-c${cycle}`),
          verifyCycle: ({ cycle, summary, lastOutput }) =>
            runIndependentReadOnlyAudit({
              primaryAgent: agent,
              goalText: effectiveText,
              deliverableText: lastOutput || summary,
              cycleTag: `阶段 ${cycle}`,
            }),
        });
        if (!signal.aborted && loopRes.reason === 'max-cycles') {
          emitStatusNote('持续任务模式', `已达到单轮安全上限（${loopRes.maxCycles} 阶段），请确认当前进展或继续追问推进。`);
        }
        return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
      }

      const res = await executeSingleAttempt(effectiveText);
      // Single-agent Auto-Review Mode: run read-only cross-vendor audit + one targeted rework if issues found
      if (!isInternalGraphSynthesizer && permissionMode === 'autoReview' && !signal.aborted && res.text) {
        const auditRes = await runIndependentReadOnlyAudit({
          primaryAgent: agent,
          goalText: effectiveText,
          deliverableText: res.text,
        });
        const verdict = parseReviewVerdict(auditRes?.text || '');
        if ((verdict.verdict === 'issues' || verdict.verdict === 'rework') && !signal.aborted) {
          emitStatusNote('自动审查模式', `审查发现待修问题，正在由 ${displayNameForAgent(agent.id)} 自动返工修正…`);
          onUpdate({
            sessionUpdate: 'agent_message_chunk',
            messageId: `hdr-rework-${Date.now()}`,
            content: { type: 'text', text: `\n\n---\n\n### 自动返工修正 · ${displayNameForAgent(agent.id)}\n\n` },
          });
          await executeSingleAttempt(
            `独立自动审查指出了以下问题，请仅针对列出的缺陷进行精准修复并验证结果：\n\n【独立审查意见】\n${auditRes.text}\n\n【原始目标】\n${effectiveText}`,
            `sa-${agent.id}-rework`,
          );
        }
      }
      return { stopReason: signal.aborted ? 'cancelled' : (res.stopReason || 'end_turn') };
    }

    // Multi-agent Standalone Team Orchestration (with clean per-runId non-interleaving streaming
    // and full error/tool/review visibility — NEVER leaves dangling blank headers!)
    const teamAgents = target.agentIds.map(id => byId.get(id)).filter(Boolean);
    const chosenAgents = teamAgents.length >= 2 ? teamAgents : roster.standaloneAgents.slice(0, 4);

    const runTeamOnce = async (turnPrompt, { cycleAutoVerify = autoVerify } = {}) => {
      const runState = new Map();
      const agentRounds = new Map();
      const queuedRunIds = [];
      const pendingNotes = [];
      let streamingRunId = null;
      let printedAnyText = false;

      const emitText = (text, messageId) => {
        if (!text) return;
        printedAnyText = true;
        onUpdate({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
      };
      const emitNote = text => {
        if (!text) return;
        emitText(`${printedAnyText ? '\n\n' : ''}> **Rho Team**：${text}\n\n`, `sa-note-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`);
      };
      const flushNotes = () => { while (pendingNotes.length > 0) emitNote(pendingNotes.shift()); };
      const emitHeader = run => {
        if (!run || run.headerEmitted) return;
        run.headerEmitted = true;
        const label = displayNameForAgent(run.agentId);
        const modelLabel = formatModelLabel(run.model);
        const roundTag = run.round > 1 ? ` · 第 ${run.round} 轮` : '';
        const phaseTag = run.phase && !['work', 'direct'].includes(run.phase) ? ` · ${run.phase}` : '';
        emitText(`${printedAnyText ? '\n\n---\n\n' : ''}### ${label}${modelLabel ? ` · \`${modelLabel}\`` : ''}${roundTag}${phaseTag}\n\n`, `hdr-${run.runId}`);
      };
      const ensureVisibleFallback = run => {
        if (!run || !run.headerEmitted || run.hasVisibleContent) return;
        run.hasVisibleContent = true;
        emitText('> ⚠️ 本环节未产生可见正文输出（可能被跳过或上游返回空响应）。\n\n', `empty-${run.runId}`);
      };
      const pushOrEmit = (runId, update, marksVisible = false) => {
        const run = runId ? runState.get(runId) : null;
        if (marksVisible && run) run.hasVisibleContent = true;
        if (!runId || runId === streamingRunId) {
          if (run) emitHeader(run);
          if (update.sessionUpdate === 'agent_message_chunk' && update.content?.text) printedAnyText = true;
          onUpdate(update);
        } else if (run) {
          run.buffered.push(update);
        }
      };
      const advance = (forceAll = false) => {
        if (streamingRunId) {
          const cur = runState.get(streamingRunId);
          if (cur?.finished) ensureVisibleFallback(cur);
        }
        streamingRunId = null;
        flushNotes();
        while (queuedRunIds.length > 0) {
          const nextId = queuedRunIds.shift();
          const nextRun = runState.get(nextId);
          if (!nextRun) continue;
          streamingRunId = nextId;
          emitHeader(nextRun);
          for (const u of nextRun.buffered) {
            if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) printedAnyText = true;
            onUpdate(u);
          }
          nextRun.buffered.length = 0;
          if (nextRun.finished || forceAll) {
            ensureVisibleFallback(nextRun);
            streamingRunId = null;
            flushNotes();
            continue;
          }
          break;
        }
      };

      const result = await runStandaloneTeam({
        agents: chosenAgents,
        orchestration: target.orchestration || 'discussion',
        prompt: turnPrompt,
        cwd: session.cwd,
        permissionMode,
        readOnlyGuard: permissionMode === 'plan',
        reasoningEffort,
        answerLanguage,
        autoVerify: cycleAutoVerify,
        sessionId: session.groupClabSessionId?.startsWith('rho-team-') ? session.groupClabSessionId : null,
        systemPrompt,
        signal,
        onPermission: requestPermission,
        sessionGrants: session.approvedPermissions,
        promptReferencedPaths,
        onFrame: frame => {
          if (frame.type === 'group_init' && frame.sessionId) {
            session.groupClabSessionId = frame.sessionId;
            session.groupClabAgentIds = chosenAgents.map(a => a.id);
          } else if (frame.type === 'group_note' && frame.text) {
            if (streamingRunId) pendingNotes.push(frame.text);
            else emitNote(frame.text);
          } else if (frame.type === 'group_review' && frame.agentId) {
            const note = `${displayNameForAgent(frame.agentId)} 正在执行独立只读审查验收…`;
            if (streamingRunId) pendingNotes.push(note);
            else emitNote(note);
          } else if (frame.type === 'run_start' && frame.runId) {
            const aid = frame.agentId || 'agent';
            const round = Number.isInteger(frame.round) ? frame.round : (agentRounds.get(aid) || 0) + 1;
            agentRounds.set(aid, Math.max(agentRounds.get(aid) || 0, round));
            const r = {
              runId: frame.runId,
              agentId: aid,
              model: formatModelLabel(frame.modelEffective || frame.model || ''),
              round,
              phase: frame.phase || '',
              headerEmitted: false,
              hasVisibleContent: false,
              finished: false,
              buffered: [],
            };
            runState.set(frame.runId, r);
            if (!streamingRunId) { flushNotes(); streamingRunId = frame.runId; emitHeader(r); }
            else if (streamingRunId !== frame.runId) queuedRunIds.push(frame.runId);
          } else if (frame.type === 'block_open' && frame.block?.type === 'text' && frame.block.text) {
            const u = { sessionUpdate: 'agent_message_chunk', messageId: frame.block.id, content: { type: 'text', text: frame.block.text } };
            pushOrEmit(frame.runId, u, true);
          } else if (frame.type === 'block_delta' && frame.channel === 'text' && frame.delta) {
            const u = { sessionUpdate: 'agent_message_chunk', messageId: frame.blockId, content: { type: 'text', text: frame.delta } };
            pushOrEmit(frame.runId, u, true);
          } else if (frame.type === 'block_open' && frame.block?.type === 'error' && frame.block.message) {
            const u = {
              sessionUpdate: 'agent_message_chunk',
              messageId: frame.block.id || `err-${frame.runId}`,
              content: { type: 'text', text: `> ⚠️ **执行失败**：${frame.block.message}\n\n` },
            };
            pushOrEmit(frame.runId, u, true);
          } else if (frame.type === 'block_open' && frame.block?.type === 'tool') {
            const b = frame.block;
            const u = {
              sessionUpdate: 'tool_call',
              toolCallId: String(b.toolId || b.id || `tool-${frame.runId}`),
              title: String(b.title || b.name || 'tool'),
              kind: b.kind || mapToolKind(b.name),
              ...(b.input !== undefined ? { rawInput: b.input } : {}),
              status: 'in_progress',
            };
            pushOrEmit(frame.runId, u, false);
          } else if (frame.type === 'block_close' && frame.blockId) {
            const u = {
              sessionUpdate: 'tool_call_update',
              toolCallId: String(frame.blockId),
              status: frame.state === 'error' ? 'failed' : 'completed',
            };
            pushOrEmit(frame.runId, u, false);
          } else if ((frame.type === 'run_end' || frame.type === 'turn_done') && frame.runId) {
            const r = runState.get(frame.runId);
            if (r) r.finished = true;
            if (frame.runId === streamingRunId) advance(false);
          }
        },
      });
      advance(true);
      if (result?.sessionId) session.groupClabSessionId = result.sessionId;
      const lastGood = [...(result?.turns || [])].reverse().find(t => t.text && !t.error);
      return { result, text: lastGood?.text || '' };
    };

    if (continuousMode !== 'off') {
      const requireVerify = continuousMode === 'until-verified' || permissionMode === 'autoReview';
      emitStatusNote(
        '持续任务模式',
        `多智能体团队已启用持续推进循环（上限 ${maxContinuousCycles} 阶段${requireVerify ? ' · 完成后强制自动审查验收' : ''}），将持续推进直到全部目标完成。`,
      );
      const loopRes = await runContinuousTaskLoop({
        originalPrompt: effectiveText,
        maxCycles: maxContinuousCycles,
        requireVerify,
        signal,
        onProgress: ev => {
          if (ev.type === 'cycle_start' && ev.cycle > 1) {
            emitStatusNote('持续任务模式', `团队自动进入第 ${ev.cycle}/${ev.maxCycles} 阶段，承接剩余任务继续推进…`);
          } else if (ev.type === 'blocked') {
            emitStatusNote('持续任务模式', `团队在第 ${ev.cycle} 阶段需要您确认后继续：${ev.detail || '请查看上方说明'}`);
          } else if (ev.type === 'stalled') {
            emitStatusNote('持续任务模式', '连续 2 个阶段未产生新进展，已自动停止。');
          }
        },
        executeCycle: ({ prompt: cyclePrompt }) =>
          runTeamOnce(cyclePrompt, { cycleAutoVerify: false }),
        verifyCycle: ({ cycle, summary, lastOutput }) =>
          runIndependentReadOnlyAudit({
            primaryAgent: chosenAgents[0],
            goalText: effectiveText,
            deliverableText: lastOutput || summary,
            cycleTag: `团队阶段 ${cycle}`,
          }),
      });
      if (!signal.aborted && loopRes.reason === 'max-cycles') {
        emitStatusNote('持续任务模式', `团队已达到单轮安全上限（${loopRes.maxCycles} 阶段），请确认当前成果或继续指令推进。`);
      }
      return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
    }

    await runTeamOnce(effectiveText, { cycleAutoVerify: autoVerify });
    return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
  }

  // Fallback to A2A v1.0 when Clab Desktop Workspace API is offline/unavailable.
  return runA2AFallbackTurn({ target, userText: effectiveText, cwd: session.cwd, signal, onUpdate });
}

export function createSessionId() {
  return `clab-${randomUUID()}`;
}
