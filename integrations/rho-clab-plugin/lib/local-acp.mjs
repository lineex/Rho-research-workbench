/**
 * Zero-dependency local ACP v1 stdio client & CLI auto-discovery for `lineex.clab`.
 *
 * Allows Rho's `lineex.clab` plugin & `acp:clab` bridge to orchestrate real
 * multi-agent teams natively using the user's locally installed ACP CLIs
 * (Codex, Antigravity, DeepSeek Harness, Gemini CLI, etc.) WITHOUT requiring
 * an external Clab Desktop process.
 *
 * Security invariants:
 * - Never recruits `acp:clab` / `clab-acp` itself (prevents infinite recursion).
 * - Never prints, returns, or persists environment secrets (e.g. GEMINI_API_KEY).
 * - Quotes Windows `.cmd` / `.bat` invocations safely via `cmd.exe /d /s /c`.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { displayNameForAgent, formatModelLabel, resolveAgentVendor } from './catalog.mjs';
import {
  PERMISSION_MODES,
  classifyAcpFailure,
  failureAdviceFor,
  firstTokenTimeoutMessage,
  mapReasoningEffortForAgent,
  normalizeEffortLevel,
  normalizePermissionMode,
  planAcpRecovery,
  resolveFirstTokenTimeoutMs,
  withAnswerLanguagePrefix,
} from './engine-guards.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SESSION_MARKERS = /^(CLAUDECODE|CLAUDE_CODE_(CHILD_SESSION|ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|SSE_PORT)|CLAUDE_PID)$/;
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const USER_BIN_RELATIVES = [
  '.local/bin',
  '.npm-global/bin',
  '.opencode/bin',
  '.kimi-code/bin',
  '.antigravity/bin',
  '.gemini/bin',
  '.bun/bin',
  '.cargo/bin',
];

let cachedGeminiUserKey;

function envVar(env, name) {
  if (process.platform !== 'win32' || env[name] !== undefined) return env[name];
  const key = Object.keys(env).filter(k => k.toUpperCase() === name).sort()[0];
  return key === undefined ? undefined : env[key];
}

function cleanEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([k, v]) => {
      if (SESSION_MARKERS.test(k)) return false;
      // Security: never propagate host-level TLS disablement to spawned CLI children
      if (k.toUpperCase() === 'NODE_TLS_REJECT_UNAUTHORIZED' && String(v).trim() === '0') return false;
      return true;
    }),
  );
}

/**
 * Reads GEMINI_API_KEY from Windows HKCU\Environment when absent from process.env
 * (matching Rho's geminiUserEnvFallback). Stays strictly in memory; never logged.
 */
function loadGeminiUserEnvKey(env = process.env) {
  if (envVar(env, 'GEMINI_API_KEY') || envVar(env, 'GOOGLE_API_KEY')) return null;
  if (process.platform !== 'win32') return null;
  if (cachedGeminiUserKey !== undefined) return cachedGeminiUserKey;
  try {
    const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const out = execFileSync(
      regExe,
      ['query', 'HKCU\\Environment', '/v', 'GEMINI_API_KEY'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = out.match(/GEMINI_API_KEY\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
    cachedGeminiUserKey = m?.[1]?.trim() || null;
  } catch {
    cachedGeminiUserKey = null;
  }
  return cachedGeminiUserKey;
}

export function locateProgram(program, env = process.env) {
  if (!program) return null;
  const isWin = process.platform === 'win32';
  const named = program.includes('/') || (isWin && program.includes('\\'));
  const exts = isWin && !path.extname(program)
    ? (envVar(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const dirs = named
    ? [program]
    : (envVar(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean).map(d => path.join(d, program));
  const candidates = dirs.flatMap(base => exts.map(ext => base + ext));
  for (const file of candidates) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return path.resolve(file);
    } catch {
      // Not runnable.
    }
  }
  return null;
}

function locateInstalled(program, env = process.env) {
  const direct = locateProgram(program, env);
  if (direct) return direct;
  const home = envVar(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || os.homedir();
  if (!home) return null;
  const extraPath = USER_BIN_RELATIVES.map(rel => path.join(home, ...rel.split('/'))).join(path.delimiter);
  return locateProgram(program, { ...env, PATH: extraPath });
}

function batchArgument(arg) {
  return `"${String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
    .replace(CMD_META, '^$1')
    .replace(CMD_META, '^$1');
}

export function spawnLocalProgram(program, args = [], options = {}) {
  const baseOpts = { windowsHide: true, ...options };
  if (process.platform !== 'win32') return spawn(program, args, baseOpts);
  const file = locateProgram(program, baseOpts.env ?? process.env) ?? program;
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, baseOpts);
  if (args.some(a => /[\r\n]/.test(String(a)))) {
    throw new Error(`${path.basename(file)} is a batch file and cannot accept multiline arguments.`);
  }
  const line = [`"${file}"`.replace(CMD_META, '^$1'), ...args.map(batchArgument)].join(' ');
  const comspec = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  return spawn(comspec, ['/d', '/s', '/c', `"${line}"`], {
    ...baseOpts,
    windowsVerbatimArguments: true,
  });
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const taskkillExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      spawn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).unref?.();
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

function candidateRhoSettingsFiles(env = process.env) {
  const list = [];
  if (env.RHO_AGENT_SETTINGS) list.push(path.resolve(env.RHO_AGENT_SETTINGS));
  if (env.RHO_STATE_DIR) list.push(path.join(path.resolve(env.RHO_STATE_DIR), 'agent-settings.json'));
  // Walk upward from plugin dir (covers work/rho-clab-plugin, state/plugins/versions/<sha>/node_modules/@rho-plugins/lineex.clab/lib, integrations/...)
  let cur = HERE;
  for (let i = 0; i < 12; i += 1) {
    list.push(path.join(cur, 'agent-settings.json'));
    list.push(path.join(cur, 'state', 'agent-settings.json'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const home = envVar(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || os.homedir();
  if (home) {
    list.push(path.join(home, 'Rho', 'state', 'agent-settings.json'));
    if (env.APPDATA) list.push(path.join(env.APPDATA, 'Rho', 'state', 'agent-settings.json'));
  }
  return [...new Set(list)];
}

async function readRhoAgentSettings(options = {}) {
  const env = options.env ?? process.env;
  const candidates = options.settingsFile
    ? [path.resolve(options.settingsFile)]
    : candidateRhoSettingsFiles(env);
  for (const file of candidates) {
    try {
      const raw = JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') return { file, data: raw };
    } catch {
      // Try next candidate.
    }
  }
  return { file: null, data: null };
}

function locateCodexAcpEntry(env = process.env) {
  const candidates = [];
  let cur = HERE;
  for (let i = 0; i < 12; i += 1) {
    candidates.push(path.join(cur, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'));
    candidates.push(path.join(cur, 'node_modules', '@rho-workspace', 'rho', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'));
    candidates.push(path.join(cur, 'Rho-plugins-integrated', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'));
    candidates.push(path.join(cur, 'work', 'Rho-plugins-integrated', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return { file: process.execPath, args: [p] };
    } catch {}
  }
  const onPath = locateInstalled('codex-acp', env);
  if (onPath) return { file: onPath, args: [] };
  return null;
}

function canonicalAgentIdFromBackend(backend, commandFile = '') {
  const b = String(backend || '').toLowerCase();
  const base = path.basename(String(commandFile || '')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  if (b === 'acp:clab' || base === 'clab-acp') return null; // NEVER recruit self!
  if (b === 'codex-acp' || base === 'codex-acp') return 'codex';
  if (b === 'acp:antigravity-acp-server' || base === 'agy' || b.includes('antigravity')) return 'antigravity';
  if (b === 'acp:dsh' || base === 'dsh') return 'deepseek-harness';
  if (b === 'acp:gemini' || base === 'gemini') return 'gemini';
  if (b === 'claude-acp' || base === 'claude-acp' || base === 'claude-agent-acp' || base === 'claude-code-acp') return 'claude';
  if (b === 'acp:opencode' || base === 'opencode') return 'opencode';
  if (b === 'acp:kimi' || base === 'kimi') return 'kimi';
  if (b === 'acp:qoder' || base === 'qodercli') return 'qoder';
  const stripped = b.replace(/^acp:/, '').replace(/[^a-z0-9._-]/g, '-');
  return stripped || base || null;
}

function defaultModelFromOffered(offeredEntry, choiceEntry) {
  if (choiceEntry?.model && typeof choiceEntry.model === 'string') return choiceEntry.model;
  const opt = offeredEntry?.options?.find?.(o => o.id === 'model' || o.category === 'model');
  return typeof opt?.current === 'string' ? opt.current : null;
}

function availableModelsFromOffered(offeredEntry) {
  const opt = offeredEntry?.options?.find?.(o => o.id === 'model' || o.category === 'model');
  const values = Array.isArray(opt?.values) ? opt.values : (Array.isArray(opt?.options) ? opt.options : []);
  const out = [];
  for (const v of values) {
    if (v?.group && Array.isArray(v.options)) {
      for (const sub of v.options) if (sub?.value) out.push(String(sub.value));
    } else if (v?.value) {
      out.push(String(v.value));
    }
  }
  return out.slice(0, 24);
}

function fileExistsSync(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Discovers locally available ACP agents directly from Rho's `agent-settings.json`
 * and local CLI installations — requiring ZERO external Clab Desktop process.
 */
export async function discoverLocalAcpAgents(options = {}) {
  const env = options.env ?? process.env;
  const { file: settingsFile, data: settings } = await readRhoAgentSettings(options);
  const choices = settings?.choices && typeof settings.choices === 'object' ? settings.choices : {};
  const offered = settings?.offered && typeof settings.offered === 'object' ? settings.offered : {};
  const added = Array.isArray(settings?.added) ? settings.added : [];

  const found = new Map();

  const register = entry => {
    if (!entry?.id || found.has(entry.id)) return;
    found.set(entry.id, entry);
  };

  const onlySettings = Boolean(options.onlySettings || env.RHO_LOCAL_ACP_ONLY_SETTINGS === '1');

  // 1. Codex ACP (built into Rho's plugin deps or on PATH)
  const codexAcp = onlySettings ? null : locateCodexAcpEntry(env);
  const codexCli = onlySettings ? null : locateInstalled(envVar(env, 'CODEX_PATH') || 'codex', env);
  if (codexAcp && (codexCli || offered['codex-acp'])) {
    const ch = choices['codex-acp'] ?? {};
    const defModel = defaultModelFromOffered(offered['codex-acp'], ch);
    register({
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      kind: 'acp',
      source: 'standalone-acp',
      backend: 'codex-acp',
      availability: 'ready',
      installed: true,
      permissionModes: [...PERMISSION_MODES],
      defaultModel: defModel,
      availableModels: availableModelsFromOffered(offered['codex-acp']),
      capabilities: ['chat', 'code', 'plan'],
      command: codexAcp,
      extraEnv: codexCli ? { CODEX_PATH: codexCli } : {},
      choices: ch,
    });
  }

  // 2. Agents explicitly added in Rho's `agent-settings.json` (Antigravity, DeepSeek Harness, Gemini, etc.)
  for (const item of added) {
    const cmdFile = item?.command?.file;
    const cmdArgs = Array.isArray(item?.command?.args) ? item.command.args.map(String) : [];
    const id = canonicalAgentIdFromBackend(item?.backend, cmdFile);
    if (!id || !cmdFile) continue;
    const resolved = fileExistsSync(cmdFile) ? path.resolve(cmdFile) : locateInstalled(cmdFile, env);
    if (!resolved) continue;
    const ch = choices[item.backend] ?? {};
    const defModel = defaultModelFromOffered(offered[item.backend], ch);
    register({
      id,
      name: displayNameForAgent(id) || item.name || id,
      vendor: resolveAgentVendor(id, defModel),
      kind: 'acp',
      source: 'standalone-acp',
      backend: item.backend,
      availability: 'ready',
      installed: true,
      permissionModes: [...PERMISSION_MODES],
      defaultModel: defModel,
      availableModels: availableModelsFromOffered(offered[item.backend]),
      capabilities: ['chat', 'code', 'plan'],
      command: { file: resolved, args: cmdArgs },
      extraEnv: {},
      choices: ch,
    });
  }

  // 3. Direct local CLI fallbacks (works even before Rho agent-settings.json exists)
  const fallbacks = onlySettings ? [] : [
    { id: 'antigravity', program: 'agy', args: ['acp'], backend: 'acp:antigravity-acp-server' },
    { id: 'deepseek-harness', program: 'dsh', args: ['acp'], backend: 'acp:dsh', requireDshProfile: true },
    { id: 'gemini', program: 'gemini', args: ['--acp'], backend: 'acp:gemini' },
    { id: 'claude', program: 'claude-agent-acp', args: [], backend: 'claude-acp' },
    { id: 'claude', program: 'claude-code-acp', args: [], backend: 'claude-acp' },
    { id: 'opencode', program: 'opencode', args: ['acp'], backend: 'acp:opencode' },
    { id: 'kimi', program: 'kimi', args: ['acp'], backend: 'acp:kimi' },
    { id: 'qoder', program: 'qodercli', args: ['--acp'], backend: 'acp:qoder' },
  ];
  const home = envVar(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || os.homedir();
  for (const fb of fallbacks) {
    if (found.has(fb.id)) continue;
    if (fb.requireDshProfile) {
      const profile = path.join(env.DSH_HOME || path.join(home, '.dsh'), 'profiles', 'acp', 'package.json');
      if (!fileExistsSync(profile)) continue;
    }
    const loc = locateInstalled(fb.program, env);
    if (!loc) continue;
    const ch = choices[fb.backend] ?? {};
    const defModel = defaultModelFromOffered(offered[fb.backend], ch);
    register({
      id: fb.id,
      name: displayNameForAgent(fb.id),
      vendor: resolveAgentVendor(fb.id, defModel),
      kind: 'acp',
      source: 'standalone-acp',
      backend: fb.backend,
      availability: 'ready',
      installed: true,
      permissionModes: [...PERMISSION_MODES],
      defaultModel: defModel,
      capabilities: ['chat', 'code', 'plan'],
      command: { file: loc, args: fb.args },
      extraEnv: {},
      choices: ch,
    });
  }

  const agents = [...found.values()];
  return {
    settingsFile,
    readyCount: agents.length,
    agents,
  };
}

export function sanitizeLocalAgentsForDisplay(agents = []) {
  return agents.map(a => ({
    id: a.id,
    name: a.name,
    vendor: a.vendor,
    kind: a.kind,
    source: a.source || 'standalone-acp',
    availability: a.availability,
    installed: a.installed,
    permissionModes: a.permissionModes,
    defaultModel: a.defaultModel ? formatModelLabel(a.defaultModel) : null,
    capabilities: a.capabilities ?? ['chat', 'code', 'plan'],
  }));
}

/**
 * Rich runtime health inventory for `workspace-inspect(kind="runtimes")` in standalone mode.
 * Never exposes API keys or tokens; reports only non-secret command paths, protocols, and models.
 */
export async function probeLocalRuntimes(options = {}) {
  const env = options.env ?? process.env;
  const discovered = await discoverLocalAcpAgents(options);
  const geminiHasKey = Boolean(
    envVar(env, 'GEMINI_API_KEY')
    || envVar(env, 'GOOGLE_API_KEY')
    || loadGeminiUserEnvKey(env),
  );

  const runtimes = discovered.agents.map(a => ({
    id: a.id,
    name: a.name,
    vendor: a.vendor,
    protocol: 'acp-v1',
    backend: a.backend,
    availability: a.availability,
    commandPath: a.command?.file || null,
    args: a.command?.args || [],
    defaultModel: a.defaultModel ? formatModelLabel(a.defaultModel) : null,
    availableModels: (a.availableModels ?? []).map(formatModelLabel),
    permissionModes: a.permissionModes ?? [...PERMISSION_MODES],
    envHint: a.id === 'gemini'
      ? (geminiHasKey ? '已检测到本机 GEMINI_API_KEY（仅内存注入）' : '未检测到 GEMINI_API_KEY（将依赖本机 OAuth 登录）')
      : '本机 CLI 就绪',
  }));

  return {
    engine: 'standalone',
    ready: runtimes.length > 0,
    readyCount: runtimes.length,
    settingsFile: discovered.settingsFile,
    nodeVersion: process.version,
    platform: process.platform,
    runtimes,
  };
}

export function mapPermissionModeForAgent(agentId, permissionMode, offeredOptions = [], platform = process.platform) {
  const modeOpt = offeredOptions.find(o => o.id === 'mode' || o.category === 'mode');
  if (!modeOpt) return null;
  const flatValues = new Set();
  for (const entry of modeOpt.options || []) {
    if ('group' in entry) {
      for (const v of entry.options || []) flatValues.add(v.value);
    } else if (entry?.value !== undefined) {
      flatValues.add(entry.value);
    }
  }
  const perm = normalizePermissionMode(permissionMode, 'default');
  let want;
  if (perm === 'plan') {
    want = ['plan', 'read-only', 'default'];
  } else if (perm === 'fullAccess') {
    want = ['agent-full-access', 'yolo', 'bypassPermissions', 'bypass', 'dontAsk', 'accept-edits', 'autoEdit', 'agent', 'default'];
  } else if (perm === 'autoReview') {
    // Prefer `agent` before `workspace-write` on Windows to avoid Restricted Token ACL `grantWrite` errors
    want = platform === 'win32'
      ? ['accept-edits', 'autoEdit', 'agent', 'workspace-write', 'default']
      : ['accept-edits', 'autoEdit', 'workspace-write', 'agent', 'default'];
  } else if (perm === 'acceptEdits') {
    want = platform === 'win32'
      ? ['accept-edits', 'autoEdit', 'agent', 'workspace-write', 'default']
      : ['accept-edits', 'autoEdit', 'workspace-write', 'agent', 'default'];
  } else {
    want = ['default', 'agent', 'read-only'];
  }
  const pick = want.find(v => flatValues.has(v));
  return pick ? { configId: modeOpt.id, value: pick } : null;
}

function optionSupportsValue(option, value) {
  if (!option || value === undefined || value === null) return false;
  if (option.type === 'boolean') return typeof value === 'boolean';
  return (option.options || []).some(entry =>
    'group' in entry
      ? (entry.options || []).some(v => v.value === value)
      : entry?.value === value,
  );
}

function flattenOptionValues(option) {
  const out = [];
  for (const entry of option?.options || []) {
    if ('group' in entry) {
      for (const v of entry.options || []) {
        if (v?.value !== undefined) out.push(String(v.value));
      }
    } else if (entry?.value !== undefined) {
      out.push(String(entry.value));
    }
  }
  return out;
}

function pickAllowOption(options, preferAlways = false) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const order = preferAlways ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
  for (const kind of order) {
    const found = options.find(o => o?.kind === kind);
    if (found) return found;
  }
  const nonReject = options.find(o => !/^reject/i.test(String(o?.kind || '')) && !/deny|reject|cancel/i.test(String(o?.name || '')));
  return nonReject || options[0];
}

function pickRejectOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  return options.find(o => o?.kind === 'reject_once')
    || options.find(o => o?.kind === 'reject_always')
    || options.find(o => /reject|deny/i.test(String(o?.kind || o?.name || '')))
    || null;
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

/**
 * Splits a shell pipeline on unquoted `|` while preserving quoted strings.
 */
function splitShellPipeline(cmd) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '|') {
      if (cmd[i + 1] === '|') return null; // `||` logical fallback is not a simple read-only pipe
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '&') {
      // Allow harmless stderr redirection `2>&1` or `1>&2`
      if (ch === '&' && i >= 2 && /[0-2]>$/.test(cmd.slice(i - 2, i)) && /[0-2]/.test(cmd[i + 1] || '')) {
        cur += ch;
        continue;
      }
      return null; // Multi-statement chaining rejected by strict read-only parser
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur.trim()) parts.push(cur.trim());
  return parts.length > 0 ? parts : null;
}

export function isReadOnlyShellCommand(rawCmd) {
  const cmd = String(rawCmd ?? '').trim();
  if (!cmd || cmd.includes('\n') || cmd.includes('`') || cmd.includes('$(')) return false;
  if (DESTRUCTIVE_SHELL_RE.test(cmd)) return false;
  // Strip harmless `2>&1` and `2>/dev/null` / `2>$null` before checking redirections
  const cleaned = cmd.replace(/\b2>&1\b/g, ' ').replace(/\b2>\s*(?:\/dev\/null|nul|\$null)\b/gi, ' ').trim();
  if (MUTATING_SHELL_OP_RE.test(cleaned)) return false;
  const segments = splitShellPipeline(cleaned);
  if (!segments) return false;
  for (const seg of segments) {
    const tokens = seg.match(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*([^\s]+)/);
    const bin = (tokens?.[1] || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop()?.toLowerCase() || '';
    if (!bin) return false;
    if (bin === 'git') {
      const sub = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*\S+\s+/, '').trim().split(/\s+/)[0]?.toLowerCase() || '';
      if (!['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'describe', 'tag'].includes(sub)) return false;
      continue;
    }
    if (bin === 'sed') {
      // Only allow non-in-place `sed` (never `-i`)
      if (/(?:^|\s)-[^\s]*i/.test(seg)) return false;
      continue;
    }
    if (!READONLY_SHELL_CMDS.has(bin)) return false;
  }
  return true;
}

export function isSafeAnalysisShellCommand(rawCmd) {
  const cmd = String(rawCmd ?? '').trim();
  if (!cmd || DESTRUCTIVE_SHELL_RE.test(cmd)) return false;
  const cleaned = cmd.replace(/\b2>&1\b/g, ' ').replace(/\b2>\s*(?:\/dev\/null|nul|\$null)\b/gi, ' ').trim();
  // Recognize pure read-only in-memory Python / Rscript / Node inspection one-liners
  const isInterpreterInspect = /^(?:python3?|py|Rscript|node)\s+(?:-[ce]|--eval)\s+/i.test(cleaned);
  if (!isInterpreterInspect) return false;
  if (UNSAFE_SCRIPT_RE.test(cleaned)) return false;
  // Disallow shell redirection out of the script
  if (/(?:["']\s*|\s)>{1,2}\s*[^&\s]/.test(cleaned.split(/["']/).filter((_, i) => i % 2 === 0).join(' '))) return false;
  return true;
}

export function extractExplicitPathsFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const out = new Set();
  // Windows drive paths (quoted or unquoted): e.g. "E:\NEWSCI\MIMIC\Atico" or E:/NEWSCI/MIMIC/Atico
  for (const m of raw.matchAll(/["']([A-Za-z]:[\\/][^"'\r\n]{2,220})["']|(?<![A-Za-z0-9_])([A-Za-z]:[\\/][^\s"'`<>|;,\r\n]{2,220})/g)) {
    const p = (m[1] || m[2] || '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
    if (p.length >= 4) out.add(p);
  }
  // POSIX absolute paths
  for (const m of raw.matchAll(/["'](\/(?:Users|home|data|mnt|Volumes|opt|srv|workspace)\/[^"'\r\n]{2,220})["']/g)) {
    const p = (m[1] || '').replace(/\/+$/, '').toLowerCase();
    if (p.length >= 5) out.add(p);
  }
  return [...out];
}

function commandPathsMatchAllowedRoots(cmdOrText, cwd, allowedRoots = []) {
  const roots = [
    ...(cwd ? [String(cwd).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()] : []),
    ...allowedRoots.map(r => String(r).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()),
  ].filter(Boolean);
  if (roots.length === 0) return false;
  const mentioned = extractExplicitPathsFromText(cmdOrText);
  if (mentioned.length === 0) return false;
  return mentioned.every(p => roots.some(r => p === r || p.startsWith(`${r}/`)));
}

export function classifyToolPermissionRisk(params, context = {}) {
  const rawTitle = String(params?.toolCall?.title || params?.toolCall?.name || '');
  const toolTitle = rawTitle.toLowerCase();
  const toolKind = String(params?.toolCall?.kind || '').toLowerCase();
  const rawInput = params?.toolCall?.rawInput || params?.toolCall?.args || {};
  const cmd = String(rawInput?.command || rawInput?.CommandLine || rawInput?.cmd || params?.details || '').trim();
  const filePath = String(rawInput?.file_path || rawInput?.path || '').trim();
  const isExternalFilePrompt = /^file\s+/i.test(toolTitle) || /访问工作目录外的文件|outside.*workspace/i.test(rawTitle);

  const isDestructiveShell = Boolean(cmd && DESTRUCTIVE_SHELL_RE.test(cmd));
  const isReadOnlyShell = Boolean(cmd && isReadOnlyShellCommand(cmd));
  const isSafeAnalysisShell = Boolean(cmd && !isReadOnlyShell && isSafeAnalysisShellCommand(cmd));
  const isReadOnlyTool =
    toolKind === 'read'
    || toolKind === 'search'
    || isReadOnlyShell
    || (/^file\s+/.test(toolTitle) && !/write|edit|delete|remove/i.test(toolTitle))
    || /^(read|glob|grep|ls|list|search|find|view|cat|web_?search|web_?fetch|read_file|list_dir|view_file)/.test(toolTitle);
  const isEditTool =
    toolKind === 'edit'
    || /^(write|edit|patch|replace|create|modify|update|multi_replace|write_to_file)/.test(toolTitle);
  const isFetchTool = toolKind === 'fetch';
  const targetText = [cmd, filePath, rawTitle].filter(Boolean).join(' ');
  const targetsUserReferencedPath = commandPathsMatchAllowedRoots(targetText, context.cwd, context.promptReferencedPaths || []);

  // Derive normalized session-grant scopes so clicking "本会话允许" ONCE covers matching follow-ups
  const scopes = [];
  if (isReadOnlyTool) scopes.push('safe-read');
  if (isSafeAnalysisShell) scopes.push('safe-analysis');
  if (isEditTool) scopes.push('edit');
  if (isExternalFilePrompt && (isReadOnlyTool || isSafeAnalysisShell)) scopes.push('external-read');
  if (/bash|exec|shell|terminal|run_command|powershell|pwsh/.test(toolTitle) || toolKind === 'execute') {
    scopes.push(isReadOnlyShell ? 'bash-read' : isSafeAnalysisShell ? 'bash-analysis' : 'bash-exec');
  }
  const baseTool = toolTitle.replace(/\s*\(.*\)\s*$/, '').trim().slice(0, 64);
  if (baseTool) scopes.push(`tool:${baseTool}`);

  return {
    isReadOnlyTool,
    isReadOnlyShell,
    isSafeAnalysisShell,
    isEditTool,
    isFetchTool,
    isDestructiveShell,
    isExternalFilePrompt,
    targetsUserReferencedPath,
    scopes: [...new Set(scopes)],
  };
}

/**
 * Policy-aware permission auditor & session-grant resolver for local ACP turns.
 * - `fullAccess`: immediately auto-approves all requests with `allow_always` (本会话允许).
 * - `autoReview`: auto-approves all non-destructive requests with `allow_always` (本会话允许);
 *   escalates destructive shell commands to interactive confirmation.
 * - `acceptEdits`: auto-audits & approves `safe-read` (including read-only Bash like
 *   `head -2 ... | cut`), `safe-analysis` (read-only python/R/node inspection), `edit`,
 *   and `fetch` with `allow_always` (本会话允许); forwards mutating shell to interactive.
 * - `plan`: auto-approves strictly `safe-read` tools and cleanly rejects write/exec tools
 *   with `reject_once` (never `cancelled`, so the agent continues responding in text!).
 * - `default`: auto-audits strictly `safe-read` / `safe-analysis` accessing `cwd` or
 *   user-referenced external paths with `allow_always`; remembers user's `allow_always`
 *   ("本会话允许") selections in `sessionGrants` across the whole session!
 */
export async function resolvePermissionDecision(
  params,
  permissionMode = 'default',
  interactiveHandler = null,
  context = {},
) {
  const perm = normalizePermissionMode(permissionMode, 'default');
  const options = Array.isArray(params?.options) ? params.options : [];
  const risk = classifyToolPermissionRisk(params, context);
  const sessionGrants = context?.sessionGrants instanceof Set ? context.sessionGrants : null;

  const allow = (preferAlways = false) => {
    const pick = pickAllowOption(options, preferAlways);
    return pick ? { outcome: { outcome: 'selected', optionId: String(pick.optionId) } } : { outcome: { outcome: 'cancelled' } };
  };
  const reject = () => {
    const pick = pickRejectOption(options);
    return pick ? { outcome: { outcome: 'selected', optionId: String(pick.optionId) } } : { outcome: { outcome: 'cancelled' } };
  };

  if (perm === 'fullAccess') {
    return allow(true);
  }
  if (perm === 'plan') {
    return risk.isReadOnlyTool ? allow(true) : reject();
  }

  // Honor prior "本会话允许" (`allow_always`) grants in this session for non-destructive requests
  if (sessionGrants && !risk.isDestructiveShell && risk.scopes.some(s => sessionGrants.has(s))) {
    return allow(true);
  }

  if (perm === 'autoReview') {
    if (!risk.isDestructiveShell) return allow(true);
    if (typeof interactiveHandler === 'function') return interactiveHandler(params);
    return reject();
  }
  if (perm === 'acceptEdits') {
    if (risk.isReadOnlyTool || risk.isSafeAnalysisShell || risk.isEditTool || risk.isFetchTool) {
      return allow(true);
    }
    if (typeof interactiveHandler === 'function') {
      const decision = await interactiveHandler(params);
      recordAllowAlwaysGrant(decision, options, risk, sessionGrants);
      return decision;
    }
    return risk.isDestructiveShell ? reject() : allow(true);
  }
  // default mode: auto-audit safe read/analysis commands targeting user-referenced paths
  if (!risk.isDestructiveShell && risk.targetsUserReferencedPath && (risk.isReadOnlyTool || risk.isSafeAnalysisShell)) {
    return allow(true);
  }
  if (typeof interactiveHandler === 'function') {
    const decision = await interactiveHandler(params);
    recordAllowAlwaysGrant(decision, options, risk, sessionGrants);
    return decision;
  }
  return (risk.isReadOnlyTool || risk.isFetchTool) ? allow(false) : reject();
}

function recordAllowAlwaysGrant(decision, options, risk, sessionGrants) {
  if (!sessionGrants || !decision?.outcome || decision.outcome.outcome !== 'selected') return;
  const chosenId = String(decision.outcome.optionId || '');
  const chosenOpt = options.find(o => String(o?.optionId) === chosenId);
  if (chosenOpt?.kind === 'allow_always') {
    for (const s of risk.scopes) sessionGrants.add(s);
    if (risk.scopes.includes('bash-exec') || risk.scopes.includes('bash-analysis') || risk.scopes.includes('bash-read')) {
      sessionGrants.add('safe-read');
      sessionGrants.add('safe-analysis');
      sessionGrants.add('bash-read');
      sessionGrants.add('bash-analysis');
    }
  }
}

function chooseUnattendedPermissionOption(params, readOnlyOrMode, context = {}) {
  const mode = typeof readOnlyOrMode === 'boolean' ? (readOnlyOrMode ? 'plan' : 'default') : readOnlyOrMode;
  return resolvePermissionDecision(params, mode, null, context);
}

/**
 * Runs a single prompt turn against one local ACP v1 CLI agent over stdio JSON-RPC 2.0,
 * with first-token hang protection (`firstTokenTimeoutMs`), TTFT (`firstTextMs`) and
 * output-speed (`tokensPerSecond`) telemetry, and zero-output self-healing recovery.
 */
async function executeLocalAcpAttempt({
  agent,
  cwd,
  prompt,
  permissionMode = 'default',
  reasoningEffort = 'auto',
  model = null,
  signal = null,
  timeoutMs = 150000,
  firstTokenTimeoutMs = null,
  initTimeoutMs = 25000,
  env = process.env,
  onTextDelta = null,
  onToolEvent = null,
  onPermission = null,
  sessionGrants = null,
  promptReferencedPaths = null,
}) {
  if (!agent?.command?.file) {
    throw new Error(`本地 ACP Agent「${agent?.id || 'unknown'}」缺少可执行命令路径。`);
  }
  const startedAt = Date.now();
  const normPerm = normalizePermissionMode(permissionMode, 'default');
  const normEffort = normalizeEffortLevel(reasoningEffort, 'auto');
  const effectiveIdleTimeoutMs =
    timeoutMs === 150000 && ['high', 'xhigh', 'max', 'ultra', 'persistent'].includes(normEffort)
      ? 240000
      : timeoutMs;
  const maxWallMs = Math.max(effectiveIdleTimeoutMs * 4, 12 * 60 * 1000);
  let lastActivityAt = startedAt;
  let promptSentAt = null;
  let firstEventAt = null;
  let firstTextAt = null;
  const ftLimitMs = resolveFirstTokenTimeoutMs(firstTokenTimeoutMs, env, normEffort);
  const childEnv = { ...cleanEnv(env), ...(agent.extraEnv || {}) };
  if (agent.id === 'gemini') {
    const fallbackKey = loadGeminiUserEnvKey(childEnv);
    if (fallbackKey) childEnv.GEMINI_API_KEY = fallbackKey;
  }

  const child = spawnLocalProgram(agent.command.file, agent.command.args || [], {
    cwd: cwd || process.cwd(),
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrTail = '';
  child.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  const pending = new Map();
  let nextReqId = 1;
  let acpSessionId = null;
  let resolvedModel = model || agent.defaultModel || null;
  let text = '';
  let tokens = 0;
  let cost = null;
  const tools = [];
  let finished = false;
  let aborted = Boolean(signal?.aborted);
  let firstTokenTimer = null;
  let synthesisNudgeActive = false;

  const extractUpdateText = u => {
    if (!u || typeof u !== 'object') return '';
    if (u.content?.type === 'text' && typeof u.content.text === 'string') return u.content.text;
    if (Array.isArray(u.content)) {
      return u.content
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('');
    }
    if (typeof u.text === 'string') return u.text;
    return '';
  };

  const extractPromptResultText = res => {
    if (!res || typeof res !== 'object') return '';
    if (typeof res.text === 'string' && res.text.trim()) return res.text.trim();
    if (Array.isArray(res.content)) {
      const joined = res.content
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('')
        .trim();
      if (joined) return joined;
    }
    if (res.content?.type === 'text' && typeof res.content.text === 'string' && res.content.text.trim()) {
      return res.content.text.trim();
    }
    return '';
  };

  const disarmFirstTokenGuard = () => {
    if (firstTokenTimer) {
      clearTimeout(firstTokenTimer);
      firstTokenTimer = null;
    }
  };

  const sendRaw = obj => {
    if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  };

  const rpc = (method, params, rpcTimeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      if (aborted) return reject(new Error('Aborted'));
      const id = nextReqId++;
      let timer = null;
      if (typeof rpcTimeoutMs === 'number' && rpcTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(`ACP ${method} timed out after ${rpcTimeoutMs}ms (${agent.id})`));
        }, rpcTimeoutMs);
        timer.unref?.();
      }
      pending.set(id, {
        resolve: v => { if (timer) clearTimeout(timer); resolve(v); },
        reject: e => { if (timer) clearTimeout(timer); reject(e); },
      });
      sendRaw({ id, method, params });
    });

  const rejectAllPending = err => {
    for (const [, waiter] of pending) waiter.reject(err);
    pending.clear();
  };

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Response to our request
    if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || `ACP error ${msg.error.code}`));
      else waiter.resolve(msg.result);
      return;
    }

    // Server-initiated request (e.g. session/request_permission)
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        lastActivityAt = Date.now();
        if (!firstEventAt) {
          firstEventAt = lastActivityAt;
          disarmFirstTokenGuard();
        }
        const permContext = {
          cwd: cwd || process.cwd(),
          sessionGrants,
          promptReferencedPaths: Array.isArray(promptReferencedPaths)
            ? promptReferencedPaths
            : extractExplicitPathsFromText(prompt),
        };
        void (async () => {
          let result;
          if (synthesisNudgeActive) {
            const rejectOpt = pickRejectOption(msg.params?.options || []);
            result = rejectOpt
              ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
              : { outcome: { outcome: 'cancelled' } };
          } else {
            try {
              result = await resolvePermissionDecision(msg.params, normPerm, onPermission, permContext);
            } catch {
              result = await chooseUnattendedPermissionOption(msg.params, normPerm, permContext);
            }
          }
          lastActivityAt = Date.now();
          sendRaw({ id: msg.id, result: result || { outcome: { outcome: 'cancelled' } } });
        })();
        return;
      }
      sendRaw({ id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
      return;
    }

    // Notification
    if (msg.method === 'session/update' && msg.params?.update) {
      const now = Date.now();
      lastActivityAt = now;
      const u = msg.params.update;
      if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_message') {
        const chunkText = extractUpdateText(u);
        if (chunkText) {
          if (!firstEventAt) {
            firstEventAt = now;
            disarmFirstTokenGuard();
          }
          if (firstTextAt === null && chunkText.length > 0) {
            firstTextAt = now;
          }
          text += chunkText;
          onTextDelta?.(chunkText, u.messageId || null);
        }
      } else if (u.sessionUpdate === 'agent_thought_chunk') {
        // Active thinking disarms the hang guard without polluting visible TTFT (`firstTextMs`)
        if (!firstEventAt) {
          firstEventAt = now;
          disarmFirstTokenGuard();
        }
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        if (!firstEventAt) {
          firstEventAt = now;
          disarmFirstTokenGuard();
        }
        const name = String(u.name || u.title || 'tool');
        if (u.sessionUpdate === 'tool_call') tools.push(name);
        onToolEvent?.(u);
      } else if (u.sessionUpdate === 'usage_update') {
        if (typeof u.used === 'number' && u.used > 0) tokens = Math.max(tokens, u.used);
        if (typeof u.cost?.amount === 'number') cost = u.cost.amount;
      }
    }
  });

  child.on('error', err => {
    rejectAllPending(new Error(`Failed to spawn ${agent.id}: ${err.message}`));
  });
  child.on('exit', code => {
    if (!finished) {
      const hint = stderrTail.trim() ? ` (${stderrTail.trim().slice(-240)})` : '';
      rejectAllPending(new Error(`${agent.id} ACP exited unexpectedly (code=${code})${hint}`));
    }
  });

  const onAbort = () => {
    aborted = true;
    disarmFirstTokenGuard();
    if (acpSessionId) {
      try { sendRaw({ method: 'session/cancel', params: { sessionId: acpSessionId } }); } catch {}
    }
    rejectAllPending(new Error('Cancelled'));
    killProcessTree(child);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const overallTimer = setInterval(() => {
    const now = Date.now();
    const idleMs = now - lastActivityAt;
    const totalMs = now - startedAt;
    // Allow actively streaming / tool-calling long responses up to maxWallMs while killing truly stalled CLIs promptly
    if (idleMs < effectiveIdleTimeoutMs && totalMs < maxWallMs) return;
    aborted = true;
    disarmFirstTokenGuard();
    clearInterval(overallTimer);
    if (acpSessionId) {
      try { sendRaw({ method: 'session/cancel', params: { sessionId: acpSessionId } }); } catch {}
    }
    rejectAllPending(new Error(`${agent.id} timed out (${idleMs >= effectiveIdleTimeoutMs ? 'idle' : 'total'} ${Math.round((idleMs >= effectiveIdleTimeoutMs ? idleMs : totalMs) / 1000)}s)`));
    killProcessTree(child);
  }, Math.min(5000, Math.max(250, Math.floor(effectiveIdleTimeoutMs / 4))));
  overallTimer.unref?.();

  try {
    await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'rho-multi-agent-engine', version: '5.0.0' },
    }, initTimeoutMs);

    const mcpServers = Array.isArray(agent.mcpServers) ? agent.mcpServers : [];
    let created;
    try {
      created = await rpc('session/new', {
        cwd: cwd || process.cwd(),
        mcpServers,
      }, initTimeoutMs);
    } catch (err) {
      // If a local CLI does not support HTTP mcpServers in session/new, fall back cleanly to []
      if (mcpServers.length > 0) {
        created = await rpc('session/new', {
          cwd: cwd || process.cwd(),
          mcpServers: [],
        }, initTimeoutMs);
      } else {
        throw err;
      }
    }
    acpSessionId = created?.sessionId;
    if (!acpSessionId) throw new Error(`${agent.id} session/new did not return a sessionId.`);

    const offeredOpts = Array.isArray(created?.configOptions) ? created.configOptions : [];
    const applied = new Set();

    // 1. Apply permission mode (standard configOptions or legacy modes)
    const permChoice = mapPermissionModeForAgent(agent.id, normPerm, offeredOpts);
    if (permChoice) {
      await rpc('session/set_config_option', {
        sessionId: acpSessionId,
        configId: permChoice.configId,
        value: permChoice.value,
      }, 10000).catch(() => {});
      applied.add(permChoice.configId);
    } else if (created?.modes?.availableModes) {
      const ids = new Set(created.modes.availableModes.map(m => m.id));
      const want = normPerm === 'plan'
        ? ['plan', 'read-only', 'default']
        : normPerm === 'fullAccess'
          ? ['agent-full-access', 'yolo', 'bypassPermissions', 'autoEdit', 'accept-edits', 'agent', 'default']
          : (normPerm === 'acceptEdits' || normPerm === 'autoReview')
            ? ['autoEdit', 'accept-edits', 'agent', 'default']
            : ['default'];
      const modeId = want.find(v => ids.has(v));
      if (modeId) {
        await rpc('session/set_mode', { sessionId: acpSessionId, modeId }, 10000).catch(() => {});
      }
    }

    // 2. Apply preferred model (explicit override or user's Rho agent-settings choice)
    const targetModel = model || agent.choices?.model || null;
    const modelOpt = offeredOpts.find(o => o.id === 'model' || o.category === 'model');
    if (targetModel && modelOpt && optionSupportsValue(modelOpt, targetModel)) {
      await rpc('session/set_config_option', {
        sessionId: acpSessionId,
        configId: modelOpt.id,
        value: targetModel,
      }, 10000).catch(() => {});
      resolvedModel = targetModel;
      applied.add(modelOpt.id);
    } else if (targetModel && created?.models?.availableModels?.some?.(m => m.modelId === targetModel)) {
      await rpc('session/set_model', { sessionId: acpSessionId, modelId: targetModel }, 10000).catch(() => {});
      resolvedModel = targetModel;
    } else if (modelOpt?.currentValue) {
      resolvedModel = String(modelOpt.currentValue);
    } else if (created?.models?.currentModelId) {
      resolvedModel = String(created.models.currentModelId);
    }

    // 3. Apply reasoning effort across every CLI's concrete thought_level enum
    if (normEffort && normEffort !== 'auto') {
      const effortOpt = offeredOpts.find(o => o.category === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'thought_level');
      if (effortOpt && !applied.has(effortOpt.id)) {
        const mapped = mapReasoningEffortForAgent(flattenOptionValues(effortOpt), normEffort);
        if (mapped && optionSupportsValue(effortOpt, mapped)) {
          await rpc('session/set_config_option', {
            sessionId: acpSessionId,
            configId: effortOpt.id,
            value: mapped,
          }, 10000).catch(() => {});
        }
      }
    }

    // Arm the First-Token Guard strictly for the `session/prompt` -> first stream event window
    promptSentAt = Date.now();
    if (ftLimitMs > 0 && ftLimitMs < effectiveIdleTimeoutMs) {
      firstTokenTimer = setTimeout(() => {
        if (firstEventAt !== null || finished || aborted) return;
        aborted = true;
        if (acpSessionId) {
          try { sendRaw({ method: 'session/cancel', params: { sessionId: acpSessionId } }); } catch {}
        }
        const ftErr = new Error(firstTokenTimeoutMessage(ftLimitMs, agent.name || agent.id));
        ftErr.category = 'first-token-timeout';
        ftErr.firstTokenSeen = false;
        rejectAllPending(ftErr);
        killProcessTree(child);
      }, ftLimitMs);
      firstTokenTimer.unref?.();
    }

    // Pass `null` RPC timeout so `overallTimer` governs via activity-based idle + wall budget
    // (never killing an actively thinking/tool-calling CLI mid-work at a fixed 150s cutoff!)
    let promptRes = await rpc('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: String(prompt ?? '') }],
    }, null);

    // Rescue tool-then-silent end_turn (common on Antigravity / Gemini after multi-tool reads):
    // reuse the ALREADY-OPEN ACP session (all tool outputs are still in context!) for ONE
    // concise text-only synthesis turn before giving up!
    if (
      !text.trim()
      && !extractPromptResultText(promptRes)
      && !aborted
      && !signal?.aborted
      && String(promptRes?.stopReason || '') !== 'cancelled'
      && (tools.length > 0 || tokens > 0)
    ) {
      synthesisNudgeActive = true;
      lastActivityAt = Date.now();
      try {
        const nudgeRes = await rpc('session/prompt', {
          sessionId: acpSessionId,
          prompt: [{
            type: 'text',
            text: '你刚才已完成工具检查，但尚未输出面向用户的最终正文回答。请不要再调用任何工具，直接基于刚刚获取的信息输出完整、清晰的最终文本结论（若题目要求末尾附 JSON 判定，请一并附上）。',
          }],
        }, Math.min(60000, effectiveIdleTimeoutMs));
        if (nudgeRes) promptRes = nudgeRes;
      } catch {
        // Ignore nudge failure and fall through to standard empty-response classification.
      } finally {
        synthesisNudgeActive = false;
      }
    }

    finished = true;
    disarmFirstTokenGuard();
    const endedAt = Date.now();
    await rpc('session/close', { sessionId: acpSessionId }, 3000).catch(() => {});

    let trimmedText = text.trim();
    if (!trimmedText) {
      trimmedText = extractPromptResultText(promptRes);
    }
    if (!trimmedText && !signal?.aborted) {
      const stopReason = String(promptRes?.stopReason || '');
      const reasonHint = stopReason === 'cancelled'
        ? '本轮被权限或运行环境提前取消，未产生可见正文'
        : `完成了本轮调用（stopReason=${stopReason || 'end_turn'}, tokens=${tokens}, tools=${tools.length}），但未返回可见正文`;
      const emptyErr = new Error(`${agent.name || agent.id} ${reasonHint}。`);
      emptyErr.category = stopReason === 'cancelled' ? 'cancelled' : 'empty-response';
      emptyErr.firstTokenSeen = Boolean(tools.length > 0);
      throw emptyErr;
    }
    const firstTextMs = firstTextAt !== null && promptSentAt !== null
      ? Math.max(0, firstTextAt - promptSentAt)
      : null;
    const streamMs = firstTextAt !== null ? Math.max(1, endedAt - firstTextAt) : Math.max(1, endedAt - (promptSentAt || startedAt));
    const estTokens = tokens > 0 ? tokens : Math.round(trimmedText.length / 3.5);
    const tokensPerSecond = trimmedText.length >= 16 && streamMs >= 40
      ? Number((estTokens / (streamMs / 1000)).toFixed(1))
      : null;

    return {
      text: trimmedText,
      model: formatModelLabel(resolvedModel),
      rawModel: resolvedModel,
      tokens,
      cost,
      tools,
      stopReason: promptRes?.stopReason || 'end_turn',
      durationMs: endedAt - startedAt,
      firstTextMs,
      tokensPerSecond,
    };
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    const category = wrapped.category || classifyAcpFailure(wrapped.message);
    wrapped.category = category;
    wrapped.advice = wrapped.advice || failureAdviceFor(category);
    wrapped.firstTokenSeen = Boolean(firstEventAt !== null || text.length > 0 || tools.length > 0);
    throw wrapped;
  } finally {
    finished = true;
    disarmFirstTokenGuard();
    clearInterval(overallTimer);
    signal?.removeEventListener('abort', onAbort);
    rl.close();
    try { child.stdin?.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(grace);
          clearTimeout(hard);
          resolve();
        };
        child.once('exit', done);
        const grace = setTimeout(() => killProcessTree(child), 250);
        grace.unref?.();
        const hard = setTimeout(done, 800);
        hard.unref?.();
      });
    }
  }
}

export async function runLocalAcpTurn(options = {}) {
  const {
    agent,
    prompt,
    model = null,
    answerLanguage = 'auto',
    autoRecover = true,
    firstTokenTimeoutMs = null,
    env = process.env,
    onRecovery = null,
  } = options;

  const finalPrompt = withAnswerLanguagePrefix(String(prompt ?? ''), answerLanguage);
  const guardMs = resolveFirstTokenTimeoutMs(firstTokenTimeoutMs, env, options.reasoningEffort);
  let activeModel = model;
  let attempt = 0;

  while (true) {
    try {
      const res = await executeLocalAcpAttempt({
        ...options,
        prompt: finalPrompt,
        model: activeModel,
        firstTokenTimeoutMs,
      });
      if (attempt > 0) {
        return {
          ...res,
          recovered: true,
          recoveryAttempts: attempt,
        };
      }
      return res;
    } catch (err) {
      if (!autoRecover || options.signal?.aborted) throw err;
      const category = err?.category || classifyAcpFailure(err?.message);
      const plan = planAcpRecovery({
        category,
        firstTokenSeen: Boolean(err?.firstTokenSeen),
        attempt,
        model: activeModel,
        defaultModel: agent?.defaultModel || null,
        guardSeconds: Math.round(guardMs / 1000),
        agentName: agent?.name || agent?.id || 'Agent',
      });
      if (plan.action === 'report') throw err;
      attempt += 1;
      activeModel = plan.action === 'retry-default-model' ? (plan.model ?? null) : activeModel;
      onRecovery?.({ ...plan, attempt, previousError: err?.message || String(err) });
    }
  }
}
