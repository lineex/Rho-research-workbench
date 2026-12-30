/**
 * Full Clab A2A v1.0 client wrapper built on `@a2a-js/sdk`.
 *
 * Covers the complete Clab A2A server surface (`server/a2a/server.ts`,
 * `server/a2a/card.ts`, `server/a2a/executor.ts`, `server/a2a/task-store.ts`):
 * - Node health & Agent Card discovery (`/healthz`, `/.well-known/agent-card.json`)
 * - `run_agent` (strictly locked to `permissionMode: "plan"`)
 * - `knowledge_query` (read-only paper / session / memory knowledge gateway)
 * - `getTask`, bounded `waitTask`, parallel `waitTasksBatch`
 * - `listTasks` (node-side A2A ledger)
 * - `cancelTask` (clean remote task cancellation)
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ClientFactory,
  ClientFactoryOptions,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client';
import { Role, TaskState } from '@a2a-js/sdk';
import { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, redactSecrets } from './config.mjs';

const TERMINAL_STATES = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

const TERMINAL_NAMES = new Set(['completed', 'failed', 'canceled', 'rejected']);

const STATE_NAMES = new Map([
  [TaskState.TASK_STATE_SUBMITTED, 'submitted'],
  [TaskState.TASK_STATE_WORKING, 'working'],
  [TaskState.TASK_STATE_INPUT_REQUIRED, 'input-required'],
  [TaskState.TASK_STATE_COMPLETED, 'completed'],
  [TaskState.TASK_STATE_CANCELED, 'canceled'],
  [TaskState.TASK_STATE_FAILED, 'failed'],
  [TaskState.TASK_STATE_REJECTED, 'rejected'],
  [TaskState.TASK_STATE_AUTH_REQUIRED, 'auth-required'],
]);

const NAME_TO_STATE = new Map(
  [...STATE_NAMES.entries()].map(([num, name]) => [name, num]),
);

function createClientFactory() {
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory(), new RestTransportFactory()],
    }),
  );
}

function serviceParameters(config, signal) {
  return {
    serviceParameters: { Authorization: `Bearer ${config.token}` },
    ...(signal ? { signal } : {}),
  };
}

export function normalizeTaskState(rawState) {
  if (typeof rawState === 'string') {
    const lower = rawState.toLowerCase();
    if (STATE_NAMES.has(rawState)) {
      const name = STATE_NAMES.get(rawState);
      return { state: name, terminal: TERMINAL_NAMES.has(name) };
    }
    const stripped = lower.replace(/^task_state_/, '').replaceAll('_', '-');
    if (NAME_TO_STATE.has(stripped)) {
      return { state: stripped, terminal: TERMINAL_NAMES.has(stripped) };
    }
  }
  const name = STATE_NAMES.get(rawState) ?? 'unknown';
  return { state: name, terminal: TERMINAL_STATES.has(rawState) || TERMINAL_NAMES.has(name) };
}

function textInParts(parts = []) {
  return (parts ?? [])
    .map(part => {
      if (part?.content?.$case === 'text') return part.content.value;
      if (typeof part?.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractResultText(task) {
  const artifacts = (task?.artifacts ?? []).map(a => textInParts(a?.parts)).filter(Boolean);
  if (artifacts.length > 0) return artifacts.at(-1);
  return textInParts(task?.status?.message?.parts);
}

function extractTaskMetadata(task) {
  const meta = {};
  const sources = [
    task?.metadata,
    ...(task?.artifacts ?? []).map(a => a?.metadata),
  ];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (typeof src.agentId === 'string' && src.agentId) meta.agentId = src.agentId;
    if (typeof src.model === 'string' && src.model) meta.model = src.model;
    if (typeof src.sessionId === 'string' && src.sessionId) meta.sessionId = src.sessionId;
    if (typeof src.skill === 'string' && src.skill) meta.skill = src.skill;
    if (typeof src.title === 'string' && src.title) meta.title = src.title;
    if (src.revision !== undefined) meta.revision = src.revision;
    if (src.counts && typeof src.counts === 'object') meta.counts = src.counts;
  }
  return meta;
}

export function summarizeTask(task) {
  const status = normalizeTaskState(task?.status?.state);
  const statusMessage = textInParts(task?.status?.message?.parts);
  const artifactText = (task?.artifacts ?? []).map(a => textInParts(a?.parts)).filter(Boolean).at(-1) || '';
  const text = status.terminal ? (artifactText || statusMessage) : artifactText;
  const meta = extractTaskMetadata(task);

  const summary = {
    taskId: task?.id ?? '',
    state: status.state,
    terminal: status.terminal,
    ...(task?.status?.timestamp ? { timestamp: task.status.timestamp } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    ...(meta.agentId ? { agentId: meta.agentId } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.skill ? { skill: meta.skill } : {}),
    ...(text ? { text } : {}),
  };

  if (
    (status.state === 'failed' || status.state === 'rejected' || status.state === 'auth-required') &&
    statusMessage
  ) {
    summary.error = statusMessage;
  }
  return summary;
}

function safeError(err, config) {
  const raw = err instanceof Error ? err.message : String(err);
  return new Error(redactSecrets(raw, [config?.token, config?.workspaceToken]));
}

function summarizeAgentCard(card) {
  if (!card || typeof card !== 'object') return null;
  const skills = Array.isArray(card.skills)
    ? card.skills.slice(0, 24).map(s => ({
        id: String(s?.id ?? ''),
        name: String(s?.name ?? s?.id ?? ''),
        description: typeof s?.description === 'string' ? s.description : '',
        tags: Array.isArray(s?.tags) ? s.tags.filter(t => typeof t === 'string') : [],
      }))
    : [];
  const interfaces = Array.isArray(card.supportedInterfaces)
    ? card.supportedInterfaces.map(i => ({
        protocolBinding: i?.protocolBinding ?? 'JSONRPC',
        protocolVersion: i?.protocolVersion ?? '',
      }))
    : [];
  return {
    name: typeof card.name === 'string' ? card.name : 'Clab A2A Node',
    description: typeof card.description === 'string' ? card.description : '',
    version: typeof card.version === 'string' ? card.version : '',
    streaming: Boolean(card.capabilities?.streaming),
    skills,
    interfaces,
  };
}

/**
 * Probes Clab's A2A node (`/healthz`, `/.well-known/agent-card.json`, and
 * an optional authenticated `listTasks(pageSize=1)` check to confirm token validity).
 */
export async function probeA2ANode(config) {
  const started = Date.now();
  const result = {
    reachable: false,
    baseUrl: config.baseUrl,
    latencyMs: null,
    node: null,
    card: null,
    authStatus: 'unverified',
    totalTasks: null,
    error: null,
  };

  try {
    // 1. Optional Clab /healthz probe (non-fatal if proxied A2A peer omits /healthz)
    try {
      const healthRes = await fetch(`${config.baseUrl}/healthz`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (healthRes.ok) {
        const body = await healthRes.json().catch(() => null);
        if (body && typeof body.node === 'string') result.node = body.node;
      }
    } catch {
      // Fall through to canonical A2A Agent Card probe.
    }

    // 2. Canonical A2A Agent Card
    const cardRes = await fetch(`${config.baseUrl}/.well-known/agent-card.json`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!cardRes.ok) {
      throw new Error(`Agent Card 请求失败（HTTP ${cardRes.status}）`);
    }
    const rawCard = await cardRes.json();
    result.card = summarizeAgentCard(rawCard);
    result.reachable = true;
    result.latencyMs = Date.now() - started;

    // 3. Lightweight authenticated check via listTasks(pageSize=1)
    if (config.token) {
      try {
        const client = await createClientFactory().createFromUrl(config.baseUrl);
        const listed = await client.listTasks(
          {
            tenant: '',
            status: TaskState.TASK_STATE_UNSPECIFIED,
            pageSize: 1,
            includeArtifacts: false,
            historyLength: 0,
          },
          serviceParameters(config, AbortSignal.timeout(3500)),
        );
        result.authStatus = 'ok';
        if (typeof listed?.totalSize === 'number') {
          result.totalTasks = listed.totalSize;
        }
      } catch (authErr) {
        const msg = redactSecrets(authErr instanceof Error ? authErr.message : String(authErr), [config.token]);
        if (/401|403|unauthorized|forbidden/i.test(msg)) {
          result.authStatus = 'unauthorized';
          result.error = 'A2A 节点在线，但 Bearer token 校验失败（401 Unauthorized）；请同步最新本机 Clab 配置或更新令牌。';
        } else if (/method not found|-32601/i.test(msg)) {
          result.authStatus = 'unverified';
        } else {
          result.authStatus = 'error';
          result.error = `A2A 鉴权探测异常：${msg}`;
        }
      }
    }
  } catch (err) {
    result.latencyMs = Date.now() - started;
    result.error = safeError(err, config).message;
  }
  return result;
}

function buildMessageRequest(text, metadata) {
  return {
    tenant: '',
    message: {
      messageId: randomUUID(),
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: 'text', value: text },
          metadata: undefined,
          filename: '',
          mediaType: 'text/plain',
        },
      ],
      taskId: '',
      contextId: '',
      extensions: [],
      metadata,
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: {},
  };
}

/**
 * Submits an asynchronous read-only (`permissionMode: "plan"`) task to Clab A2A `run_agent`.
 * Returns promptly as soon as Clab returns the task handle; does NOT cancel on local stream close.
 */
export async function submitAgentTask(config, options, sharedClient = null) {
  const agentId = options.agentId || config.agentId;
  const model = options.model || config.defaultModel || undefined;
  const projectRoot = path.resolve(options.projectRoot);
  const title = (options.title?.trim() || options.prompt.trim().slice(0, 60)).slice(0, 120);

  const request = buildMessageRequest(options.prompt, {
    skill: 'run_agent',
    agentId,
    cwd: projectRoot,
    permissionMode: 'plan',
    ...(model ? { model } : {}),
    title,
  });

  try {
    const client = sharedClient ?? (await createClientFactory().createFromUrl(config.baseUrl));
    const stream = client.sendMessageStream(
      request,
      serviceParameters(config, AbortSignal.timeout(options.timeoutMs ?? 18000)),
    );
    let submitted = null;
    try {
      for await (const event of stream) {
        const payload = event?.payload;
        if (payload?.$case === 'task' && payload.value?.id) {
          submitted = payload.value;
          break;
        }
        if (payload?.$case === 'statusUpdate' && payload.value?.taskId) {
          submitted = {
            id: payload.value.taskId,
            status: payload.value.status,
            artifacts: [],
            metadata: request.message.metadata,
          };
          break;
        }
      }
    } finally {
      // End ONLY the local stream subscription; Clab keeps executing asynchronously.
      await stream.return?.();
    }

    if (!submitted?.id) {
      throw new Error('Clab 未返回任务 ID；未能确认委派已创建。');
    }
    const summarized = summarizeTask(submitted);
    return {
      taskId: summarized.taskId,
      state: summarized.state,
      terminal: summarized.terminal,
      agentId,
      model: model ?? null,
      permissionMode: 'plan',
      projectPath: projectRoot,
      ...(summarized.text ? { text: summarized.text } : {}),
      ...(summarized.error ? { error: summarized.error } : {}),
    };
  } catch (err) {
    throw safeError(err, config);
  }
}

/**
 * Executes Clab's read-only A2A `knowledge_query` skill.
 * IMPORTANT: Clab's `server/a2a/executor.ts` reads `limit` and `revision` via `metaString()`,
 * so numeric values MUST be serialized as strings in metadata!
 */
export async function queryKnowledgeViaA2A(config, options) {
  const query = String(options.query ?? '').trim();
  if (!query) throw new Error('query 不能为空。');
  const scope = options.scope || 'all';
  const limit = Math.min(20, Math.max(1, Math.floor(Number(options.limit) || 8)));
  const revision = Number.isInteger(Number(options.revision)) && Number(options.revision) > 0
    ? Math.floor(Number(options.revision))
    : undefined;
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs) || 15000));

  const metadata = {
    skill: 'knowledge_query',
    scope,
    limit: String(limit),
    ...(revision ? { revision: String(revision) } : {}),
    title: `Knowledge: ${query.slice(0, 48)}`,
  };

  try {
    const client = await createClientFactory().createFromUrl(config.baseUrl);
    const stream = client.sendMessageStream(
      buildMessageRequest(query, metadata),
      serviceParameters(config, AbortSignal.timeout(timeoutMs)),
    );

    let taskId = '';
    let state = 'unknown';
    let artifactText = '';
    let statusMessage = '';
    let artifactMeta = {};

    try {
      for await (const event of stream) {
        const payload = event?.payload;
        if (!payload) continue;
        if (payload.$case === 'task' && payload.value) {
          const t = payload.value;
          taskId = t.id || taskId;
          state = normalizeTaskState(t.status?.state).state;
          const txt = extractResultText(t);
          if (txt) artifactText = txt;
          const m = extractTaskMetadata(t);
          if (Object.keys(m).length) artifactMeta = { ...artifactMeta, ...m };
        } else if (payload.$case === 'statusUpdate' && payload.value) {
          const u = payload.value;
          taskId = u.taskId || taskId;
          state = normalizeTaskState(u.status?.state).state;
          const msg = textInParts(u.status?.message?.parts);
          if (msg) statusMessage = msg;
        } else if (payload.$case === 'artifactUpdate' && payload.value) {
          const u = payload.value;
          taskId = u.taskId || taskId;
          const txt = textInParts(u.artifact?.parts);
          if (txt) artifactText = u.append ? `${artifactText}${txt}` : txt;
          if (u.artifact?.metadata && typeof u.artifact.metadata === 'object') {
            artifactMeta = { ...artifactMeta, ...u.artifact.metadata };
          }
        }
      }
    } finally {
      await stream.return?.();
    }

    if (state === 'failed' || state === 'rejected' || state === 'canceled') {
      throw new Error(statusMessage || `Clab 知识检索任务未成功（${state}）`);
    }

    return {
      transport: 'a2a',
      taskId: taskId || null,
      state: state === 'unknown' && artifactText ? 'completed' : state,
      query,
      scope,
      revision: artifactMeta.revision ?? revision ?? null,
      counts: artifactMeta.counts ?? null,
      text: artifactText || statusMessage || '',
    };
  } catch (err) {
    throw safeError(err, config);
  }
}

export async function getTaskStatus(config, taskId, sharedClient = null, signal = null) {
  try {
    const client = sharedClient ?? (await createClientFactory().createFromUrl(config.baseUrl));
    const task = await client.getTask(
      { tenant: '', id: taskId, historyLength: 0 },
      serviceParameters(config, signal ?? AbortSignal.timeout(6000)),
    );
    return summarizeTask(task);
  } catch (err) {
    throw safeError(err, config);
  }
}

function shouldStopWaiting(state) {
  return (
    state === 'completed' ||
    state === 'failed' ||
    state === 'canceled' ||
    state === 'rejected' ||
    state === 'auth-required' ||
    state === 'input-required'
  );
}

export async function waitForTask(config, taskId, rawTimeoutMs) {
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number(rawTimeoutMs) || config.defaultTimeoutMs || 12000),
  );
  const start = Date.now();
  const client = await createClientFactory().createFromUrl(config.baseUrl);
  let status;
  let pollIndex = 0;

  while (true) {
    const elapsed = Date.now() - start;
    const remaining = Math.max(1000, timeoutMs - elapsed);
    status = await getTaskStatus(config, taskId, client, AbortSignal.timeout(Math.min(5000, remaining)));
    if (shouldStopWaiting(status.state)) {
      return { ...status, waitedMs: Date.now() - start, pending: false };
    }
    const nowElapsed = Date.now() - start;
    if (nowElapsed >= timeoutMs) {
      return { ...status, waitedMs: nowElapsed, pending: true };
    }
    const delay = pollIndex === 0 ? 500 : pollIndex === 1 ? 900 : 1200;
    pollIndex += 1;
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, timeoutMs - nowElapsed)));
  }
}

/**
 * Bounded parallel polling for a batch of task handles (2–8 tasks).
 */
export async function waitForTasksBatch(config, taskIds, rawTimeoutMs) {
  const uniqueIds = [...new Set(taskIds.filter(id => typeof id === 'string' && id.trim()))].slice(0, 8);
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number(rawTimeoutMs) || config.defaultTimeoutMs || 12000),
  );
  const start = Date.now();
  const client = await createClientFactory().createFromUrl(config.baseUrl);
  const results = new Map();
  let pollIndex = 0;

  while (true) {
    const pendingIds = uniqueIds.filter(id => {
      const existing = results.get(id);
      return !existing || !shouldStopWaiting(existing.state);
    });
    if (pendingIds.length === 0) break;

    const elapsed = Date.now() - start;
    const remaining = Math.max(1000, timeoutMs - elapsed);
    const perCallTimeout = Math.min(5000, remaining);

    await Promise.all(
      pendingIds.map(async id => {
        try {
          const status = await getTaskStatus(config, id, client, AbortSignal.timeout(perCallTimeout));
          results.set(id, status);
        } catch (err) {
          results.set(id, {
            taskId: id,
            state: 'unknown',
            terminal: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    const stillRunning = uniqueIds.some(id => !shouldStopWaiting(results.get(id)?.state));
    const nowElapsed = Date.now() - start;
    if (!stillRunning || nowElapsed >= timeoutMs) break;

    const delay = pollIndex === 0 ? 600 : pollIndex === 1 ? 1000 : 1300;
    pollIndex += 1;
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, timeoutMs - nowElapsed)));
  }

  return {
    waitedMs: Date.now() - start,
    statuses: results,
  };
}

export async function listNodeTasks(config, options = {}) {
  const pageSize = Math.min(50, Math.max(1, Math.floor(Number(options.limit) || 20)));
  const statusFilter =
    typeof options.status === 'string' && NAME_TO_STATE.has(options.status)
      ? NAME_TO_STATE.get(options.status)
      : undefined;

  try {
    const client = await createClientFactory().createFromUrl(config.baseUrl);
    const res = await client.listTasks(
      {
        tenant: '',
        pageSize,
        pageToken: typeof options.pageToken === 'string' ? options.pageToken : '',
        status: statusFilter ?? TaskState.TASK_STATE_UNSPECIFIED,
        includeArtifacts: options.includeArtifacts === true,
        historyLength: 0,
      },
      serviceParameters(config, AbortSignal.timeout(6000)),
    );
    return {
      supported: true,
      totalSize: res?.totalSize ?? (res?.tasks?.length ?? 0),
      nextPageToken: res?.nextPageToken || null,
      tasks: (res?.tasks ?? []).map(summarizeTask),
    };
  } catch (err) {
    const message = safeError(err, config).message;
    if (/method not found|-32601/i.test(message)) {
      return { supported: false, totalSize: 0, nextPageToken: null, tasks: [], note: '该 A2A 节点未实现 ListTasks。' };
    }
    throw new Error(message);
  }
}

export async function cancelNodeTask(config, taskId, sharedClient = null) {
  try {
    const client = sharedClient ?? (await createClientFactory().createFromUrl(config.baseUrl));
    const task = await client.cancelTask(
      { tenant: '', id: taskId, metadata: {} },
      serviceParameters(config, AbortSignal.timeout(6000)),
    );
    const summarized = summarizeTask(task);
    return {
      taskId: summarized.taskId || taskId,
      state: summarized.state,
      canceled: true,
    };
  } catch (err) {
    throw safeError(err, config);
  }
}

export { createClientFactory };
