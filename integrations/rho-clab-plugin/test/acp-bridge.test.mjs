import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  buildConfigOptions,
  parseRhoPrompt,
  parseSlashDirective,
  resolveTargetFromConfig,
} from '../lib/acp-bridge.mjs';
import { GenericAcpConversation } from '../../../../Rho-plugins-integrated/plugins/agent/dist/conversation.js';
import { fixtureEnv } from './fixture-env.mjs';

const acpBin = fileURLToPath(new URL('../bin/clab-acp.mjs', import.meta.url));
const limits = {
  connectTimeoutMs: 10000,
  stopGraceMs: 1500,
  maxOutputBytes: 2 * 1024 * 1024,
  maxLineBytes: 512 * 1024,
};

test('parseRhoPrompt separates Rho workspace context and strips recursive Clab plugin routing block', () => {
  const raw = [
    '[Rho workspace session context]',
    'Project working folder (cwd): D:\\demo',
    '/\u2060slash escaped line',
    '',
    '# Installed Rho plugin Skill: Clab 智能协作与任务分诊',
    'Recursive clab routing instructions here',
    '[/Rho workspace session context]',
    '',
    '帮我分析这份数据',
  ].join('\n');
  const parsed = parseRhoPrompt([{ type: 'text', text: raw }]);
  assert.equal(parsed.userText, '帮我分析这份数据');
  assert.match(parsed.rhoContext, /Project working folder/);
  assert.equal(parsed.rhoContext.includes('Recursive clab routing'), false);
  assert.equal(parsed.rhoContext.includes('\u2060'), false);
});

test('parseSlashDirective parses collaboration, kb, agents, and status directives cleanly', () => {
  assert.deepEqual(parseSlashDirective('/compare 对比方案 A 与 B'), {
    command: 'compare',
    modeOverride: 'broadcast',
    body: '对比方案 A 与 B',
  });
  assert.deepEqual(parseSlashDirective('/blind-review 审稿结论'), {
    command: 'blind-review',
    modeOverride: 'blind-review',
    body: '审稿结论',
  });
  assert.deepEqual(parseSlashDirective('/kb 临床试验'), {
    command: 'kb',
    modeOverride: null,
    body: '临床试验',
  });
  assert.deepEqual(parseSlashDirective('/status'), {
    command: 'status',
    modeOverride: null,
    body: '',
  });
  assert.deepEqual(parseSlashDirective('普通问题'), {
    command: null,
    modeOverride: null,
    body: '普通问题',
  });
});

test('buildConfigOptions & resolveTargetFromConfig construct grouped agents/teams/kb and expand group modes', () => {
  const roster = {
    live: true,
    readyAgents: [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', availability: 'ready' },
      { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', availability: 'ready' },
      { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', availability: 'ready' },
    ],
  };
  const opts = buildConfigOptions(roster, {});
  const modelOpt = opts.find(o => o.id === 'model');
  assert.equal(modelOpt?.currentValue, 'agent:codex');
  assert.equal(modelOpt?.options.length, 3);
  assert.deepEqual(
    resolveTargetFromConfig({ model: 'team:auto', mode: 'direct' }, roster),
    { kind: 'group', orchestration: 'dispatch', agentIds: ['codex', 'deepseek-harness', 'antigravity'] },
  );
  assert.deepEqual(
    resolveTargetFromConfig({ model: 'agent:codex', mode: 'blind-review' }, roster),
    { kind: 'group', orchestration: 'blind-review', agentIds: ['codex', 'deepseek-harness', 'antigravity'] },
  );
  assert.deepEqual(
    resolveTargetFromConfig({ model: 'kb:all', mode: 'direct' }, roster),
    { kind: 'kb', mode: 'direct', agentIds: [] },
  );
});

test('clab-acp drives full ACP v1 lifecycle via GenericAcpConversation: inspect, streaming /api/chat, permission bridge, /api/group-chat, /kb, and session/load', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-acp-e2e-'));
  const clabDir = path.join(temp, 'Clab');
  const projectRoot = path.join(temp, 'project');
  await mkdir(clabDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });

  const secretToken = 'clab_acp_secret_harness_token_abcdef0123456789';
  const receivedChats = [];
  const receivedGroups = [];
  const receivedPerms = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.headers['x-clab-token'] !== secretToken) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (url.pathname === '/api/agents') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        agents: [
          { id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'sdk', capabilities: ['chat', 'code'], status: { availability: 'ready' }, permissionSupport: { enforced: ['default', 'plan'] } },
          { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', kind: 'cli', capabilities: ['chat', 'code'], status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
          { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', kind: 'acp', capabilities: ['chat', 'code'], status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
        ],
      }));
      return;
    }
    if (url.pathname === '/api/model-catalog') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ counts: { codex: 7 }, workbuddyCount: 0 }));
      return;
    }
    if (url.pathname === '/api/permission-response' && req.method === 'POST') {
      receivedPerms.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/knowledge/query' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        query: body.query,
        scope: 'all',
        revision: 4,
        counts: { paper: 1, session: 0, memory: 0, total: 1 },
        hits: [{ source: 'paper', id: 'p1', title: 'Mock Evidence', citation: 'Lee (2026)', text: 'Matched snippet.' }],
      }));
      return;
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      receivedChats.push(body);
      const sessId = body.sessionId || 'clab-direct-sess-1';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const write = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      write({ seq: 1, runId: 'run-1', type: 'run_start', sessionId: sessId, messageId: 'm1', agentId: body.agentId, model: 'gpt-6.2-sol', modelEffective: 'gpt-6.2-sol' });
      write({ seq: 2, runId: 'run-1', type: 'block_open', block: { id: 't1', type: 'tool', toolId: 'tool-1', name: 'Read', input: { path: 'README.md' }, status: 'running', startedAt: Date.now() } });
      write({ seq: 3, runId: 'run-1', type: 'permission_request', requestId: 'perm-1', toolUseId: 'tool-1', toolName: 'Read', input: { path: 'README.md' }, options: [{ id: 'allow_once', kind: 'allow_once', label: '允许' }, { id: 'reject_once', kind: 'reject_once', label: '拒绝' }] });
      write({ seq: 4, runId: 'run-1', type: 'block_close', blockId: 't1', state: 'done' });
      write({ seq: 5, runId: 'run-1', type: 'block_open', block: { id: 'txt-1', type: 'text', text: 'Hello ', state: 'streaming' } });
      write({ seq: 6, runId: 'run-1', type: 'block_delta', blockId: 'txt-1', channel: 'text', delta: `from ${body.agentId}!` });
      write({ seq: 7, runId: 'run-1', type: 'run_end', status: 'ok', tokens: 256, cost: 0.002 });
      res.end();
      return;
    }
    if (url.pathname === '/api/group-chat' && req.method === 'POST') {
      receivedGroups.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const write = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      write({ type: 'group_init', sessionId: 'clab-group-sess-1', orchestration: body.orchestration, members: body.agentIds, userMessageId: 'u1' });
      write({ type: 'group_note', text: '并行对比已开始' });
      write({ seq: 1, runId: 'g-r1', type: 'run_start', sessionId: 'clab-group-sess-1', messageId: 'gm1', agentId: 'codex', modelEffective: 'gpt-6.2-sol' });
      write({ seq: 2, runId: 'g-r1', type: 'block_open', block: { id: 'gb1', type: 'text', text: 'Codex view.', state: 'done' } });
      write({ type: 'turn_done', runId: 'g-r1', agentId: 'codex', messageId: 'gm1' });
      write({ seq: 1, runId: 'g-r2', type: 'run_start', sessionId: 'clab-group-sess-1', messageId: 'gm2', agentId: 'deepseek-harness', modelEffective: 'DeepSeek-V4-Pro' });
      write({ seq: 2, runId: 'g-r2', type: 'block_open', block: { id: 'gb2', type: 'text', text: 'DeepSeek view.', state: 'done' } });
      write({ type: 'turn_done', runId: 'g-r2', agentId: 'deepseek-harness', messageId: 'gm2' });
      write({ type: 'done' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const wsPort = server.address().port;

  await writeFile(
    path.join(clabDir, 'harness-token.json'),
    JSON.stringify({ token: secretToken, pid: process.pid, port: wsPort, startedAt: new Date().toISOString() }),
    'utf8',
  );

  const env = { ...process.env, ...fixtureEnv(temp, clabDir) };
  let live = null;
  let reloaded = null;
  try {
    // 1. inspect() via GenericAcpConversation
    const inspector = new GenericAcpConversation({
      cwd: projectRoot,
      mcpServers: [],
      limits,
      env,
      command: { file: process.execPath, args: [acpBin] },
    });
    const inspected = await inspector.inspect();
    assert.equal(inspected.adapter?.name, 'Clab');
    const modelOpt = inspected.options.find(o => o.id === 'model');
    assert.ok(modelOpt?.values?.some(v => v.value === 'agent:codex'));
    assert.ok(modelOpt?.values?.some(v => v.value === 'team:auto'));
    assert.ok(modelOpt?.values?.some(v => v.value === 'kb:all'));

    // 2. Direct streaming chat + permission forwarding
    live = new GenericAcpConversation({
      cwd: projectRoot,
      mcpServers: [],
      limits,
      env,
      command: { file: process.execPath, args: [acpBin] },
      instructions: 'Project working folder (cwd): ' + projectRoot + '\n\n# Installed Rho plugin Skill: Clab\nDO NOT LOOP',
    });
    let sessionId = null;
    const events1 = [];
    const perms1 = [];
    const comp1 = await live.run({
      text: 'Inspect README',
      signal: new AbortController().signal,
      event: e => events1.push(e),
      async session(id) { sessionId = id.acpSessionId; },
      async permission(req) { perms1.push(req); return 'allow_once'; },
    });
    assert.equal(comp1.state, 'completed', JSON.stringify(comp1));
    assert.ok(sessionId?.startsWith('clab-'));
    const text1 = events1.filter(e => e.type === 'step' && e.step.kind === 'text').map(e => e.step.text).join('');
    assert.match(text1, /Hello from codex!/);
    assert.equal(events1.some(e => e.type === 'step' && e.step.kind === 'tool' && e.step.tool === 'Read'), true);
    assert.equal(perms1.length, 1);
    assert.equal(receivedPerms.length, 1);
    assert.equal(receivedPerms[0].behavior, 'allow');
    assert.equal(receivedChats[0].message, 'Inspect README');
    assert.equal(receivedChats[0].systemPrompt.includes('DO NOT LOOP'), false);
    assert.equal(JSON.stringify(events1).includes(secretToken), false);

    // 3. A non-Git project still gets both answers, but not concurrent writers.
    const events2 = [];
    const comp2 = await live.run({
      text: '/compare Compare two regression approaches',
      signal: new AbortController().signal,
      event: e => events2.push(e),
      async session() {},
      async permission() { return null; },
    });
    assert.equal(comp2.state, 'completed');
    const text2 = events2.filter(e => e.type === 'step' && e.step.kind === 'text').map(e => e.step.text).join('');
    assert.match(text2, /Codex/);
    assert.match(text2, /Codex view\./);
    assert.match(text2, /DeepSeek view\./);
    assert.equal(receivedGroups[0].orchestration, 'relay');
    assert.match(text2, /按顺序接力/);
    assert.equal(receivedGroups[0].permissionMode, 'default');
    assert.deepEqual(receivedGroups[0].agentIds, ['codex', 'deepseek-harness', 'antigravity']);

    // 4. Slash /kb queries Clab local knowledge base
    const events3 = [];
    const comp3 = await live.run({
      text: '/kb Mock Evidence',
      signal: new AbortController().signal,
      event: e => events3.push(e),
      async session() {},
      async permission() { return null; },
    });
    assert.equal(comp3.state, 'completed');
    const text3 = events3.filter(e => e.type === 'step' && e.step.kind === 'text').map(e => e.step.text).join('');
    assert.match(text3, /Mock Evidence/);
    assert.match(text3, /Lee \(2026\)/);

    // 5. Reconnect via session/load preserves Clab directClabSessionId
    await live.close();
    live = null;
    reloaded = new GenericAcpConversation({
      cwd: projectRoot,
      mcpServers: [],
      limits,
      env,
      sessionId,
      command: { file: process.execPath, args: [acpBin] },
    });
    const comp4 = await reloaded.run({
      text: 'Follow-up turn',
      signal: new AbortController().signal,
      event() {},
      async session() {},
      async permission() { return 'allow_once'; },
    });
    assert.equal(comp4.state, 'completed');
    assert.equal(receivedChats[1].sessionId, 'clab-direct-sess-1');
  } finally {
    await live?.close();
    await reloaded?.close();
    await new Promise(resolve => server.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
});
