/**
 * Platform-local configuration, multi-profile routing, local Clab discovery,
 * zero-secret sync, and strict secret redaction.
 *
 * Security invariants:
 * - Tokens are NEVER returned by any plugin operation or shown in UI/logs.
 * - Cleartext HTTP is restricted strictly to loopback hosts; remote nodes MUST use HTTPS.
 * - Backward-compatible with lineex.clab v0.1.0 `{ baseUrl, agentId, token }` config files.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function validateZoteroMcpUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'disabled' || trimmed.toLowerCase() === 'none') return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw new Error(`无效的 Zotero MCP URL：${trimmed}`); }
  if (parsed.username || parsed.password) throw new Error('安全限制：Zotero MCP URL 不允许内嵌凭据。');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback(parsed.hostname))) {
    throw new Error('安全限制：非本机回环地址的 Zotero MCP URL 必须使用 HTTPS。');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export const AGENT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;
export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
export const DEFAULT_TIMEOUT_MS = 12000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 20000;

export function pluginConfigDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'win32') {
    const root = env.APPDATA || env.USERPROFILE || home;
    return path.join(root, 'Rho', 'plugins');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Rho', 'plugins');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'rho', 'plugins');
}

export function configPath(env = process.env, platform = process.platform, home = os.homedir()) {
  return path.join(pluginConfigDir(env, platform, home), 'lineex.clab.json');
}

export function batchStorePath(env = process.env, platform = process.platform, home = os.homedir()) {
  return path.join(pluginConfigDir(env, platform, home), 'lineex.clab.batches.json');
}

export function isLoopback(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Normalize & validate an A2A or Workspace base URL.
 * Gracefully strips trailing `/a2a` or `/.well-known/agent-card.json` (like Clab's own
 * `normalizeA2APeerUrl`) while rejecting arbitrary subpaths, credentials, queries, fragments,
 * or cleartext non-loopback endpoints.
 */
export function validateEndpointUrl(raw, label = 'Clab baseUrl', options = {}) {
  const { requireLoopbackForHttp = true, stripA2aSuffix = true } = options;
  let text = String(raw ?? '').trim();
  if (!text) throw new Error(`${label} 不能为空。`);
  if (stripA2aSuffix) {
    text = text
      .replace(/\/+$/, '')
      .replace(/\/\.well-known\/agent-card\.json$/i, '')
      .replace(/\/a2a$/i, '')
      .replace(/\/+$/, '');
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} 必须是有效的 http(s) 地址。`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} 只允许不含凭据、查询参数或片段的 HTTP(S) 地址。`);
  }
  if (requireLoopbackForHttp && url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new Error(`远程 ${label} 请使用 HTTPS；HTTP 仅允许回环地址（127.0.0.1 / localhost / ::1）。`);
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error(`${label} 应填写服务根地址，不要附加业务路径。`);
  }
  return url.origin;
}

export function normalizeAgentList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || !AGENT_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 16) break;
  }
  return out;
}

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/**
 * Validates one connection profile (or legacy flat v0.1.0 config object).
 * Keeps strict backward compatibility with `{ baseUrl, agentId, token }`.
 */
export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Clab 配置必须是 JSON 对象。');
  }
  const baseUrl = validateEndpointUrl(raw.baseUrl, 'Clab baseUrl', {
    requireLoopbackForHttp: true,
    stripA2aSuffix: true,
  });
  const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : '';
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new Error('Clab 配置缺少有效 agentId（仅允许字母、数字、点、下划线、连字符）。');
  }
  if (token.length < 16 || token.length > 4096) {
    throw new Error('Clab 配置缺少有效 A2A Bearer token（长度需为 16–4096 字符）。');
  }

  const out = { baseUrl, agentId, token };

  if (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) {
    out.defaultModel = raw.defaultModel.trim().slice(0, 200);
  }
  const defaultAgents = normalizeAgentList(raw.defaultAgents);
  if (defaultAgents.length > 0) {
    out.defaultAgents = defaultAgents;
  }
  if (typeof raw.workspaceUrl === 'string' && raw.workspaceUrl.trim()) {
    out.workspaceUrl = validateEndpointUrl(raw.workspaceUrl, 'Clab workspaceUrl', {
      requireLoopbackForHttp: true,
      stripA2aSuffix: false,
    });
  }
  if (typeof raw.workspaceToken === 'string' && raw.workspaceToken.trim()) {
    const wt = raw.workspaceToken.trim();
    if (wt.length > 4096) throw new Error('Clab workspaceToken 超过长度上限。');
    out.workspaceToken = wt;
  }
  if (typeof raw.clabDataDir === 'string' && raw.clabDataDir.trim()) {
    out.clabDataDir = path.resolve(raw.clabDataDir.trim());
  }
  if (raw.defaultTimeoutMs !== undefined) {
    out.defaultTimeoutMs = clampTimeout(raw.defaultTimeoutMs);
  }
  if (typeof raw.executionEngine === 'string' && ['auto', 'standalone', 'clab'].includes(raw.executionEngine.trim())) {
    out.executionEngine = raw.executionEngine.trim();
  }
  if (typeof raw.zoteroMcpUrl === 'string') {
    const normalized = validateZoteroMcpUrl(raw.zoteroMcpUrl);
    out.zoteroMcpUrl = normalized ?? '';
  }
  if (typeof raw.answerLanguage === 'string' && ['auto', 'zh', 'en'].includes(raw.answerLanguage.trim().toLowerCase())) {
    out.answerLanguage = raw.answerLanguage.trim().toLowerCase();
  }
  if (typeof raw.autoVerify === 'boolean') {
    out.autoVerify = raw.autoVerify;
  }
  if (typeof raw.defaultPermission === 'string' && ['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'].includes(raw.defaultPermission.trim())) {
    out.defaultPermission = raw.defaultPermission.trim();
  }
  if (typeof raw.defaultEffort === 'string' && ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(raw.defaultEffort.trim().toLowerCase())) {
    out.defaultEffort = raw.defaultEffort.trim().toLowerCase();
  }
  if (typeof raw.defaultContinuousMode === 'string' && ['off', 'until-done', 'until-verified'].includes(raw.defaultContinuousMode.trim().toLowerCase())) {
    out.defaultContinuousMode = raw.defaultContinuousMode.trim().toLowerCase();
  }
  return out;
}

export async function readRawConfigFile(filename = configPath()) {
  try {
    const text = await fs.readFile(filename, 'utf8');
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置文件根节点必须是 JSON 对象。');
    }
    return { exists: true, filename, raw: parsed, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, filename, raw: null, error: null };
    }
    return {
      exists: true,
      filename,
      raw: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function listProfileNames(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const names = [];
  if (raw.baseUrl || raw.token || raw.agentId) names.push('default');
  if (raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)) {
    for (const key of Object.keys(raw.profiles)) {
      if (PROFILE_NAME_PATTERN.test(key) && key !== 'default') names.push(key);
    }
  }
  return names;
}

/**
 * Resolves a profile from the raw config file.
 * Supports flat v0.1.0 configs (`default`) and named `profiles.<name>`.
 */
export function resolveProfileFromRaw(raw, requestedProfile) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Clab 配置必须是 JSON 对象。');
  }
  const active =
    (typeof requestedProfile === 'string' && requestedProfile.trim()) ||
    (typeof raw.activeProfile === 'string' && raw.activeProfile.trim()) ||
    'default';

  if (active === 'default') {
    const validated = validateConfig(raw);
    return { profile: 'default', ...validated };
  }

  const profiles = raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)
    ? raw.profiles
    : null;
  if (!profiles || !Object.prototype.hasOwnProperty.call(profiles, active)) {
    throw new Error(`未找到名为 "${active}" 的 Clab 连接配置档（可用：${listProfileNames(raw).join('、') || '无'}）。`);
  }
  const entry = profiles[active];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`配置档 "${active}" 必须是 JSON 对象。`);
  }
  const merged = {
    agentId: raw.agentId,
    defaultModel: raw.defaultModel,
    defaultAgents: raw.defaultAgents,
    workspaceUrl: raw.workspaceUrl,
    workspaceToken: raw.workspaceToken,
    clabDataDir: raw.clabDataDir,
    defaultTimeoutMs: raw.defaultTimeoutMs,
    executionEngine: raw.executionEngine,
    zoteroMcpUrl: raw.zoteroMcpUrl,
    answerLanguage: raw.answerLanguage,
    autoVerify: raw.autoVerify,
    defaultPermission: raw.defaultPermission,
    defaultEffort: raw.defaultEffort,
    defaultContinuousMode: raw.defaultContinuousMode,
    ...entry,
  };
  const validated = validateConfig(merged);
  return { profile: active, ...validated };
}

export async function loadConfig(options = {}) {
  const filename = options.filename ?? configPath();
  const state = await readRawConfigFile(filename);
  if (!state.exists) {
    throw new Error(
      `缺少 Clab 本地连接配置：${filename}。可在插件界面点击「同步本机 Clab A2A 配置」或按 README.md 创建该文件。`,
    );
  }
  if (state.error) {
    throw new Error(`读取 Clab 本地连接配置失败：${state.error}`);
  }
  return resolveProfileFromRaw(state.raw, options.profile);
}

/**
 * Attempts to load optional workspace-only settings even if A2A token or lineex.clab.json
 * is not configured yet. When no explicit workspaceUrl is set, automatically discovers a
 * live local Clab Desktop harness port & token from `harness-token.json` (in memory only;
 * secrets are NEVER returned to callers).
 */
export async function loadOptionalWorkspaceConfig(options = {}) {
  const filename = options.filename ?? configPath();
  const state = await readRawConfigFile(filename);
  const raw = state.raw ?? {};
  const active =
    (typeof options.profile === 'string' && options.profile.trim()) ||
    (typeof raw.activeProfile === 'string' && raw.activeProfile.trim()) ||
    'default';
  const entry =
    active !== 'default' && raw.profiles && typeof raw.profiles[active] === 'object'
      ? { ...raw, ...raw.profiles[active] }
      : raw;

  let workspaceUrl = null;
  let workspaceAutoDetected = false;
  if (typeof entry.workspaceUrl === 'string' && entry.workspaceUrl.trim()) {
    workspaceUrl = validateEndpointUrl(entry.workspaceUrl, 'Clab workspaceUrl', {
      requireLoopbackForHttp: true,
      stripA2aSuffix: false,
    });
  }
  let clabDataDir =
    typeof entry.clabDataDir === 'string' && entry.clabDataDir.trim()
      ? path.resolve(entry.clabDataDir.trim())
      : null;

  let workspaceToken =
    typeof entry.workspaceToken === 'string' && entry.workspaceToken.trim()
      ? entry.workspaceToken.trim()
      : null;

  // If workspaceUrl is absent or points to loopback, read Clab's local harness-token.json
  // to auto-discover live desktop port and/or auth token (never leaked to caller).
  if (!workspaceUrl || (!workspaceToken && isLoopback(new URL(workspaceUrl).hostname))) {
    const local = await readLocalClabHarnessToken(clabDataDir);
    if (local) {
      if (!clabDataDir && local.dataDir) clabDataDir = local.dataDir;
      if (!workspaceUrl && local.port) {
        workspaceUrl = `http://127.0.0.1:${local.port}`;
        workspaceAutoDetected = true;
      }
      if (!workspaceToken && local.token) workspaceToken = local.token;
    }
  }

  if (!state.raw && !workspaceUrl && !workspaceToken) return null;

  return {
    workspaceUrl,
    workspaceToken,
    workspaceAutoDetected,
    clabDataDir,
    profile: active,
  };
}

/**
 * Candidate Clab userData directories across platforms (matching Clab electron/bootstrap.cjs).
 */
export function candidateClabDataDirs(env = process.env, platform = process.platform, home = os.homedir(), customDir = null) {
  const candidates = [];
  if (typeof customDir === 'string' && customDir.trim()) {
    candidates.push(path.resolve(customDir.trim()));
  }
  if (typeof env.CLAB_DATA_DIR === 'string' && env.CLAB_DATA_DIR.trim()) {
    candidates.push(path.resolve(env.CLAB_DATA_DIR.trim()));
  }
  if (platform === 'win32') {
    const root = env.APPDATA || env.USERPROFILE || home;
    candidates.push(path.join(root, 'Clab'), path.join(root, 'clab'));
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Clab'),
      path.join(home, 'Library', 'Application Support', 'clab'),
    );
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(path.join(xdg, 'Clab'), path.join(xdg, 'clab'));
  }
  return [...new Set(candidates)];
}

async function readJsonQuiet(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function validPort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

export async function readLocalClabHarnessToken(customDir = null, env = process.env, platform = process.platform, home = os.homedir()) {
  for (const dir of candidateClabDataDirs(env, platform, home, customDir)) {
    const data = await readJsonQuiet(path.join(dir, 'harness-token.json'));
    if (data && typeof data.token === 'string' && data.token.trim().length >= 16) {
      return {
        dataDir: dir,
        token: data.token.trim(),
        pid: typeof data.pid === 'number' ? data.pid : null,
        port: validPort(data.port),
        controlPort: validPort(data.controlPort),
        startedAt: typeof data.startedAt === 'string' ? data.startedAt : null,
      };
    }
  }
  return null;
}

/**
 * Inspects local Clab installation directories for `a2a.json` and `harness-token.json`.
 * NEVER returns secret tokens — only sanitized discovery metadata.
 */
export async function detectLocalClab(customDir = null, env = process.env, platform = process.platform, home = os.homedir()) {
  const dirs = candidateClabDataDirs(env, platform, home, customDir);
  for (const dir of dirs) {
    const a2a = await readJsonQuiet(path.join(dir, 'a2a.json'));
    const harness = await readJsonQuiet(path.join(dir, 'harness-token.json'));
    if (!a2a && !harness) continue;

    let derivedBaseUrl = null;
    if (a2a) {
      if (typeof a2a.publicUrl === 'string' && a2a.publicUrl.trim()) {
        try {
          derivedBaseUrl = validateEndpointUrl(a2a.publicUrl, 'Clab A2A publicUrl');
        } catch {
          derivedBaseUrl = null;
        }
      }
      if (!derivedBaseUrl) {
        const rawHost = typeof a2a.host === 'string' && a2a.host.trim() ? a2a.host.trim() : '127.0.0.1';
        const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
        const port = Number.isInteger(Number(a2a.port)) && Number(a2a.port) > 0 && Number(a2a.port) < 65536
          ? Math.floor(Number(a2a.port))
          : 43110;
        if (isLoopback(host)) {
          derivedBaseUrl = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
        }
      }
    }

    const harnessPort = validPort(harness?.port);
    return {
      found: true,
      dataDir: dir,
      hasA2aFile: Boolean(a2a),
      a2aEnabled: a2a?.enabled === true,
      a2aBaseUrl: derivedBaseUrl,
      hasA2aToken: typeof a2a?.token === 'string' && a2a.token.trim().length >= 16,
      allowAgents: normalizeAgentList(a2a?.allowAgents),
      hasHarnessToken: typeof harness?.token === 'string' && harness.token.trim().length >= 16,
      harnessPid: typeof harness?.pid === 'number' ? harness.pid : null,
      harnessPort,
      workspaceUrl: harnessPort ? `http://127.0.0.1:${harnessPort}` : null,
      harnessStartedAt: typeof harness?.startedAt === 'string' ? harness.startedAt : null,
    };
  }
  return {
    found: false,
    dataDir: null,
    searchedDirs: dirs,
    hasA2aFile: false,
    a2aEnabled: false,
    a2aBaseUrl: null,
    hasA2aToken: false,
    allowAgents: [],
    hasHarnessToken: false,
    harnessPid: null,
    harnessPort: null,
    workspaceUrl: null,
    harnessStartedAt: null,
  };
}

export async function atomicWriteJson(filename, data) {
  const dir = path.dirname(filename);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  await fs.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(tmp, filename);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt === 5) break;
      await new Promise(r => setTimeout(r, 15 * (attempt + 1) + Math.floor(Math.random() * 15)));
    }
  }
  if (lastErr) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw lastErr;
  }
  try {
    await fs.chmod(filename, 0o600);
  } catch {
    // Windows ACLs govern %APPDATA%; chmod is best-effort on POSIX.
  }
}

/**
 * Syncs local Clab's `a2a.json` directly on disk into Rho's `lineex.clab.json`.
 * Token stays strictly inside local disk I/O — NEVER enters Rho tool outputs or UI!
 */
export async function syncFromLocalClab(options = {}) {
  const filename = options.filename ?? configPath();
  const customDir = typeof options.clabDataDir === 'string' && options.clabDataDir.trim()
    ? path.resolve(options.clabDataDir.trim())
    : null;
  const dirs = candidateClabDataDirs(process.env, process.platform, os.homedir(), customDir);

  let foundDir = null;
  let a2a = null;
  for (const dir of dirs) {
    const candidate = await readJsonQuiet(path.join(dir, 'a2a.json'));
    if (candidate) {
      foundDir = dir;
      a2a = candidate;
      break;
    }
  }
  if (!a2a || !foundDir) {
    throw new Error(
      `未在本机找到 Clab 的 a2a.json（已检查：${dirs.join('；')}）。请先在 Clab 设置中启用 A2A 节点，或指定 clabDataDir。`,
    );
  }
  const token = typeof a2a.token === 'string' ? a2a.token.trim() : '';
  if (token.length < 16) {
    throw new Error(`本机 Clab a2a.json（${path.join(foundDir, 'a2a.json')}）缺少有效的 A2A 配对令牌。`);
  }

  let baseUrl = '';
  if (typeof a2a.publicUrl === 'string' && a2a.publicUrl.trim()) {
    baseUrl = validateEndpointUrl(a2a.publicUrl, 'Clab A2A publicUrl');
  } else {
    const rawHost = typeof a2a.host === 'string' && a2a.host.trim() ? a2a.host.trim() : '127.0.0.1';
    const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
    const port = Number.isInteger(Number(a2a.port)) && Number(a2a.port) > 0 && Number(a2a.port) < 65536
      ? Math.floor(Number(a2a.port))
      : 43110;
    baseUrl = validateEndpointUrl(`http://${host.includes(':') ? `[${host}]` : host}:${port}`, 'Clab A2A 地址');
  }

  const allowAgents = normalizeAgentList(a2a.allowAgents);
  const currentState = await readRawConfigFile(filename);
  const existing = currentState.raw && !currentState.error ? { ...currentState.raw } : {};

  const requestedAgentId = typeof options.agentId === 'string' ? options.agentId.trim() : '';
  const chosenAgentId =
    (requestedAgentId && AGENT_ID_PATTERN.test(requestedAgentId) && requestedAgentId) ||
    (typeof existing.agentId === 'string' && AGENT_ID_PATTERN.test(existing.agentId.trim()) && existing.agentId.trim()) ||
    allowAgents[0] ||
    'codex';

  const existingTeam = normalizeAgentList(existing.defaultAgents);
  const defaultAgents =
    existingTeam.length > 0
      ? existingTeam
      : allowAgents.length > 0
        ? allowAgents.slice(0, 4)
        : [chosenAgentId];

  const next = {
    ...existing,
    baseUrl,
    agentId: chosenAgentId,
    defaultAgents,
    token,
    clabDataDir: foundDir,
  };
  if (typeof options.workspaceUrl === 'string' && options.workspaceUrl.trim()) {
    next.workspaceUrl = validateEndpointUrl(options.workspaceUrl, 'Clab workspaceUrl', {
      requireLoopbackForHttp: true,
      stripA2aSuffix: false,
    });
  }

  validateConfig(next);
  await atomicWriteJson(filename, next);

  return {
    synced: true,
    a2aEnabledInClab: a2a.enabled === true,
    sourceDir: foundDir,
    configPath: filename,
    baseUrl,
    agentId: chosenAgentId,
    defaultAgents,
    allowAgents,
    warning:
      a2a.enabled === true
        ? null
        : '已同步令牌与地址，但 Clab 的 a2a.json 显示 enabled=false；请在 Clab「设置 → A2A」中启用节点。',
  };
}

/**
 * Updates ONLY non-secret preferences in lineex.clab.json.
 * Rejects token/secret fields so credentials never flow through tool inputs or UI calls.
 */
export async function updateNonSecretSettings(patch, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('设置参数必须是对象。');
  }
  if ('token' in patch || 'workspaceToken' in patch) {
    throw new Error('安全限制：不得通过工具或界面提交令牌；请直接编辑本机配置文件或使用「同步本机 Clab A2A」。');
  }
  const filename = options.filename ?? configPath();
  const state = await readRawConfigFile(filename);
  if (state.error) {
    throw new Error(`现有配置文件解析失败：${state.error}`);
  }
  const next = state.raw ? structuredClone(state.raw) : {};
  const targetProfile =
    typeof patch.profile === 'string' && patch.profile.trim() ? patch.profile.trim() : null;

  let container = next;
  if (targetProfile && targetProfile !== 'default') {
    if (!PROFILE_NAME_PATTERN.test(targetProfile)) {
      throw new Error('配置档名称仅允许字母、数字、点、下划线、连字符。');
    }
    if (!next.profiles || typeof next.profiles !== 'object' || Array.isArray(next.profiles)) {
      next.profiles = {};
    }
    if (!next.profiles[targetProfile] || typeof next.profiles[targetProfile] !== 'object') {
      throw new Error(`配置档 "${targetProfile}" 不存在；请先在配置文件中添加该配置档及其令牌。`);
    }
    container = next.profiles[targetProfile];
  }

  if (patch.activeProfile !== undefined) {
    const ap = String(patch.activeProfile ?? '').trim();
    if (!ap || ap === 'default') {
      delete next.activeProfile;
    } else {
      const known = listProfileNames(next);
      if (!known.includes(ap)) {
        throw new Error(`配置档 "${ap}" 不存在（可用：${known.join('、') || 'default'}）。`);
      }
      next.activeProfile = ap;
    }
  }

  if (patch.agentId !== undefined) {
    const id = String(patch.agentId ?? '').trim();
    if (!AGENT_ID_PATTERN.test(id)) throw new Error('agentId 格式无效。');
    container.agentId = id;
  }
  if (patch.defaultModel !== undefined) {
    const model = String(patch.defaultModel ?? '').trim();
    if (!model) delete container.defaultModel;
    else container.defaultModel = model.slice(0, 200);
  }
  if (patch.defaultAgents !== undefined) {
    if (!Array.isArray(patch.defaultAgents)) throw new Error('defaultAgents 必须是 Agent ID 数组。');
    const list = normalizeAgentList(patch.defaultAgents);
    if (list.length === 0) delete container.defaultAgents;
    else container.defaultAgents = list;
  }
  if (patch.workspaceUrl !== undefined) {
    const url = String(patch.workspaceUrl ?? '').trim();
    if (!url) {
      delete container.workspaceUrl;
    } else {
      container.workspaceUrl = validateEndpointUrl(url, 'Clab workspaceUrl', {
        requireLoopbackForHttp: true,
        stripA2aSuffix: false,
      });
    }
  }
  if (patch.clabDataDir !== undefined) {
    const dir = String(patch.clabDataDir ?? '').trim();
    if (!dir) delete container.clabDataDir;
    else container.clabDataDir = path.resolve(dir);
  }
  if (patch.defaultTimeoutMs !== undefined) {
    container.defaultTimeoutMs = clampTimeout(patch.defaultTimeoutMs);
  }
  if (patch.executionEngine !== undefined) {
    const eng = String(patch.executionEngine ?? '').trim();
    if (!['auto', 'standalone', 'clab'].includes(eng)) {
      throw new Error('executionEngine 必须是 auto / standalone / clab。');
    }
    container.executionEngine = eng;
  }
  if (patch.zoteroMcpUrl !== undefined) {
    const z = String(patch.zoteroMcpUrl ?? '').trim();
    if (!z) {
      delete container.zoteroMcpUrl;
    } else {
      const normalized = validateZoteroMcpUrl(z);
      container.zoteroMcpUrl = normalized ?? 'disabled';
    }
  }
  if (patch.answerLanguage !== undefined) {
    const lang = String(patch.answerLanguage ?? '').trim().toLowerCase();
    if (!lang || lang === 'auto') {
      delete container.answerLanguage;
    } else if (['zh', 'en'].includes(lang)) {
      container.answerLanguage = lang;
    } else {
      throw new Error('answerLanguage 必须是 auto / zh / en。');
    }
  }
  if (patch.autoVerify !== undefined) {
    if (typeof patch.autoVerify !== 'boolean') {
      throw new Error('autoVerify 必须是布尔值。');
    }
    container.autoVerify = patch.autoVerify;
  }
  if (patch.defaultPermission !== undefined) {
    const p = String(patch.defaultPermission ?? '').trim();
    if (!['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'].includes(p)) {
      throw new Error('defaultPermission 必须是 default / plan / acceptEdits / autoReview / fullAccess。');
    }
    container.defaultPermission = p;
  }
  if (patch.defaultEffort !== undefined) {
    const e = String(patch.defaultEffort ?? '').trim().toLowerCase();
    if (!['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(e)) {
      throw new Error('defaultEffort 必须是 auto / off / low / medium / high / xhigh / max / ultra / persistent。');
    }
    container.defaultEffort = e;
  }
  if (patch.defaultContinuousMode !== undefined) {
    const c = String(patch.defaultContinuousMode ?? '').trim().toLowerCase();
    if (!['off', 'until-done', 'until-verified'].includes(c)) {
      throw new Error('defaultContinuousMode 必须是 off / until-done / until-verified。');
    }
    container.defaultContinuousMode = c;
  }

  await atomicWriteJson(filename, next);
  return sanitizeConfigForDisplay(next, filename, targetProfile ?? next.activeProfile ?? 'default');
}

export function sanitizeConfigForDisplay(raw, filename, requestedProfile) {
  const profiles = listProfileNames(raw);
  if (!raw || typeof raw !== 'object') {
    return {
      configured: false,
      configPath: filename,
      activeProfile: 'default',
      profiles: [],
      baseUrl: null,
      hasToken: false,
      agentId: null,
      defaultModel: null,
      defaultAgents: [],
      workspaceUrl: null,
      hasWorkspaceToken: false,
      clabDataDir: null,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      executionEngine: 'auto',
      zoteroMcpUrl: null,
      answerLanguage: 'auto',
      autoVerify: false,
      defaultPermission: 'default',
      defaultEffort: 'auto',
      defaultContinuousMode: 'off',
      validationError: null,
    };
  }
  const activeProfile =
    (typeof requestedProfile === 'string' && requestedProfile.trim()) ||
    (typeof raw.activeProfile === 'string' && raw.activeProfile.trim()) ||
    'default';

  try {
    const resolved = resolveProfileFromRaw(raw, activeProfile);
    return {
      configured: true,
      configPath: filename,
      activeProfile: resolved.profile,
      profiles,
      baseUrl: resolved.baseUrl,
      hasToken: Boolean(resolved.token),
      agentId: resolved.agentId,
      defaultModel: resolved.defaultModel ?? null,
      defaultAgents: resolved.defaultAgents ?? [resolved.agentId],
      workspaceUrl: resolved.workspaceUrl ?? null,
      hasWorkspaceToken: Boolean(resolved.workspaceToken),
      clabDataDir: resolved.clabDataDir ?? null,
      defaultTimeoutMs: resolved.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      executionEngine: resolved.executionEngine ?? 'auto',
      zoteroMcpUrl: resolved.zoteroMcpUrl !== undefined ? resolved.zoteroMcpUrl : null,
      answerLanguage: resolved.answerLanguage ?? 'auto',
      autoVerify: Boolean(resolved.autoVerify),
      defaultPermission: resolved.defaultPermission ?? 'default',
      defaultEffort: resolved.defaultEffort ?? 'auto',
      defaultContinuousMode: resolved.defaultContinuousMode ?? 'off',
      validationError: null,
    };
  } catch (error) {
    const entry =
      activeProfile !== 'default' && raw.profiles && typeof raw.profiles[activeProfile] === 'object'
        ? { ...raw, ...raw.profiles[activeProfile] }
        : raw;
    return {
      configured: false,
      configPath: filename,
      activeProfile,
      profiles,
      baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() || null : null,
      hasToken: typeof entry.token === 'string' && entry.token.trim().length >= 16,
      agentId: typeof entry.agentId === 'string' ? entry.agentId.trim() || null : null,
      defaultModel: typeof entry.defaultModel === 'string' ? entry.defaultModel.trim() || null : null,
      defaultAgents: normalizeAgentList(entry.defaultAgents),
      workspaceUrl: typeof entry.workspaceUrl === 'string' ? entry.workspaceUrl.trim() || null : null,
      hasWorkspaceToken: typeof entry.workspaceToken === 'string' && entry.workspaceToken.trim().length > 0,
      clabDataDir: typeof entry.clabDataDir === 'string' ? entry.clabDataDir.trim() || null : null,
      defaultTimeoutMs: clampTimeout(entry.defaultTimeoutMs),
      executionEngine: ['auto', 'standalone', 'clab'].includes(entry.executionEngine) ? entry.executionEngine : 'auto',
      zoteroMcpUrl: typeof entry.zoteroMcpUrl === 'string' ? entry.zoteroMcpUrl.trim() : null,
      answerLanguage: ['auto', 'zh', 'en'].includes(entry.answerLanguage) ? entry.answerLanguage : 'auto',
      autoVerify: Boolean(entry.autoVerify),
      defaultPermission: ['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'].includes(entry.defaultPermission) ? entry.defaultPermission : 'default',
      defaultEffort: ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(entry.defaultEffort) ? entry.defaultEffort : 'auto',
      defaultContinuousMode: ['off', 'until-done', 'until-verified'].includes(entry.defaultContinuousMode) ? entry.defaultContinuousMode : 'off',
      validationError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Scrubs secret tokens and Authorization headers from any diagnostic or error message.
 */
export function redactSecrets(message, secrets = []) {
  let out = String(message ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/x-clab-token["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}/gi, 'x-clab-token: [REDACTED]');
  return out;
}
