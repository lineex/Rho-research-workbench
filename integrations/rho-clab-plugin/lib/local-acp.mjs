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
import { displayNameForAgent, resolveAgentVendor } from './catalog.mjs';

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
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_MARKERS.test(k)));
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
      permissionModes: ['default', 'plan', 'acceptEdits'],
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
      permissionModes: ['default', 'plan', 'acceptEdits'],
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
      permissionModes: ['default', 'plan', 'acceptEdits'],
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
    defaultModel: a.defaultModel ?? null,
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
    defaultModel: a.defaultModel ?? null,
    availableModels: a.availableModels ?? [],
    permissionModes: a.permissionModes ?? ['default', 'plan', 'acceptEdits'],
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

function mapPermissionModeForAgent(agentId, permissionMode, offeredOptions = []) {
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
  const want =
    permissionMode === 'plan'
      ? ['plan', 'read-only', 'default']
      : permissionMode === 'acceptEdits'
        ? ['accept-edits', 'autoEdit', 'workspace-write', 'agent', 'default']
        : ['default', 'agent', 'read-only'];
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

function chooseUnattendedPermissionOption(params, readOnly) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const toolTitle = String(params?.toolCall?.title || params?.toolCall?.name || '').toLowerCase();
  const toolKind = String(params?.toolCall?.kind || '').toLowerCase();
  const isReadOnlyTool =
    toolKind === 'read'
    || toolKind === 'search'
    || /^(read|glob|grep|ls|list|search|find|view|cat|web_?search|web_?fetch|read_file|list_dir)/.test(toolTitle);
  const allow = isReadOnlyTool || (!readOnly && toolKind === 'fetch');
  if (allow) {
    const pick = options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always') || options[0];
    return pick ? { outcome: { outcome: 'selected', optionId: String(pick.optionId) } } : { outcome: { outcome: 'cancelled' } };
  }
  const reject = options.find(o => o.kind === 'reject_once' || o.kind === 'reject_always');
  return reject
    ? { outcome: { outcome: 'selected', optionId: String(reject.optionId) } }
    : { outcome: { outcome: 'cancelled' } };
}

/**
 * Runs a single prompt turn against one local ACP v1 CLI agent over stdio JSON-RPC 2.0.
 */
export async function runLocalAcpTurn({
  agent,
  cwd,
  prompt,
  permissionMode = 'default',
  reasoningEffort = 'auto',
  model = null,
  signal = null,
  timeoutMs = 150000,
  env = process.env,
  onTextDelta = null,
  onToolEvent = null,
  onPermission = null,
}) {
  if (!agent?.command?.file) {
    throw new Error(`本地 ACP Agent「${agent?.id || 'unknown'}」缺少可执行命令路径。`);
  }
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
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

  const sendRaw = obj => {
    if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
  };

  const rpc = (method, params, rpcTimeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      if (aborted) return reject(new Error('Aborted'));
      const id = nextReqId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${rpcTimeoutMs}ms (${agent.id})`));
      }, rpcTimeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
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
        void (async () => {
          let result;
          try {
            if (typeof onPermission === 'function') {
              result = await onPermission(msg.params);
            } else {
              result = chooseUnattendedPermissionOption(msg.params, permissionMode === 'plan');
            }
          } catch {
            result = { outcome: { outcome: 'cancelled' } };
          }
          sendRaw({ id: msg.id, result: result || { outcome: { outcome: 'cancelled' } } });
        })();
        return;
      }
      sendRaw({ id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
      return;
    }

    // Notification
    if (msg.method === 'session/update' && msg.params?.update) {
      lastActivityAt = Date.now();
      const u = msg.params.update;
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
        text += u.content.text;
        onTextDelta?.(u.content.text, u.messageId || null);
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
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
    // Allow actively streaming long responses up to 2x timeoutMs while killing truly stalled CLIs promptly
    if (idleMs < timeoutMs && totalMs < timeoutMs * 2) return;
    aborted = true;
    clearInterval(overallTimer);
    if (acpSessionId) {
      try { sendRaw({ method: 'session/cancel', params: { sessionId: acpSessionId } }); } catch {}
    }
    rejectAllPending(new Error(`${agent.id} timed out (${idleMs >= timeoutMs ? 'idle' : 'total'} ${Math.round((idleMs >= timeoutMs ? idleMs : totalMs) / 1000)}s)`));
    killProcessTree(child);
  }, Math.min(5000, Math.max(500, Math.floor(timeoutMs / 4))));
  overallTimer.unref?.();

  try {
    await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'rho-clab-standalone', version: '2.0.0' },
    }, 25000);

    const mcpServers = Array.isArray(agent.mcpServers) ? agent.mcpServers : [];
    let created;
    try {
      created = await rpc('session/new', {
        cwd: cwd || process.cwd(),
        mcpServers,
      }, 25000);
    } catch (err) {
      // If a local CLI does not support HTTP mcpServers in session/new, fall back cleanly to []
      if (mcpServers.length > 0) {
        created = await rpc('session/new', {
          cwd: cwd || process.cwd(),
          mcpServers: [],
        }, 25000);
      } else {
        throw err;
      }
    }
    acpSessionId = created?.sessionId;
    if (!acpSessionId) throw new Error(`${agent.id} session/new did not return a sessionId.`);

    const offeredOpts = Array.isArray(created?.configOptions) ? created.configOptions : [];
    const applied = new Set();

    // 1. Apply permission mode (standard configOptions or legacy modes)
    const permChoice = mapPermissionModeForAgent(agent.id, permissionMode, offeredOpts);
    if (permChoice) {
      await rpc('session/set_config_option', {
        sessionId: acpSessionId,
        configId: permChoice.configId,
        value: permChoice.value,
      }, 10000).catch(() => {});
      applied.add(permChoice.configId);
    } else if (created?.modes?.availableModes) {
      const ids = new Set(created.modes.availableModes.map(m => m.id));
      const want = permissionMode === 'plan'
        ? ['plan', 'read-only', 'default']
        : permissionMode === 'acceptEdits'
          ? ['autoEdit', 'accept-edits', 'default']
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

    // 3. Apply reasoning effort if explicitly set and supported
    if (reasoningEffort && reasoningEffort !== 'auto') {
      const effortOpt = offeredOpts.find(o => o.category === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'thought_level');
      if (effortOpt && !applied.has(effortOpt.id)) {
        const mapped = reasoningEffort === 'max' && !optionSupportsValue(effortOpt, 'max') && optionSupportsValue(effortOpt, 'xhigh')
          ? 'xhigh'
          : reasoningEffort;
        if (optionSupportsValue(effortOpt, mapped)) {
          await rpc('session/set_config_option', {
            sessionId: acpSessionId,
            configId: effortOpt.id,
            value: mapped,
          }, 10000).catch(() => {});
        }
      }
    }

    const promptRes = await rpc('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: String(prompt ?? '') }],
    }, timeoutMs);

    finished = true;
    await rpc('session/close', { sessionId: acpSessionId }, 3000).catch(() => {});
    return {
      text: text.trim(),
      model: resolvedModel,
      tokens,
      cost,
      tools,
      stopReason: promptRes?.stopReason || 'end_turn',
      durationMs: Date.now() - startedAt,
    };
  } finally {
    finished = true;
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
