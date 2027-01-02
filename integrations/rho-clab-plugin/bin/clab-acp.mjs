#!/usr/bin/env node
/**
 * Strict ACP v1 stdio agent server for Clab.
 *
 * Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout so Rho's native Agent
 * panel (`新建对话 ⌄ → Clab`) can drive Clab directly with live streaming,
 * single-agent & multi-agent orchestration, knowledge queries, permission
 * forwarding, cancellation, and session persistence.
 */

import readline from 'node:readline';
import path from 'node:path';
import { configPath, readRawConfigFile, sanitizeConfigForDisplay } from '../lib/config.mjs';
import { savedTeam } from '../lib/dispatch.mjs';
import {
  CLAB_ACP_VERSION,
  CLAB_SLASH_COMMANDS,
  buildConfigOptions,
  createSessionId,
  deleteStoredSession,
  discoverClabRoster,
  executeClabPrompt,
  loadStoredSessions,
  saveStoredSession,
} from '../lib/acp-bridge.mjs';

const sessions = new Map();
const pendingClientRequests = new Map();
let nextClientRequestId = 1;

function sendJson(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function sendResult(id, result) {
  sendJson({ id, result });
}

function sendError(id, code, message) {
  sendJson({ id, error: { code, message: String(message || 'Internal error') } });
}

function sendNotification(method, params) {
  sendJson({ method, params });
}

function requestClient(method, params) {
  const id = `clab-req-${nextClientRequestId++}`;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    sendJson({ id, method, params });
  });
}

function notifySessionUpdate(sessionId, update) {
  sendNotification('session/update', { sessionId, update });
}

function advertiseCommands(sessionId) {
  notifySessionUpdate(sessionId, {
    sessionUpdate: 'available_commands_update',
    availableCommands: CLAB_SLASH_COMMANDS.map(c => ({
      name: c.name,
      description: c.description,
      ...(c.input?.hint ? { input: { hint: c.input.hint } } : {}),
    })),
  });
}

function optionListHasValue(option, value) {
  if (option.type === 'boolean') return typeof value === 'boolean';
  if (typeof value !== 'string') return false;
  return option.options.some(entry =>
    'group' in entry
      ? entry.options.some(v => v.value === value)
      : entry.value === value,
  );
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: 1,
        agentInfo: { name: 'Clab', title: '多智能体执行引擎', version: CLAB_ACP_VERSION },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {}, delete: {} },
        },
      });
      return;
    }

    if (method === 'session/new') {
      const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
      const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
      const initEngine = dispCfg.executionEngine || 'standalone';
      const roster = await discoverClabRoster({ engine: initEngine, preferStandalone: initEngine !== 'clab' });
      const sessionId = createSessionId();
      const configOptions = buildConfigOptions(roster, {
        engine: initEngine,
        permission: dispCfg.defaultPermission || 'default',
        reasoning_effort: dispCfg.defaultEffort || 'auto',
        continuous_mode: dispCfg.defaultContinuousMode || 'off',
        answer_language: dispCfg.answerLanguage || 'auto',
      });
      const config = Object.fromEntries(configOptions.map(o => [o.id, o.currentValue]));
      const session = {
        sessionId,
        cwd: typeof params.cwd === 'string' && params.cwd ? params.cwd : process.cwd(),
        config,
        configOptions,
        directClabSessionId: null,
        directClabAgentId: null,
        groupClabSessionId: null,
        approvedPermissions: new Set(),
        activeAbort: null,
      };
      sessions.set(sessionId, session);
      await saveStoredSession(sessionId, {
        cwd: session.cwd,
        config: session.config,
        directClabSessionId: null,
        directClabAgentId: null,
        groupClabSessionId: null,
      }).catch(() => {});
      sendResult(id, { sessionId, configOptions });
      advertiseCommands(sessionId);
      return;
    }

    if (method === 'session/load') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      if (!sessionId) {
        sendError(id, -32602, 'sessionId is required');
        return;
      }
      const storedAll = await loadStoredSessions();
      const cached = storedAll[sessionId] ?? null;
      const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : (cached?.cwd || process.cwd());
      // A moved Rho project must never resume a Clab session bound to another folder.
      const stored = cached?.cwd && path.relative(cached.cwd, cwd) === '' ? cached : null;
      const rawCfg = await readRawConfigFile(configPath()).catch(() => ({ raw: null }));
      const dispCfg = sanitizeConfigForDisplay(rawCfg.raw, configPath());
      const loadEngine = stored?.config?.engine || dispCfg.executionEngine || 'standalone';
      const roster = await discoverClabRoster({ engine: loadEngine, preferStandalone: loadEngine !== 'clab' });
      const configOptions = buildConfigOptions(roster, stored?.config ?? {});
      const config = Object.fromEntries(configOptions.map(o => [o.id, o.currentValue]));
      const session = {
        sessionId,
        cwd,
        config,
        configOptions,
        directClabSessionId: stored?.directClabSessionId ?? null,
        directClabAgentId: stored?.directClabAgentId ?? null,
        groupClabSessionId: stored?.groupClabSessionId ?? null,
        groupClabAgentIds: stored?.groupClabAgentIds ?? savedTeam(stored?.config?.model),
        approvedPermissions: new Set(),
        activeAbort: null,
      };
      sessions.set(sessionId, session);
      sendResult(id, { configOptions });
      advertiseCommands(sessionId);
      return;
    }

    if (method === 'session/set_config_option') {
      const session = sessions.get(params.sessionId);
      if (!session) {
        sendError(id, -32602, `Unknown session: ${params.sessionId}`);
        return;
      }
      const option = session.configOptions.find(o => o.id === params.configId);
      if (!option) {
        sendError(id, -32602, `Unknown config option: ${params.configId}`);
        return;
      }
      if (!optionListHasValue(option, params.value)) {
        sendError(id, -32602, `Unsupported value ${String(params.value)} for ${params.configId}`);
        return;
      }
      session.config[params.configId] = params.value;
      // Selecting Codex-style `persistent` effort automatically enables continuous task mode.
      if (params.configId === 'reasoning_effort' && params.value === 'persistent' && (!session.config.continuous_mode || session.config.continuous_mode === 'off')) {
        session.config.continuous_mode = session.config.permission === 'autoReview' ? 'until-verified' : 'until-done';
      }
      if (params.configId === 'permission' && params.value === 'autoReview' && session.config.continuous_mode === 'until-done') {
        session.config.continuous_mode = 'until-verified';
      }
      const roster = await discoverClabRoster({
        engine: session.config.engine || 'auto',
        preferStandalone: session.config.engine !== 'clab',
      });
      session.configOptions = buildConfigOptions(roster, session.config);
      session.config = Object.fromEntries(session.configOptions.map(o => [o.id, o.currentValue]));
      await saveStoredSession(session.sessionId, {
        cwd: session.cwd,
        config: session.config,
        directClabSessionId: session.directClabSessionId,
        directClabAgentId: session.directClabAgentId,
        groupClabSessionId: session.groupClabSessionId,
        groupClabAgentIds: session.groupClabAgentIds,
      }).catch(() => {});
      notifySessionUpdate(session.sessionId, {
        sessionUpdate: 'config_option_update',
        configOptions: session.configOptions,
      });
      sendResult(id, { configOptions: session.configOptions });
      return;
    }

    if (method === 'session/prompt') {
      const session = sessions.get(params.sessionId);
      if (!session) {
        sendError(id, -32602, `Unknown session: ${params.sessionId}`);
        return;
      }
      if (session.activeAbort) {
        sendError(id, -32000, 'A prompt is already running for this session.');
        return;
      }
      const controller = new AbortController();
      session.activeAbort = controller;
      try {
        const result = await executeClabPrompt({
          session,
          promptBlocks: params.prompt,
          signal: controller.signal,
          onUpdate: update => notifySessionUpdate(session.sessionId, update),
          // CRITICAL: child ACP agents embed their OWN `sessionId` inside `perm`;
          // always enforce the parent Clab session's `sessionId` AFTER spreading `perm`
          // so Rho's AcpConversation never rejects forwarded permission prompts!
          requestPermission: perm => {
            const { sessionId: _childSessionId, ...rest } = (perm && typeof perm === 'object') ? perm : {};
            return requestClient('session/request_permission', {
              ...rest,
              sessionId: session.sessionId,
            });
          },
        });
        await saveStoredSession(session.sessionId, {
          cwd: session.cwd,
          config: session.config,
          directClabSessionId: session.directClabSessionId,
          directClabAgentId: session.directClabAgentId,
          groupClabSessionId: session.groupClabSessionId,
          groupClabAgentIds: session.groupClabAgentIds,
        }).catch(() => {});
        sendResult(id, { stopReason: result.stopReason || 'end_turn' });
      } finally {
        session.activeAbort = null;
      }
      return;
    }

    if (method === 'session/close') {
      const session = sessions.get(params.sessionId);
      session?.activeAbort?.abort();
      sessions.delete(params.sessionId);
      sendResult(id, {});
      return;
    }

    if (method === 'session/delete') {
      const session = sessions.get(params.sessionId);
      session?.activeAbort?.abort();
      sessions.delete(params.sessionId);
      if (typeof params.sessionId === 'string') {
        await deleteStoredSession(params.sessionId).catch(() => {});
      }
      sendResult(id, {});
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32000, err instanceof Error ? err.message : String(err));
  }
}

function handleNotification(msg) {
  const { method, params = {} } = msg;
  if (method === 'session/cancel') {
    const session = sessions.get(params.sessionId);
    session?.activeAbort?.abort();
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  for (const s of sessions.values()) s.activeAbort?.abort();
  process.exit(0);
});

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  // Client reply to a server-initiated request (e.g., session/request_permission)
  if (!msg.method && msg.id !== undefined && pendingClientRequests.has(msg.id)) {
    const waiter = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message || 'Client request error'));
    else waiter.resolve(msg.result);
    return;
  }
  if (msg.method && msg.id !== undefined) {
    void handleRequest(msg);
  } else if (msg.method) {
    handleNotification(msg);
  }
});
