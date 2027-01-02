import type { AgentPermission } from '@rho-workspace/plugin-agent/conversation';

export type PermissionRiskTier = 'safe-read' | 'safe-analysis' | 'workspace-edit' | 'exec' | 'dangerous';

export interface PermissionAuditContext {
  cwd: string;
  promptTexts: readonly string[];
  config?: Record<string, string | boolean>;
  sessionGrants?: ReadonlySet<string>;
}

export interface PermissionAuditResult {
  tier: PermissionRiskTier;
  scopes: string[];
  targetsAllowedRoot: boolean;
  autoApproveOptionId: string | null;
  reason: string;
}

const READONLY_SHELL_CMDS = new Set([
  'head', 'tail', 'cat', 'ls', 'dir', 'tree', 'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep',
  'wc', 'cut', 'sort', 'uniq', 'tr', 'awk', 'gawk', 'stat', 'file', 'pwd', 'echo', 'printf',
  'which', 'where', 'whoami', 'uname', 'diff', 'comm', 'jq', 'csvlook', 'csvstat', 'xsv',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls', 'select-object',
  'measure-object', 'test-path', 'get-item', 'get-itemproperty', 'resolve-path', 'format-table',
]);

const MUTATING_SHELL_OP_RE = /(?:^|[^0-9&])>{1,2}\s*[^&\s]|\|\s*tee\b|\b(?:rm|rmdir|del|erase|mv|move|cp|copy|chmod|chown|icacls|takeown|mkdir|md|touch|truncate|dd|mkfs|format|shutdown|reboot|reg\s+(?:add|delete)|set-content|add-content|out-file|remove-item|move-item|copy-item|new-item|clear-content|sudo|su)\b/i;

const DESTRUCTIVE_SHELL_RE = /\b(?:rm\s+-[^\n]*[rf][^\n]*\s+[\/\\~]|rm\s+-[^\n]*rf\b|format\s+[a-z]:|mkfs\b|dd\s+if=|del\s+\/f\s+\/s\s+\/q\b|remove-item\s+[^\n]*-recurse[^\n]*-force|git\s+push\s+(?:--force|-f)\b|git\s+reset\s+--hard\b|drop\s+(?:table|database)\b|shutdown\b|reg\s+delete\b|invoke-expression\b|\biex\b)|\|\s*(?:ba)?sh\b/i;

const UNSAFE_SCRIPT_RE = /\b(?:os\.remove|os\.unlink|os\.rmdir|os\.rename|os\.replace|os\.system|shutil\.rmtree|shutil\.move|subprocess|pathlib[^\n]*\.unlink|unlink\(|file\.remove\(|file\.rename\(|unlinkSync|rmSync|rmdirSync|writeFile|appendFile|\.to_csv\s*\(|\.to_excel\s*\(|\.to_parquet\s*\(|\.to_feather\s*\(|write\.csv\s*\(|write_csv\s*\(|saveRDS\s*\(|save\s*\(|requests\.(?:post|put|delete|patch)|urllib\.request|http\.client|curl\b|wget\b|Invoke-WebRequest|Invoke-RestMethod)\b|open\s*\([^)\n]*['"][wa+x]/i;

function splitShellPipeline(cmd: string): string[] | null {
  const parts: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]!; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '|') {
      if (cmd[i + 1] === '|') return null;
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '&') {
      if (ch === '&' && i >= 2 && /[0-2]>$/.test(cmd.slice(i - 2, i)) && /[0-2]/.test(cmd[i + 1] ?? '')) {
        cur += ch;
        continue;
      }
      return null;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur.trim()) parts.push(cur.trim());
  return parts.length > 0 ? parts : null;
}

export function isReadOnlyShellCommand(rawCmd: string): boolean {
  const cmd = rawCmd.trim();
  if (!cmd || cmd.includes('\n') || cmd.includes('`') || cmd.includes('$(')) return false;
  if (DESTRUCTIVE_SHELL_RE.test(cmd)) return false;
  const cleaned = cmd.replace(/\b2>&1\b/g, ' ').replace(/\b2>\s*(?:\/dev\/null|nul|\$null)\b/gi, ' ').trim();
  if (MUTATING_SHELL_OP_RE.test(cleaned)) return false;
  const segments = splitShellPipeline(cleaned);
  if (!segments) return false;
  for (const seg of segments) {
    const tokens = seg.match(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*([^\s]+)/);
    const bin = (tokens?.[1] ?? '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
    if (!bin) return false;
    if (bin === 'git') {
      const sub = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*\S+\s+/, '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      if (!['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'describe', 'tag'].includes(sub)) return false;
      continue;
    }
    if (bin === 'sed') {
      if (/(?:^|\s)-[^\s]*i/.test(seg)) return false;
      continue;
    }
    if (!READONLY_SHELL_CMDS.has(bin)) return false;
  }
  return true;
}

export function isSafeAnalysisShellCommand(rawCmd: string): boolean {
  const cmd = rawCmd.trim();
  if (!cmd || DESTRUCTIVE_SHELL_RE.test(cmd)) return false;
  const cleaned = cmd.replace(/\b2>&1\b/g, ' ').replace(/\b2>\s*(?:\/dev\/null|nul|\$null)\b/gi, ' ').trim();
  if (!/^(?:python3?|py|Rscript|node)\s+(?:-[ce]|--eval)\s+/i.test(cleaned)) return false;
  if (UNSAFE_SCRIPT_RE.test(cleaned)) return false;
  const unquoted = cleaned.split(/["']/).filter((_, i) => i % 2 === 0).join(' ');
  if (/(?:^|\s)>{1,2}\s*[^&\s]/.test(unquoted)) return false;
  return true;
}

function normalizePathText(raw: string): string {
  return raw.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

export function extractPromptPaths(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(/["']([A-Za-z]:[\\/][^"'\r\n]{2,220})["']|(?<![A-Za-z0-9_])([A-Za-z]:[\\/][^\s"'`<>|;,\r\n]{2,220})/g)) {
      const p = normalizePathText(m[1] || m[2] || '');
      if (p.length >= 4) out.add(p);
    }
    for (const m of text.matchAll(/["'](\/(?:Users|home|data|mnt|Volumes|opt|srv|workspace)\/[^"'\r\n]{2,220})["']/g)) {
      const p = normalizePathText(m[1] || '');
      if (p.length >= 5) out.add(p);
    }
  }
  return [...out];
}

function resolveRelativeAgainst(base: string, rel: string): string {
  const baseParts = normalizePathText(base).split('/').filter(Boolean);
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (baseParts.length > 1) baseParts.pop();
    } else {
      baseParts.push(seg.toLowerCase());
    }
  }
  return (base.startsWith('/') ? '/' : '') + baseParts.join('/');
}

function targetsExplicitlyAllowedRoots(targetText: string, cwd: string, promptRoots: readonly string[]): boolean {
  const roots = [normalizePathText(cwd), ...promptRoots.map(normalizePathText)].filter(Boolean);
  if (roots.length === 0) return false;
  const mentioned = extractPromptPaths([targetText]);
  // Also handle relative sibling paths like `File ../Atico/docs/foo.md`
  for (const m of targetText.matchAll(/(?:^|\s|["'])(\.\.[\\/][^\s"'`<>|;,\r\n]{2,220})/g)) {
    const resolved = resolveRelativeAgainst(cwd, m[1]!);
    if (resolved) mentioned.push(resolved);
  }
  if (mentioned.length === 0) return false;
  return mentioned.every(p => roots.some(r => p === r || p.startsWith(`${r}/`)));
}

function pickSessionAllowOptionId(options: AgentPermission['options']): string | null {
  const always = options.find(o => o.kind === 'allow_always');
  if (always) return always.id;
  const once = options.find(o => o.kind === 'allow_once');
  if (once) return once.id;
  return null;
}

function classifyPermission(request: AgentPermission, cwd: string, promptRoots: readonly string[]) {
  const title = (request.title ?? '').trim();
  const titleLow = title.toLowerCase();
  const details = (request.details ?? '').trim();
  const cmd = details || (/(?:^|\s)(?:head|tail|cat|ls|python|python3|Rscript|node|rm|del|git)\b/i.test(title) ? title : '');

  const isDestructive = Boolean(cmd && DESTRUCTIVE_SHELL_RE.test(cmd));
  const isReadOnlyShell = Boolean(cmd && isReadOnlyShellCommand(cmd));
  const isSafeAnalysis = Boolean(cmd && !isReadOnlyShell && isSafeAnalysisShellCommand(cmd));
  const isExternalFileRead = /^file\s+/i.test(titleLow) && !/\b(?:write|edit|delete|remove)\b/i.test(titleLow);
  const isReadTool = isReadOnlyShell || isExternalFileRead || /^(?:read|glob|grep|ls|list|search|find|view|cat|read_file|list_dir|view_file)\b/.test(titleLow);
  const isEditTool = /^(?:write|edit|patch|replace|create|modify|update|write_to_file)\b/.test(titleLow);

  const tier: PermissionRiskTier = isDestructive
    ? 'dangerous'
    : isReadTool
      ? 'safe-read'
      : isSafeAnalysis
        ? 'safe-analysis'
        : isEditTool
          ? 'workspace-edit'
          : 'exec';

  const scopes: string[] = [];
  if (tier === 'safe-read') scopes.push('safe-read');
  if (tier === 'safe-analysis') scopes.push('safe-analysis');
  if (tier === 'workspace-edit') scopes.push('workspace-edit');
  if (/bash|shell|exec|terminal|command|powershell|pwsh/i.test(titleLow)) {
    scopes.push(isReadOnlyShell ? 'bash-read' : isSafeAnalysis ? 'bash-analysis' : 'bash-exec');
  }
  if (isExternalFileRead || /访问工作目录外的文件|outside.*workspace/i.test(title)) {
    scopes.push('external-access');
  }
  const baseTool = titleLow.replace(/\s*\(.*\)\s*$/, '').trim().slice(0, 64);
  if (baseTool) scopes.push(`tool:${baseTool}`);

  const targetText = [details, title].filter(Boolean).join(' ');
  const targetsAllowedRoot = targetsExplicitlyAllowedRoots(targetText, cwd, promptRoots);

  return { tier, scopes: [...new Set(scopes)], targetsAllowedRoot };
}

function activeModeValues(config?: Record<string, string | boolean>): Set<string> {
  const out = new Set<string>();
  if (!config) return out;
  for (const key of ['permission', 'mode']) {
    const val = config[key];
    if (typeof val === 'string' && val.trim()) out.add(val.trim().toLowerCase());
  }
  return out;
}

/**
 * Automatically audits an incoming Agent permission request to decide whether Rho can
 * safely approve it for the current session (`allow_always` / `allow_once`) without
 * interrupting the user with repetitive prompts.
 *
 * Security invariants:
 * - Never auto-approves destructive shell commands (`rm -rf`, `format`, `git push --force`, etc.)
 *   except when the user explicitly configured a full-access mode (`fullAccess` / `yolo` / `agent-full-access`).
 * - In default mode, only auto-approves strictly read-only inspection (`head`, `cat`, `ls`,
 *   `File ...`) or pure read-only analysis (`python -c` with zero writes/deletes/network)
 *   targeting paths explicitly mentioned by the user in this conversation, OR scopes already
 *   granted via `allow_always` ("本会话允许") earlier in the session.
 */
export function auditRhoPermission(request: AgentPermission, ctx: PermissionAuditContext): PermissionAuditResult {
  const promptRoots = extractPromptPaths(ctx.promptTexts);
  const { tier, scopes, targetsAllowedRoot } = classifyPermission(request, ctx.cwd, promptRoots);
  const modes = activeModeValues(ctx.config);
  const allowId = pickSessionAllowOptionId(request.options);

  if (!allowId) {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: null, reason: 'no-allow-option' };
  }

  // 1. Explicit full-access mode (fullAccess / agent-full-access / yolo / bypassPermissions)
  if (modes.has('fullaccess') || modes.has('agent-full-access') || modes.has('yolo') || modes.has('bypasspermissions')) {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: allowId, reason: 'full-access-mode' };
  }

  // Never auto-approve destructive commands outside explicit full-access mode
  if (tier === 'dangerous') {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: null, reason: 'destructive-requires-user' };
  }

  // 2. Previously granted "本会话允许" (`allow_always`) in this conversation
  if (ctx.sessionGrants && scopes.some(s => ctx.sessionGrants!.has(s))) {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: allowId, reason: 'session-grant' };
  }

  // 3. Auto-Review mode: auto-approve all non-destructive workspace & analysis actions
  if (modes.has('autoreview')) {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: allowId, reason: 'auto-review-mode' };
  }

  // 4. Accept-Edits / AutoEdit / Agent mode: auto-approve safe-read, safe-analysis, and workspace-edit
  if (modes.has('acceptedits') || modes.has('accept-edits') || modes.has('autoedit')) {
    if (tier === 'safe-read' || tier === 'safe-analysis' || tier === 'workspace-edit') {
      return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: allowId, reason: 'accept-edits-safe-audit' };
    }
  }

  // 5. Default / no-mode agents (e.g. DeepSeek Harness `acp:dsh`): auto-audit strictly read-only
  //    inspection or pure read-only analysis targeting external paths explicitly named by the user
  if ((tier === 'safe-read' || tier === 'safe-analysis') && targetsAllowedRoot && promptRoots.length > 0) {
    return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: allowId, reason: 'user-referenced-readonly-audit' };
  }

  return { tier, scopes, targetsAllowedRoot, autoApproveOptionId: null, reason: 'requires-user-choice' };
}

/**
 * Extracts session-grant scopes when the user clicks an `allow_always` ("本会话允许") option.
 */
export function collectSessionGrantScopes(
  request: AgentPermission,
  selectedOptionId: string,
  cwd: string,
  promptTexts: readonly string[],
): string[] {
  const chosen = request.options.find(o => o.id === selectedOptionId);
  if (chosen?.kind !== 'allow_always') return [];
  const promptRoots = extractPromptPaths(promptTexts);
  const { tier, scopes } = classifyPermission(request, cwd, promptRoots);
  if (tier === 'dangerous') return [];
  const granted = new Set(scopes);
  if (granted.has('bash-exec') || granted.has('bash-analysis') || granted.has('bash-read')) {
    granted.add('safe-read');
    granted.add('safe-analysis');
    granted.add('bash-read');
    granted.add('bash-analysis');
  }
  return [...granted];
}
