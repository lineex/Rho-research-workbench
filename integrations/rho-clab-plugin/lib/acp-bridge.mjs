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
  probeWorkspace,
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

export const CLAB_ACP_VERSION = createRequire(import.meta.url)('../package.json').version;
const MAX_STORED_SESSIONS = 64;

export const CLAB_MODE_OPTIONS = Object.freeze([
  { value: 'direct', name: 'Auto / Direct', description: '单 Agent 直接对话；多 Agent 团队自动智能分派（dispatch）' },
  { value: 'broadcast', name: 'Compare (Broadcast)', description: '并行多方案对比：团队成员独立作答并横向对比' },
  { value: 'blind-review', name: 'Blind Review', description: '独立盲审：隔离原稿输入，多厂商独立评审' },
  { value: 'review', name: '3-Lens Review', description: '三维度评审：事实核查 / 结构逻辑 / 语言表达' },
  { value: 'ai-cross', name: 'Cross-Check', description: '跨厂商交叉复核：核验结论、公式与代码真伪' },
  { value: 'debate', name: 'Debate', description: '正反辩论与收敛：多轮质询暴露方案风险' },
  { value: 'relay', name: 'Relay', description: '接力协作：按顺序分工交接推进复杂任务' },
  { value: 'leader', name: 'Leader', description: '主控汇总：由主控拆解任务、调度执行并汇总' },
  { value: 'supervisor', name: 'Supervisor', description: '督导协作：主控拆解与定验收标准 → 成员执行 → 验收返工 → 汇总' },
]);

export const CLAB_PERMISSION_OPTIONS = Object.freeze([
  { value: 'default', name: 'Default (Ask)', description: '修改文件或执行命令前请求确认（通过 Rho 审批弹窗）' },
  { value: 'plan', name: 'Plan (Read-only)', description: '只读规划与分析模式，不修改工作区文件' },
  { value: 'acceptEdits', name: 'Accept edits', description: '自动批准工作区文件编辑' },
]);

export const CLAB_EFFORT_OPTIONS = Object.freeze([
  { value: 'auto', name: 'Auto', description: '跟随 Clab / Agent 默认思考深度' },
  { value: 'low', name: 'Low', description: '快速响应，轻量思考' },
  { value: 'medium', name: 'Medium', description: '速度与深度平衡' },
  { value: 'high', name: 'High', description: '复杂任务深度推理' },
  { value: 'max', name: 'Max', description: '最高推理深度' },
]);

export const CLAB_SLASH_COMMANDS = Object.freeze([
  { name: 'team', description: '直接拉起多智能体团队相互沟通辩论（Clab debate）', input: { hint: '输入需要多智能体相互沟通讨论的问题' } },
  { name: 'compare', description: '多 Agent 并行方案对比（Clab broadcast）', input: { hint: '输入要对比的问题或方案' } },
  { name: 'blind-review', description: '跨厂商独立盲审（Clab blind-review）', input: { hint: '粘贴待审文稿或说明待审文件' } },
  { name: 'review', description: '三维度深度评审：事实 / 结构 / 语言（Clab review）', input: { hint: '输入待评审内容' } },
  { name: 'cross-check', description: '跨厂商交叉复核关键结论或代码（Clab ai-cross）', input: { hint: '输入待核验的结论或文件' } },
  { name: 'debate', description: '多 Agent 正反辩论与收敛（Clab debate）', input: { hint: '输入需要权衡的技术/研究决策' } },
  { name: 'relay', description: '多 Agent 接力协作（Clab relay）', input: { hint: '输入需分步接力的任务' } },
  { name: 'leader', description: '主控带队拆解与汇总（Clab leader）', input: { hint: '输入复杂任务目标' } },
  { name: 'supervisor', description: '督导模式：拆解、验收、返工与汇总（Clab supervisor）', input: { hint: '输入需要严格验收的复杂任务' } },
  { name: 'kb', description: '检索 Clab 本地知识库（论文证据 / 会话 / 记忆）', input: { hint: '输入检索关键词' } },
  { name: 'agents', description: '查看当前 Clab 本机就绪 Agent 名册', input: { hint: '' } },
  { name: 'status', description: '检查 Clab 本地工作区与 A2A 节点连通状态', input: { hint: '' } },
]);

const SLASH_TO_MODE = new Map([
  ['team', 'debate'],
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
  if (cmd === 'kb' || cmd === 'knowledge' || cmd === 'agents' || cmd === 'status') {
    return { command: cmd === 'knowledge' ? 'kb' : cmd, modeOverride: null, body };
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
  return 'debate';
}

/**
 * Fetches live agent roster from Clab Workspace API (if running), falling back gracefully
 * to local config + curated built-in catalog so `session/new` NEVER fails even offline.
 */
export async function discoverClabRoster(options = {}) {
  const wsConfig = options.wsConfig ?? (await loadOptionalWorkspaceConfig().catch(() => null));
  if (wsConfig?.workspaceUrl) {
    try {
      const live = await fetchWorkspaceAgents(wsConfig);
      const ready = live.agents.filter(a => a.availability === 'ready');
      const cfg = ready.length ? null : await loadConfig().catch(() => null);
      return {
        live: true,
        wsConfig,
        readyAgents: ready,
        allAgents: live.agents,
        configuredIds: cfg ? [...new Set([cfg.agentId, ...(cfg.defaultAgents ?? [])])] : [],
      };
    } catch {
      // Fall through to local config / catalog fallback.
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
    wsConfig,
    readyAgents: agents,
    allAgents: agents,
  };
}

/**
 * Builds standard ACP v1 SessionConfigOption[] for Rho's composer chip & settings menu.
 */
export function buildConfigOptions(roster, current = {}) {
  const ready = Array.isArray(roster?.readyAgents) && roster.readyAgents.length > 0
    ? roster.readyAgents
    : [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', availability: 'unknown' }];

  const singleOptions = ready.map(a => ({
    value: `agent:${a.id}`,
    name: a.vendor ? `${a.name} (${a.vendor})` : a.name,
    description: a.defaultModel
      ? `通过 Clab 调用 ${a.name}（默认模型：${a.defaultModel}）`
      : `通过 Clab 调用本机 ${a.name}`,
  }));

  const teamOptions = [];
  if (ready.length >= 2) {
    const names = ready.slice(0, 4).map(a => a.name).join(' + ');
    const vendors = [...new Set(ready.slice(0, 4).map(a => a.vendor).filter(Boolean))].join(' / ');
    teamOptions.push({
      value: 'team:auto',
      name: `跨厂商团队 (${names})`,
      description: `Clab 多 Agent 协作（${vendors || '多成员'}），配合 Mode 可切换对比/盲审/复核/辩论`,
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
      name: 'Clab 本地知识库 (论文 / 会话 / 记忆)',
      description: '直接检索 Clab 的论文证据、历史会话与长期记忆（只读、零模型消耗）',
    },
  ];

  const groupedModels = [
    { group: 'clab-agents', name: 'Clab · 本机就绪 Agent', options: singleOptions },
    ...(teamOptions.length > 0 ? [{ group: 'clab-teams', name: 'Clab · 多智能体团队', options: teamOptions }] : []),
    { group: 'clab-kb', name: 'Clab · 知识库', options: kbOptions },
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

  return [
    {
      id: 'model',
      name: 'Agent / Team',
      category: 'model',
      description: '选择由 Clab 调度的单个 Agent、多智能体团队，或本地知识库',
      type: 'select',
      currentValue: currentModel,
      options: groupedModels,
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      description: '传递给 Clab 底层 Agent 的思考深度档位',
      type: 'select',
      currentValue: currentEffort,
      options: [...CLAB_EFFORT_OPTIONS],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      description: 'Clab 协作编排模式（单聊、并行对比、盲审、三维度评审、跨厂商复核、辩论、接力、主控）',
      type: 'select',
      currentValue: currentMode,
      options: [...CLAB_MODE_OPTIONS],
    },
    {
      id: 'permission',
      name: 'Permission',
      description: 'Clab 执行权限档位（默认询问 / 只读规划 / 自动编辑）',
      type: 'select',
      currentValue: currentPerm,
      options: [...CLAB_PERMISSION_OPTIONS],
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
  const header = `### Clab 本地知识库检索：\`${result.query}\`（共命中 ${hits.length} 条${result.revision != null ? ` · revision ${result.revision}` : ''}）`;
  if (hits.length === 0) {
    return `${header}\n\n当前 Clab 本地知识库中暂无与该关键词匹配的论文、会话或记忆片段。`;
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
  const [wsConfig, localClab] = await Promise.all([
    loadOptionalWorkspaceConfig().catch(() => null),
    detectLocalClab().catch(() => ({ found: false })),
  ]);
  const [wsProbe, a2aProbe] = await Promise.all([
    wsConfig?.workspaceUrl ? probeWorkspace(wsConfig).catch(e => ({ reachable: false, error: e.message })) : Promise.resolve(null),
    loadConfig().then(cfg => probeA2ANode(cfg)).catch(() => null),
  ]);
  const lines = ['### Clab 连接状态', ''];
  lines.push(`- **本地工作区 API**：${wsProbe?.reachable ? `在线（${wsProbe.url}，鉴权 ${wsProbe.authStatus}，延迟 ${wsProbe.latencyMs}ms）` : `未连接${wsProbe?.error ? `（${wsProbe.error}）` : ''}`}`);
  lines.push(`- **A2A v1.0 节点**：${a2aProbe?.reachable ? `在线（${a2aProbe.baseUrl}，节点 ${a2aProbe.node || '-'}，鉴权 ${a2aProbe.authStatus}，延迟 ${a2aProbe.latencyMs}ms）` : '未连接'}`);
  if (localClab?.found) {
    lines.push(`- **Clab 数据目录**：\`${localClab.dataDir}\`（PID ${localClab.harnessPid ?? '-'}，工作区端口 ${localClab.harnessPort ?? '-'}）`);
  }
  return lines.join('\n');
}

export async function formatLiveRosterReport() {
  const roster = await discoverClabRoster();
  const lines = [
    `### Clab Agent 名册（${roster.live ? `实时探测 · ${roster.readyAgents.length} 个就绪` : '离线缓存目录'}）`,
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
    const prefix = printedAnyText ? '\n\n---\n\n' : '';
    emitText(`${prefix}### ${label}${run.model ? ` · \`${run.model}\`` : ''}${roundSuffix}\n\n`, `hdr-${run.runId}`);
  };

  const ensureRun = (runId, agentId, model) => {
    if (!runId) return null;
    let run = runState.get(runId);
    if (!run) {
      const aid = agentId || 'agent';
      const round = (agentRounds.get(aid) || 0) + 1;
      agentRounds.set(aid, round);
      run = {
        runId,
        agentId: aid,
        model: model || '',
        round,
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
    } else if (model && !run.model) {
      run.model = model;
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
        ensureRun(frame.runId, frame.agentId || 'agent', frame.modelEffective || frame.model || '');
      }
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
        dispatchForRun(runId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: b.id,
          content: { type: 'text', text: `\n\n**Clab 错误**：${redactSecrets(b.message.trim(), [wsConfig.workspaceToken])}\n` },
        });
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
      const prefix = printedAnyText ? '\n\n' : '';
      emitText(`${prefix}**Clab 错误**：${redactSecrets(frame.message.trim(), [wsConfig.workspaceToken])}\n`, 'clab-err');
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

  const roster = await discoverClabRoster();
  const wsConfig = roster.wsConfig;
  const effectiveText = directive.body || userText;

  if (directive.command === 'kb' || session.config.model === 'kb:all') {
    if (!effectiveText) {
      onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'clab-kb-hint', content: { type: 'text', text: '请输入要检索的关键词，例如：`/kb 临床试验 敏感性分析`' } });
      return { stopReason: 'end_turn' };
    }
    let result;
    if (wsConfig?.workspaceUrl) {
      try {
        result = await fetchWorkspaceKnowledgeQuery(wsConfig, { query: effectiveText, scope: 'all', kbScope: 'workspace', limit: 8 });
      } catch {
        const cfg = await loadConfig();
        result = await queryKnowledgeViaA2A(cfg, { query: effectiveText, scope: 'all', limit: 8 });
      }
    } else {
      const cfg = await loadConfig();
      result = await queryKnowledgeViaA2A(cfg, { query: effectiveText, scope: 'all', limit: 8 });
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

  // Fallback to A2A v1.0 when Clab Desktop Workspace API is offline/unavailable.
  return runA2AFallbackTurn({ target, userText: effectiveText, cwd: session.cwd, signal, onUpdate });
}

export function createSessionId() {
  return `clab-${randomUUID()}`;
}
