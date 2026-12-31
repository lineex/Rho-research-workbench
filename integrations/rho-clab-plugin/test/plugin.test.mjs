import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { configPath, run } from '../host.mjs';

function startMockA2AServer({ token = 'mock-token-for-test-1234', failAgent = null } = {}) {
  const submitted = [];
  const canceled = [];
  const tasks = new Map();
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, node: 'mock-clab-node' }));
      return;
    }

    if (req.url === '/.well-known/agent-card.json' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'Clab · mock-clab-node',
          description: 'Mock Clab A2A node',
          version: '0.1.0',
          supportedInterfaces: [
            { url: `${baseUrl}/a2a`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
          ],
          capabilities: { streaming: true, pushNotifications: false },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [
            { id: 'run_agent', name: 'Run Agent', description: 'Mock run_agent', tags: ['agent'] },
            { id: 'knowledge_query', name: 'Knowledge Query', description: 'Mock kb', tags: ['rag'] },
          ],
        }),
      );
      return;
    }

    if (req.url !== '/a2a' || req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const requestId = body.id;

    if (body.method === 'SendStreamingMessage' || body.method === 'message/stream') {
      const msg = body.params?.message;
      const meta = msg?.metadata ?? {};
      submitted.push(msg);

      if (meta.skill === 'knowledge_query') {
        const taskId = `kb-${++seq}`;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: requestId,
            result: {
              task: {
                id: taskId,
                contextId: `ctx-${taskId}`,
                status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() },
                artifacts: [],
                history: [],
                metadata: meta,
              },
            },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: requestId,
            result: {
              artifactUpdate: {
                taskId,
                contextId: `ctx-${taskId}`,
                artifact: {
                  artifactId: `art-${taskId}`,
                  name: 'knowledge-result',
                  parts: [{ text: `【Clab 本地知识检索】\n命中：2 条（limit=${meta.limit}, rev=${meta.revision ?? 'latest'}）` }],
                  metadata: { skill: 'knowledge_query', revision: Number(meta.revision) || 7, counts: { paper: 2, session: 0, memory: 0, total: 2 } },
                },
                append: false,
                lastChunk: true,
              },
            },
          })}\n\n`,
        );
        res.end(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: requestId,
            result: {
              statusUpdate: {
                taskId,
                contextId: `ctx-${taskId}`,
                status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
              },
            },
          })}\n\n`,
        );
        return;
      }

      if (failAgent && meta.agentId === failAgent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32000, message: `Agent ${failAgent} unavailable` } }));
        return;
      }

      const taskId = `task-${meta.agentId}-${++seq}`;
      const task = {
        id: taskId,
        contextId: `ctx-${taskId}`,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
        artifacts: [],
        history: [],
        metadata: meta,
      };
      tasks.set(taskId, {
        ...task,
        pollCount: 0,
        finalText: `Read-only plan from ${meta.agentId} (model=${meta.model ?? 'default'})`,
      });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: requestId, result: { task } })}\n\n`);
      return;
    }

    if (body.method === 'GetTask' || body.method === 'tasks/get') {
      const id = body.params?.id;
      const entry = tasks.get(id);
      if (!entry) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32001, message: 'Task not found' } }));
        return;
      }
      entry.pollCount += 1;
      const isCanceled = canceled.includes(id);
      const task = {
        id: entry.id,
        contextId: entry.contextId,
        status: {
          state: isCanceled ? 'TASK_STATE_CANCELED' : 'TASK_STATE_COMPLETED',
          timestamp: new Date().toISOString(),
        },
        artifacts: isCanceled
          ? []
          : [
              {
                artifactId: `art-${entry.id}`,
                name: 'agent-reply',
                parts: [{ text: entry.finalText }],
                metadata: { agentId: entry.metadata.agentId, model: entry.metadata.model ?? null },
              },
            ],
        history: [],
        metadata: entry.metadata,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: task }));
      return;
    }

    if (body.method === 'ListTasks' || body.method === 'tasks/list') {
      const list = [...tasks.values()].map(entry => ({
        id: entry.id,
        contextId: entry.contextId,
        status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
        artifacts: [],
        history: [],
        metadata: entry.metadata,
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: { tasks: list, totalSize: list.length, pageSize: 20, nextPageToken: '' } }));
      return;
    }

    if (body.method === 'CancelTask' || body.method === 'tasks/cancel') {
      const id = body.params?.id;
      canceled.push(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          result: {
            id,
            contextId: `ctx-${id}`,
            status: { state: 'TASK_STATE_CANCELED', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [],
            metadata: {},
          },
        }),
      );
      return;
    }

    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'Method not found' } }));
  });

  return { server, submitted, canceled, tasks };
}

test('all 18 operations pass check dry-run mode without disk or network side effects', async () => {
  const ctx = { check: true, projectRoot: 'D:\\demo' };
  assert.equal((await run('status', {}, ctx)).dryRun, true);
  assert.equal((await run('sync-local-clab', {}, ctx)).dryRun, true);
  assert.equal((await run('update-settings', { agentId: 'codex' }, ctx)).dryRun, true);
  assert.deepEqual(await run('submit-plan', { prompt: 'check only' }, ctx), {
    taskId: 'check-task',
    state: 'submitted',
    permissionMode: 'plan',
  });
  assert.equal((await run('delegate-team', { mode: 'blind-review', prompt: 'review', agents: ['codex', 'claude'] }, ctx)).dryRun, true);
  assert.equal((await run('team-chat', { action: 'start', mode: 'discussion', prompt: 'discuss topic' }, ctx)).dryRun, true);
  assert.equal((await run('evidence-verify', { claims: [{ claim: 'sample claim' }] }, ctx)).dryRun, true);
  assert.equal((await run('blackboard-manage', { action: 'pin', sessionId: 's1', kind: 'decision', text: 'use Cox' }, ctx)).dryRun, true);
  assert.equal((await run('task-status', { taskId: 't1' }, ctx)).state, 'working');
  assert.equal((await run('wait-task', { taskId: 't1', timeoutMs: 1000 }, ctx)).state, 'working');
  assert.equal((await run('wait-batch', { batchId: 'b1' }, ctx)).dryRun, true);
  assert.equal((await run('list-tasks', {}, ctx)).dryRun, true);
  assert.equal((await run('cancel-task', { taskId: 't1' }, ctx)).canceled, true);
  assert.equal((await run('knowledge-query', { query: 'test' }, ctx)).dryRun, true);
  assert.equal((await run('kb-manage', { action: 'status' }, ctx)).dryRun, true);
  assert.equal((await run('list-agents', {}, ctx)).dryRun, true);
  assert.equal((await run('workspace-inspect', { kind: 'sessions' }, ctx)).dryRun, true);
  assert.equal((await run('deep-research', { action: 'start', prompt: 'topic' }, ctx)).permissionMode, 'plan');
});

test('full A2A flow: status probe, submit-plan, multi-agent delegate-team, wait-batch, list-tasks, cancel-task, and knowledge-query', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-a2a-'));
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = temp;

  const secretToken = 'mock-token-for-test-1234';
  const mock = startMockA2AServer({ token: secretToken, failAgent: 'broken-agent' });
  mock.server.listen(0, '127.0.0.1');
  await new Promise(resolve => mock.server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => mock.server.close(resolve));
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    await rm(temp, { recursive: true, force: true });
  });

  const port = mock.server.address().port;
  await mkdir(path.dirname(configPath()), { recursive: true });
  await writeFile(
    configPath(),
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${port}`,
      agentId: 'codex',
      defaultAgents: ['codex', 'claude'],
      token: secretToken,
    }),
    'utf8',
  );

  // 1. status probe (verifies /healthz, Agent Card, auth, and ZERO token leakage)
  const st = await run('status', { probe: true }, { check: false, projectRoot: 'D:\\Rho\\demo-project' });
  assert.equal(st.configured, true);
  assert.equal(st.a2a.reachable, true);
  assert.equal(st.a2a.authStatus, 'ok');
  assert.equal(st.a2a.node, 'mock-clab-node');
  assert.equal(JSON.stringify(st).includes(secretToken), false);

  // 2. submit-plan with model & focus files
  const plan = await run(
    'submit-plan',
    { prompt: '检查模块依赖', title: '依赖诊断', agentId: 'claude', model: 'claude-sonnet-4-5', focus: 'audit', contextFiles: ['src/index.js'] },
    { check: false, projectRoot: 'D:\\Rho\\demo-project' },
  );
  assert.equal(plan.permissionMode, 'plan');
  assert.equal(plan.agentId, 'claude');
  assert.equal(plan.model, 'claude-sonnet-4-5');
  assert.ok(plan.batchId);

  const singleStatus = await run('task-status', { taskId: plan.taskId }, { check: false });
  assert.equal(singleStatus.state, 'completed');
  assert.match(singleStatus.text, /claude-sonnet-4-5/);

  // 3. delegate-team (blind-review with partial failure resilience!)
  const team = await run(
    'delegate-team',
    {
      mode: 'blind-review',
      prompt: '独立盲审方法部分',
      material: 'Sample manuscript text.',
      agents: ['codex', 'claude', 'broken-agent'],
    },
    { check: false, projectRoot: 'D:\\Rho\\demo-project' },
  );
  assert.equal(team.mode, 'blind-review');
  assert.equal(team.permissionMode, 'plan');
  assert.equal(team.independence.independent, true);
  assert.equal(team.tasks.filter(x => x.taskId).length, 2);
  assert.equal(team.tasks[2].state, 'submit-failed');

  // 4. wait-batch polls all submitted tasks in parallel
  const waited = await run('wait-batch', { batchId: team.batchId, timeoutMs: 2000 }, { check: false });
  assert.equal(waited.allTerminal, true);
  assert.equal(waited.counts.completed, 2);
  assert.equal(waited.counts.failed, 1);
  assert.match(waited.tasks[0].text, /codex/);
  assert.match(waited.tasks[1].text, /claude/);

  // 5. list-tasks combines local batches and node tasks/list
  const listed = await run('list-tasks', { limit: 10 }, { check: false, projectRoot: 'D:\\Rho\\demo-project' });
  assert.ok(listed.batches.length >= 2);
  assert.equal(listed.nodeTasks.supported, true);
  assert.ok(listed.nodeTasks.tasks.length >= 3);

  // 6. cancel-task calls CancelTask on A2A node
  const cancelRes = await run('cancel-task', { taskId: plan.taskId }, { check: false });
  assert.equal(cancelRes.canceled, true);
  assert.equal(mock.canceled.includes(plan.taskId), true);

  // 7. knowledge-query over A2A passes stringified limit & revision (Clab executor requirement!)
  const kb = await run(
    'knowledge-query',
    { query: 'shrub invasion', scope: 'paper', limit: 5, revision: 4 },
    { check: false },
  );
  assert.equal(kb.transport, 'a2a');
  assert.equal(kb.revision, 4);
  assert.match(kb.text, /limit=5, rev=4/);
  const kbSubmission = mock.submitted.find(m => m.metadata?.skill === 'knowledge_query');
  assert.equal(typeof kbSubmission.metadata.limit, 'string');
  assert.equal(typeof kbSubmission.metadata.revision, 'string');

  // 8. wrong token is flagged cleanly as unauthorized without leaking the token
  const wrongToken = 'wrong_secret_token_should_not_leak_9999';
  await writeFile(
    configPath(),
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${port}`,
      agentId: 'codex',
      token: wrongToken,
    }),
    'utf8',
  );
  const badStatus = await run('status', { probe: true }, { check: false, projectRoot: 'D:\\Rho\\demo-project' });
  assert.equal(badStatus.a2a.reachable, true);
  assert.equal(badStatus.a2a.authStatus, 'unauthorized');
  assert.equal(JSON.stringify(badStatus).includes(wrongToken), false);
});

test('cold-start status and list-agents work cleanly when no config file exists yet', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-cold-'));
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = temp;
  t.after(async () => {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    await rm(temp, { recursive: true, force: true });
  });

  const st = await run('status', { probe: true }, { check: false, projectRoot: temp });
  assert.equal(st.configured, false);
  assert.equal(st.a2a.reachable, false);
  assert.equal(st.a2a.authStatus, 'unconfigured');
  assert.equal(st.localClab.found, false);

  const roster = await run('list-agents', {}, { check: false });
  assert.equal(roster.liveRoster, false);
  assert.ok(roster.agents.length >= 15);
});
