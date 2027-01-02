import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const parallelModes = new Set(['dispatch', 'leader', 'supervisor', 'broadcast']);
const independentModes = new Set(['review', 'blind-review', 'ai-cross']);

// A .git directory is not enough: an unborn HEAD cannot supply a worktree.
// Run outside the project, with no shell and no inherited repository override.
export async function hasWorktreeBase(cwd) {
  if (!cwd) return false;
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY)$/i.test(key)) delete env[key];
  }
  try {
    const { stdout } = await run('git', [
      '-C', cwd, 'rev-parse', '--is-inside-work-tree', '--verify', 'HEAD^{commit}',
    ], { cwd: path.dirname(process.execPath), env, windowsHide: true, timeout: 2500, maxBuffer: 4096 });
    return /^true\r?\n(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(stdout.trim());
  } catch {
    return false;
  }
}

export function savedTeam(model) {
  if (!/^team:[\w.-]+(?:\+[\w.-]+){1,3}$/.test(model)) return [];
  return model.slice(5).split('+');
}

export function canDispatch(agent, permission) {
  if (agent?.availability !== 'ready' || agent.runtimeFailed) return false;
  const modes = agent.permissionModes;
  if (!Array.isArray(modes)) return false;
  if (modes.includes(permission)) return true;
  // External Clab workspaces only advertise ['default', 'plan', 'acceptEdits']; map
  // extended Rho modes (`autoReview` / `fullAccess`) to `acceptEdits` when eligible.
  if ((permission === 'autoReview' || permission === 'fullAccess') && modes.includes('acceptEdits')) return true;
  return false;
}

// In Clab 0.2.3 a live @mention takes precedence even over replyTarget,
// relay and ai-cross. Respect recipient selection, but leave examples intact.
function groupAddresses(text, ids, members) {
  const recipients = new Set();
  if (!/[@＠]/.test(text) || !ids.length) return { recipients, escaped: text };
  const names = new Map();
  for (const id of ids) {
    const name = members.get(id)?.name?.trim();
    if (name) names.set(name.toLowerCase(), id);
  }
  for (const id of ids) names.set(id.toLowerCase(), id);
  const aliases = [...names.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w.+%@/-])[@＠][ \\t]*(${aliases.join('|')})(?![\\w-])`, 'gi');
  const masked = text.replace(/^```[^\n]*\n[\s\S]*?(?:^```[^\n]*$|(?![\s\S]))|^\s*>[^\n]*|`[^`\n]+`/gm,
    block => '\0'.repeat(block.length));
  let escaped = '', offset = 0;
  for (const match of masked.matchAll(pattern)) {
    recipients.add(names.get(match[1].toLowerCase()));
    escaped += text.slice(offset, match.index + 1) + '\u2060';
    offset = match.index + 1;
  }
  return { recipients, escaped: escaped + text.slice(offset) };
}

// Called once per prompt, NOT once per ACP connection. In particular Clab 0.2.3
// may turn "dispatch" into a parallel leader round after reading the prompt.
export async function planWorkspaceTurn({ target, roster, session, text, checkGit = hasWorktreeBase }) {
  const permission = session.config.permission || 'default';
  const members = new Map(roster.allAgents.map(a => [a.id, a]));
  let requested = [...new Set(target.agentIds)];
  const auto = session.config.model === 'team:auto';
  const prior = session.groupClabAgentIds ?? savedTeam(session.config.model);
  if (auto) requested = roster.readyAgents.map(a => a.id);
  const independent = independentModes.has(target.orchestration);
  const addresses = groupAddresses(text, auto ? [...new Set([...requested, ...prior])] : requested, members);
  const named = !independent && (auto || target.kind === 'group') && addresses.recipients.size > 0;
  if (named) requested = [...addresses.recipients];
  const eligible = a => canDispatch(a, permission) && (!independent || a.permissionModes.includes('plan'));
  let ids = requested.filter(id => eligible(members.get(id))).slice(0, 4);
  const notes = [];
  if (!ids.length && !independent) {
    // Clab permits an installed but unverified member for a direct reply, NOT
    // for a team worker. Never try a member that just failed a runtime check.
    const candidates = auto && !named ? roster.configuredIds ?? [] : requested;
    const unverified = candidates.map(id => members.get(id)).find(a =>
      a?.availability === 'unknown' && a.installed && !a.runtimeFailed && a.permissionModes?.includes(permission));
    if (unverified) {
      ids = [unverified.id];
      notes.push(`${unverified.name} 已安装但尚未验证，本轮仅尝试单独回复。`);
    }
  }
  if (!ids.length) {
    throw new Error(`当前所选成员均未就绪或不支持 ${permission} 权限。未发送问题；请用 /agents 查看状态，或切换 Rho 对话智能体。`);
  }
  if (independent && ids.length < 2) {
    throw new Error('独立评审或交叉复核需要至少两位符合权限要求的成员。未发送材料，请更换团队或选择普通对话。');
  }
  const skipped = requested.filter(id => !ids.includes(id) && !eligible(members.get(id)));
  if (skipped.length) notes.push(`${skipped.map(id => members.get(id)?.name ?? id).join('、')} 未就绪或权限不匹配。`);
  const previousGroup = session.groupClabSessionId;
  const sameTeam = prior.length === ids.length && ids.every(id => prior.includes(id));
  let orchestration = target.orchestration;
  let message = text;
  let kind = auto ? 'group' : target.kind;
  let replyTarget;
  let sessionId;
  if (ids.length === 1) {
    // Stay in the existing conversation when possible: a directed reply uses
    // the original transcript without re-entering Clab's task planner.
    if (kind === 'group') notes.push(`本轮由 ${members.get(ids[0]).name} 单独回复。`);
    if (previousGroup && prior.includes(ids[0]) && (kind === 'group' || session.directClabAgentId !== ids[0] || !session.directClabSessionId)) {
      kind = 'group';
      sessionId = previousGroup;
      replyTarget = { agentId: ids[0] };
      orchestration = 'dispatch';
      message = groupAddresses(text, prior, members).escaped;
    } else {
      kind = 'direct';
      if (session.directClabAgentId === ids[0]) sessionId = session.directClabSessionId;
    }
  } else {
    if (sameTeam) sessionId = previousGroup;
    if (orchestration === 'ai-cross') message = addresses.escaped;
    // Clab may turn a short lookup follow-up back into a parallel leader round
    // even under relay/debate. Explicitly request a serial handoff in that case.
    const splitLookup = /(?:分头|分工|并行|协作|分别|各自)(?:去|帮我|联网)?(?:调查|调研|查证|核实|检索|搜集|查一下)/.test(text);
    if (!independent && (parallelModes.has(orchestration) || named || splitLookup) && !await checkGit(session.cwd)) {
      orchestration = 'relay';
      message = (splitLookup ? '请按顺序接力：\n' : '') + addresses.escaped;
      notes.push('当前目录没有可供隔离的 Git 提交，本轮按顺序接力，避免同时改写文件。');
    }
  }
  const effort = session.config.reasoning_effort;
  const externalPermission = (permission === 'autoReview' || permission === 'fullAccess') ? 'acceptEdits' : permission;
  return {
    kind, ids, orchestration, sessionId, replyTarget, message, notes, permission: externalPermission,
    // The external Clab Codex adapter forwards this field verbatim; map extended tiers cleanly.
    effort: effort === 'auto' ? undefined
      : (effort === 'max' || effort === 'ultra' || effort === 'persistent') && ids.includes('codex')
        ? (ids.length === 1 ? 'xhigh' : 'high')
        : effort,
  };
}
