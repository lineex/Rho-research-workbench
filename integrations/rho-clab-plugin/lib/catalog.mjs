/**
 * Curated Clab built-in agent catalog & model-vendor independence rules.
 *
 * Synced against Rimagination/clab `server/agents/definitions.ts` and
 * `docs/group-collaboration.md`. Used for display metadata, vendor diversity
 * checks in blind-review / cross-check modes, and offline fallback when only
 * A2A (not Clab's local workspace roster API) is connected.
 */

export const CLAB_BUILTIN_AGENTS = Object.freeze([
  { id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'sdk', capabilities: ['chat', 'code', 'plan'] },
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'sdk', capabilities: ['chat', 'code', 'plan'] },
  { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', kind: 'acp', capabilities: ['chat', 'code', 'plan'] },
  { id: 'workbuddy', name: 'WorkBuddy', vendor: 'Tencent', kind: 'sdk', capabilities: ['chat', 'code', 'plan'] },
  { id: 'opencode', name: 'OpenCode', vendor: 'Multi-model', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'cursor', name: 'Cursor', vendor: 'Multi-model', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'qoder', name: 'Qoder', vendor: 'Alibaba', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'qoder-cn', name: 'Qoder CN', vendor: 'Alibaba', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'qwen-code', name: 'Qwen Code', vendor: 'Alibaba', kind: 'acp', capabilities: ['chat', 'code', 'plan'] },
  { id: 'kimicode', name: 'Kimi', vendor: 'Moonshot', kind: 'http', capabilities: ['chat', 'plan'] },
  { id: 'kimicli', name: 'Kimi Code CLI', vendor: 'Moonshot', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'doubao', name: '豆包', vendor: 'ByteDance', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'zcode', name: 'ZCode', vendor: 'Zhipu', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'pi', name: 'Pi', vendor: 'Multi-model', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'hermes', name: 'Hermes', vendor: 'Nous', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'deveco', name: 'DevEco Code', vendor: 'Huawei', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'grok-build', name: 'Grok Build', vendor: 'xAI', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'devin-cli', name: 'Devin CLI', vendor: 'Cognition', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'codebuddy-code', name: 'CodeBuddy Code', vendor: 'Tencent', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'mimo-code', name: 'MiMo Code', vendor: 'Xiaomi', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'minimax-code', name: 'MiniMax Code', vendor: 'MiniMax', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'glm-acp-agent', name: 'GLM Agent', vendor: 'Zhipu', kind: 'acp', capabilities: ['chat', 'code', 'plan'] },
  { id: 'muse-code', name: 'Muse Code', vendor: 'Meta', kind: 'cli', capabilities: ['chat', 'code', 'plan'] },
  { id: 'github-copilot', name: 'GitHub Copilot CLI', vendor: 'GitHub', kind: 'acp', capabilities: ['chat', 'code', 'plan'] },
]);

const BY_ID = new Map(CLAB_BUILTIN_AGENTS.map(agent => [agent.id, agent]));

const MODEL_VENDOR_PATTERNS = [
  [/^(?:claude|anthropic)[-_/.: ]/i, 'Anthropic'],
  [/^(?:gpt|o1|o3|o4|codex|openai)[-_/.: ]/i, 'OpenAI'],
  [/^(?:gemini|gemma|google)[-_/.: ]/i, 'Google'],
  [/^(?:deepseek)[-_/.: ]/i, 'DeepSeek'],
  [/^(?:qwen|qwq|alibaba)[-_/.: ]/i, 'Alibaba'],
  [/^(?:kimi|moonshot)[-_/.: ]/i, 'Moonshot'],
  [/^(?:glm|chatglm|zhipu)[-_/.: ]/i, 'Zhipu'],
  [/^(?:doubao|seed|bytedance)[-_/.: ]/i, 'ByteDance'],
  [/^(?:hunyuan|tencent)[-_/.: ]/i, 'Tencent'],
  [/^(?:llama|meta)[-_/.: ]/i, 'Meta'],
  [/^(?:mistral|codestral|pixtral)[-_/.: ]/i, 'Mistral'],
  [/^(?:grok|xai)[-_/.: ]/i, 'xAI'],
];

const NON_CONCRETE_VENDORS = new Set(['', 'Multi-model', 'Unknown', 'Custom']);

export function lookupBuiltinAgent(agentId) {
  return BY_ID.get(String(agentId ?? '').trim()) ?? null;
}

export function inferVendorFromModel(model) {
  const raw = String(model ?? '').trim();
  if (!raw) return null;
  const segments = raw.split(/[/:]/).filter(Boolean);
  for (const part of [raw, ...segments]) {
    for (const [pattern, vendor] of MODEL_VENDOR_PATTERNS) {
      if (pattern.test(part) || pattern.test(`${part}-`)) return vendor;
    }
  }
  return null;
}

export function resolveAgentVendor(agentId, model) {
  const fromModel = inferVendorFromModel(model);
  if (fromModel) return fromModel;
  const builtin = lookupBuiltinAgent(agentId);
  return builtin?.vendor ?? 'Unknown';
}

export function displayNameForAgent(agentId) {
  return lookupBuiltinAgent(agentId)?.name ?? String(agentId ?? '').trim();
}

/**
 * Formats raw model identifiers for human-readable UI & transcript headings.
 * Cleanly unpacks JSON-encoded provider/model tuples such as DeepSeek Harness's
 * `["deepseek-official","deepseek-v4-flash"]` into `deepseek-v4-flash`.
 */
export function formatModelLabel(rawModel) {
  if (rawModel == null) return '';
  if (Array.isArray(rawModel)) {
    const parts = rawModel.map(v => String(v ?? '').trim()).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }
  const text = String(rawModel).trim();
  if (!text) return '';
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const parts = parsed.map(v => String(v ?? '').trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
      }
    } catch {
      // Keep raw string if not valid JSON array.
    }
  }
  return text;
}

/**
 * Assesses cross-vendor independence for blind-review and cross-check modes.
 * Mirrors Clab docs/group-collaboration.md honesty rules: never claim
 * cross-vendor independence when concrete vendors cannot be verified.
 */
export function assessVendorIndependence(members = []) {
  const concreteVendors = new Set();
  const ambiguousAgents = [];
  const breakdown = [];

  for (const member of members) {
    const agentId = String(member?.agentId ?? '').trim();
    const model = member?.model ? String(member.model).trim() : '';
    const vendor = member?.vendor || resolveAgentVendor(agentId, model);
    breakdown.push({ agentId, model: model || null, vendor });
    if (NON_CONCRETE_VENDORS.has(vendor)) {
      ambiguousAgents.push(agentId);
    } else {
      concreteVendors.add(vendor);
    }
  }

  const distinctVendors = [...concreteVendors];
  const independent = distinctVendors.length >= 2;
  let warning = null;
  if (members.length < 2) {
    warning = '仅配置了 1 位成员，无法构成多方独立交叉复核；建议在 defaultAgents 或 agents 中指定至少 2 家不同厂商的成员。';
  } else if (!independent) {
    if (ambiguousAgents.length > 0) {
      warning = `部分成员（${ambiguousAgents.join('、')}）为多模型或自定义通道，无法仅凭 Agent ID 核对底层模型厂商；请在调用时显式指定不同厂商的 model，并将结果视为「待核实厂商独立性」。`;
    } else {
      warning = `当前所选成员均归属同一厂商（${distinctVendors[0] ?? '未知'}），不满足跨厂商独立性要求；建议搭配不同厂商（如 codex + claude + gemini）。`;
    }
  } else if (ambiguousAgents.length > 0) {
    warning = `已检测到 ${distinctVendors.length} 家不同厂商（${distinctVendors.join('、')}），另有 ${ambiguousAgents.join('、')} 属于多模型通道，其实际厂商以 Clab 配置为准。`;
  }

  return {
    independent,
    distinctVendors,
    ambiguousAgents,
    breakdown,
    ...(warning ? { warning } : {}),
  };
}
