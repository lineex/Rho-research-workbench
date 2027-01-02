import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  buildConfigOptions,
  detectTeamIntent,
  executeClabPrompt,
  parseRhoPrompt,
  parseSlashDirective,
  resolveTargetFromConfig,
  streamClabWorkspaceTurn,
} from '../lib/acp-bridge.mjs';
import { GenericAcpConversation } from 'file:///D:/software/Rho/work/Rho-plugins-integrated/plugins/agent/dist/conversation.js';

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
  assert.deepEqual(parseSlashDirective('/team 讨论架构方案'), {
    command: 'team',
    modeOverride: 'discussion',
    body: '讨论架构方案',
  });
  assert.deepEqual(parseSlashDirective('/discussion 自由讨论临床试验设计'), {
    command: 'discussion',
    modeOverride: 'discussion',
    body: '自由讨论临床试验设计',
  });
  assert.deepEqual(parseSlashDirective('/supervisor 拆解并验收'), {
    command: 'supervisor',
    modeOverride: 'supervisor',
    body: '拆解并验收',
  });
  assert.deepEqual(parseSlashDirective('/board'), {
    command: 'board',
    modeOverride: null,
    body: '',
  });
  assert.deepEqual(parseSlashDirective('/verify Cox 回归要求比例风险假设'), {
    command: 'verify',
    modeOverride: null,
    body: 'Cox 回归要求比例风险假设',
  });
  assert.deepEqual(parseSlashDirective('普通问题'), {
    command: null,
    modeOverride: null,
    body: '普通问题',
  });
});

test('detectTeamIntent escalates natural-language multi-agent team requests without false positives', () => {
  assert.equal(detectTeamIntent('请直接拉起一个多智能体的team进行相互沟通，讨论方法学方案'), 'discussion');
  assert.equal(detectTeamIntent('让多个智能体互相讨论一下这个统计模型'), 'discussion');
  assert.equal(detectTeamIntent('让多个智能体互相辩论一下这个统计模型'), 'debate');
  assert.equal(detectTeamIntent('组建一个多智能体团队接力互评这份报告'), 'relay');
  assert.equal(detectTeamIntent('启动多智能体团队督导验收这项重构'), 'supervisor');
  assert.equal(detectTeamIntent('Launch a multi-agent team to debate this design'), 'debate');
  assert.equal(detectTeamIntent('Launch a multi-agent team to discuss this design'), 'discussion');
  assert.equal(detectTeamIntent('帮我解释一下线性回归的假设'), null);
  assert.equal(detectTeamIntent('Synthesize the causal Inquiry Web for project X'), null);
});

test('streamClabWorkspaceTurn serializes concurrent parallel runs without interleaving tokens and labels multi-round headers', async () => {
  const frames = [
    { type: 'group_init', sessionId: 'gs-1', orchestration: 'broadcast' },
    { type: 'run_start', runId: 'r1', sessionId: 'gs-1', agentId: 'codex', modelEffective: 'gpt-5.4' },
    { type: 'run_start', runId: 'r2', sessionId: 'gs-1', agentId: 'deepseek-harness', modelEffective: 'deepseek-r1' },
    { type: 'block_open', runId: 'r1', block: { id: 'b1', type: 'text', text: 'Codex part 1 ' } },
    { type: 'block_open', runId: 'r2', block: { id: 'b2', type: 'text', text: 'DeepSeek part 1 ' } },
    { type: 'block_delta', runId: 'r1', blockId: 'b1', channel: 'text', delta: 'Codex part 2.' },
    { type: 'block_delta', runId: 'r2', blockId: 'b2', channel: 'text', delta: 'DeepSeek part 2.' },
    { type: 'turn_done', runId: 'r2', agentId: 'deepseek-harness' },
    { type: 'turn_done', runId: 'r1', agentId: 'codex' },
    { type: 'run_start', runId: 'r3', sessionId: 'gs-1', agentId: 'codex', modelEffective: 'gpt-5.4' },
    { type: 'block_open', runId: 'r3', block: { id: 'b3', type: 'text', text: 'Codex round 2 rebuttal.' } },
    { type: 'turn_done', runId: 'r3', agentId: 'codex' },
    { type: 'done' },
  ];
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const chunks = [];
    await streamClabWorkspaceTurn({
      wsConfig: { workspaceUrl: `http://127.0.0.1:${server.address().port}`, workspaceToken: null },
      endpoint: '/api/group-chat',
      body: { message: 'test', agentIds: ['codex', 'deepseek-harness'], orchestration: 'broadcast' },
      signal: new AbortController().signal,
      isGroup: true,
      onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') chunks.push(u.content.text); },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const full = chunks.join('');
    const idxC1 = full.indexOf('Codex part 1 ');
    const idxC2 = full.indexOf('Codex part 2.');
    const idxD1 = full.indexOf('DeepSeek part 1 ');
    const idxD2 = full.indexOf('DeepSeek part 2.');
    assert.ok(idxC1 >= 0 && idxC2 > idxC1 && idxD1 > idxC2 && idxD2 > idxD1, `Interleaved output:\n${full}`);
    assert.match(full, /### Codex · `gpt-5\.4` · 第 2 轮/);
    assert.match(full, /Codex round 2 rebuttal\./);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('natural-language auto-team escalation, group-to-single continuity, and GraphSynthesizer fast path work cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-auto-team-'));
  const gsDir = path.join(dir, 'graph-synthesizer');
  await mkdir(gsDir, { recursive: true });
  const prevAppData = process.env.APPDATA;
  const prevClabDir = process.env.CLAB_DATA_DIR;
  process.env.APPDATA = dir;
  process.env.CLAB_DATA_DIR = dir;
  await writeFile(path.join(dir, 'harness-token.json'), JSON.stringify({ token: 'mock-token-length-16-plus', port: 42999 }));

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/agents') {
      return Response.json({
        agents: [
          { id: 'codex', name: 'Codex', vendor: 'OpenAI', status: { availability: 'ready', installed: true }, permissionSupport: { enforced: ['default', 'plan'] } },
          { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', status: { availability: 'ready', installed: true }, permissionSupport: { enforced: ['default'] } },
          { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', status: { availability: 'ready', installed: true }, permissionSupport: { enforced: ['default'] } },
        ],
      });
    }
    if (endpoint === '/api/model-catalog') return Response.json({});
    const body = JSON.parse(options.body);
    calls.push({ endpoint, body });
    const stream = fs => new Response(fs.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''));
    if (endpoint === '/api/group-chat') {
      return stream([
        { type: 'group_init', sessionId: body.sessionId || 'auto-team-sess-1', orchestration: body.orchestration },
        { type: 'run_start', runId: 'r1', sessionId: 'auto-team-sess-1', agentId: body.agentIds[0] },
        { type: 'block_open', runId: 'r1', block: { id: 'b1', type: 'text', text: 'Team reply ok.' } },
        { type: 'turn_done', runId: 'r1', agentId: body.agentIds[0] },
        { type: 'done' },
      ]);
    }
    return stream([
      { type: 'run_start', runId: 'd1', sessionId: 'gs-direct-1', agentId: body.agentId },
      { type: 'block_open', runId: 'd1', block: { id: 'db1', type: 'text', text: 'Fast single reply.' } },
      { type: 'run_end', runId: 'd1' },
    ]);
  });

  t.after(async () => {
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevClabDir === undefined) delete process.env.CLAB_DATA_DIR;
    else process.env.CLAB_DATA_DIR = prevClabDir;
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Default single-agent session auto-escalates to 3-agent debate on team intent
  const session = { cwd: dir, config: { model: 'agent:codex', mode: 'direct', permission: 'default', reasoning_effort: 'auto' } };
  await executeClabPrompt({
    session,
    promptBlocks: [{ type: 'text', text: '请拉起一个多智能体team相互沟通：讨论回归模型选择' }],
    signal: new AbortController().signal,
    onUpdate() {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  assert.equal(calls[0].endpoint, '/api/group-chat');
  assert.equal(calls[0].body.orchestration, 'discussion');
  assert.deepEqual(calls[0].body.agentIds, ['codex', 'deepseek-harness', 'antigravity']);
  assert.equal(session.groupClabSessionId, 'auto-team-sess-1');

  // 2. Switching to one member of that active team stays in the same Clab group session (no amnesia!)
  session.config.model = 'agent:antigravity';
  await executeClabPrompt({
    session,
    promptBlocks: [{ type: 'text', text: '继续验证刚才第二点' }],
    signal: new AbortController().signal,
    onUpdate() {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  assert.equal(calls[1].endpoint, '/api/group-chat');
  assert.equal(calls[1].body.sessionId, 'auto-team-sess-1');
  assert.deepEqual(calls[1].body.replyTarget, { agentId: 'antigravity' });

  // 3. Rho background GraphSynthesizer stays fast single-agent /api/chat even when model is team:auto
  const gsSession = { cwd: gsDir, config: { model: 'team:auto', mode: 'direct', permission: 'default', reasoning_effort: 'auto' } };
  await executeClabPrompt({
    session: gsSession,
    promptBlocks: [{ type: 'text', text: 'Synthesize the causal Inquiry Web for workspace alpha' }],
    signal: new AbortController().signal,
    onUpdate() {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  assert.equal(calls[2].endpoint, '/api/chat');
  assert.equal(calls[2].body.agentId, 'codex');
  assert.equal(calls[2].body.permissionMode, 'plan');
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

  const env = { ...process.env, APPDATA: temp, CLAB_DATA_DIR: clabDir };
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

    // 2. Direct streaming chat + permission forwarding (explicitly testing external Clab bridge engine)
    live = new GenericAcpConversation({
      cwd: projectRoot,
      mcpServers: [],
      limits,
      env,
      config: { engine: 'clab' },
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
